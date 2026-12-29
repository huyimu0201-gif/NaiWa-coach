"""Regression tests for nonblocking preparation and provider delivery."""

from contextlib import closing, nullcontext
import json
from threading import Event
from types import SimpleNamespace

import pytest

from cram_coach import ai_index, course_compiler, ingest, operations, providers, service, verification
from cram_coach.db import connect
from cram_coach.providers import cli, wire


def test_open_5500_bank_uses_read_snapshot_and_retries_changed_course(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    with closing(connect(tmp_path)) as db, db:
        db.executemany(
            """INSERT INTO questions(course,page_id,concept_id,stem,answer)
               VALUES('Orbit',1,1,?,?)""",
            ((f"Compute example {i}", str(i)) for i in range(5500)),
        )
        db.execute(
            """INSERT INTO pages(course,title,anchor,body,filename,num)
               VALUES ('Orbit','Heat','Heat transfer','Heat moves from hot to cold','heat.md',9)"""
        )
        page = db.execute("SELECT last_insert_rowid()").fetchone()[0]
        cid = db.execute(
            "INSERT INTO concepts(course,chapter,title) VALUES('Orbit','Physics','Heat transfer')"
        ).lastrowid
        db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (cid, page))
    calls = []
    original = verification.Pool

    def inspect(db, course):
        with closing(connect(tmp_path)) as other, other:
            other.execute("PRAGMA busy_timeout=0")
            other.execute("BEGIN IMMEDIATE")
            if not calls:
                other.execute("UPDATE pages SET body='Heat is energy in transit' WHERE id=?", (page,))
            calls.append(1)
        return original(db, course)

    monkeypatch.setattr(verification, "Pool", inspect)
    result = service.handle(tmp_path, "tutor_live", "Orbit", id=cid)
    assert len(calls) == 2 and "energy in transit" in str(result)
    with closing(connect(tmp_path)) as writer, writer:
        writer.execute("BEGIN IMMEDIATE")
        assert service.handle(tmp_path, "tutor_live", "Orbit", id=cid) == result
        assert writer.execute("SELECT count(*) FROM tutor_sessions WHERE concept_id=?", (cid,)).fetchone()[0] == 1


def test_import_decode_and_page_parsing_release_writer(tmp_path, monkeypatch):
    source, data = tmp_path / "src", tmp_path / "db"
    source.mkdir()
    (source / "book.md").write_text("Q: Compute 2+3?\nA: 5", encoding="utf8")
    checked = []

    def observed(original):
        def probe(*args, **kwargs):
            with closing(connect(data)) as other, other:
                other.execute("PRAGMA busy_timeout=0")
                other.execute("BEGIN IMMEDIATE")
                checked.append(original.__name__)
            return original(*args, **kwargs)
        return probe

    monkeypatch.setattr(ingest, "decode", observed(ingest.decode))
    monkeypatch.setattr(ingest, "questions", observed(ingest.questions))
    result = service.handle(data, "ingest", "Power", path=source, index_mode="directory")
    assert result["files"] == 1 and checked == ["decode", "questions"]


@pytest.mark.parametrize("lane", ["interactive", "background"])
def test_cli_queue_does_not_spend_generation_budget(lane, monkeypatch):
    clock = [0.0]
    held = cli._lane_lock("cli", "example", lane)
    held.acquire()
    events, budgets = [], []

    class Delayed(Event):
        def wait(self, timeout=None):
            clock[0] += timeout
            if clock[0] >= 0.6 and held.locked():
                held.release()
            return False

    def invoke(args, stdin, cwd, env, timeout, *_, **kwargs):
        budgets.append(timeout)
        return "complete"

    monkeypatch.setattr(cli, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cli, "readonly", lambda _: nullcontext())
    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", invoke)
    monkeypatch.setattr(operations, "progress", lambda *args, **kwargs: events.append(args))
    backend = cli.CliSubprocessProvider("cli", {"command": "example"}, "", 0.24)
    backend.lane = lane
    assert backend.complete("question", Delayed()) == "complete"
    assert events == [("queue", 1, 0, ""), ("running", 0, 0, "")]
    assert clock[0] >= 0.6 and budgets == [pytest.approx(0.24)]


def test_expired_cli_queue_never_starts_inference(monkeypatch):
    clock = [0.0]

    class Delayed(Event):
        def wait(self, timeout=None):
            clock[0] += 100
            return False

    monkeypatch.setattr(cli, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cli, "invoke", lambda *a, **k: pytest.fail("expired waiter launched"))
    backend = cli.CliSubprocessProvider("cli", {"command": "example"}, "", 0.24)
    with cli._lane_lock("cli", "example", "interactive"):
        with pytest.raises(wire.Failed, match="queue timeout"):
            backend.complete("question", Delayed())


@pytest.mark.parametrize("failure,delays", [("HTTP 429", [8, 24]), ("CLI timeout", [1, 3])])
def test_compiler_retry_reports_budget_reason_and_countdown(tmp_path, monkeypatch, failure, delays):
    clock = [0.0]
    notifications = []

    def progress(*args, **kwargs):
        notifications.append((args, kwargs))

    def generate(*args, **kwargs):
        clock[0] += 180
        raise ai_index._provider_error(failure)

    class Wait(Event):
        def wait(self, timeout):
            clock[0] += timeout
            return False

    monkeypatch.setattr(providers, "attempt_budget", lambda *_: 180)
    monkeypatch.setattr(ai_index, "monotonic", lambda: clock[0])
    monkeypatch.setattr(ai_index, "generate_json", generate)
    counts = {"model_calls": 0}
    writer = course_compiler.Checkpoints(None, tmp_path, "X", Wait(), counts, progress)
    with pytest.raises(ai_index.Unavailable):
        writer._call(course_compiler.PLAN, {}, lambda value: value)
    assert counts["model_calls"] == 3
    assert [args[1] for args, _ in notifications] == [2, 3]
    assert [k["retry_seconds"] for _, k in notifications] == delays
    assert all(args[-1] == wire.error_code(failure) for args, _ in notifications)
    assert notifications[0][1]["remaining_seconds"] > notifications[1][1]["remaining_seconds"] > 0


def test_agent_message_snapshots_replace_per_id_and_keep_final_order():
    chunks = []
    stream = wire.AnswerStream("codex", chunks.append)
    for state, item, text in [
        ("updated", "a", "draft"), ("completed", "b", "second"),
        ("completed", "a", "first "), ("completed", "a", "first "),
        ("completed", "c", "second"),
    ]:
        stream.feed(json.dumps(dict(
            type="item." + state,
            item=dict(type="agent_message", id=item, phase="final_answer", text=text),
        )) + "\n")
    assert stream.finish() == "".join(chunks) == "first secondsecond"
