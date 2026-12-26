"""Explicit semantic indexing, fallbacks, validation and durable progress."""

from contextlib import closing
import json
from threading import Event, Thread

import pytest
from cram_coach import ai_index, indexing, providers, service
from cram_coach.db import connect


@pytest.fixture(autouse=True)
def no_retry_delay(monkeypatch):
    monkeypatch.setattr(ai_index, "RETRY_DELAYS", (0, 0))


def source(tmp_path, n):
    directory = tmp_path / "private-lectures"
    directory.mkdir()
    (directory / "pages.txt").write_text(
        "\n".join(
            f"## Page {i}\nAnchor: topic {i}\nTheorem {i} and its consequences"
            for i in range(1, n + 1)
        ),
        "utf8",
    )
    return directory


def result(payload):
    return dict(
        provider="cli",
        prompt="SECRET",
        text=json.dumps(
            dict(
                concepts=[
                    dict(
                        title="Forces" if payload["stage"] == "map" else "Dynamics",
                        chapter="Mechanics",
                        section="Skills",
                        stars=3,
                        prereqs=[],
                        pages=[p["id"] for p in payload["pages"]],
                    )
                ]
            )
        ),
    )


def test_ai_reuses_map_and_reduce_after_failure_and_restart(tmp_path, monkeypatch):
    data = tmp_path / "study"
    monkeypatch.setattr(indexing, "BATCH", 2)
    service.handle(
        data, "ingest", "C", path=source(tmp_path, 7), index_mode="directory"
    )
    service.handle(data, "concept_edit", "C", id=1, title="Do not replace")
    calls = []

    def run(data, task, material, event, **kw):
        assert task == "index"
        assert str(tmp_path) not in str(material)
        calls.append((material["stage"], material["pages"][0]["id"]))
        if 6 <= len(calls) <= 8:
            raise TimeoutError("SECRET")
        return result(material)

    monkeypatch.setattr(providers, "run", run)
    first = service.handle(data, "index", "C", index_mode="ai")
    assert first["index"]["mode"] == "auto" and first["warning"]
    assert "超时" in first["warning"]
    assert "SECRET" not in str(first)
    with closing(connect(data)) as db:
        assert db.execute("SELECT count(*) FROM ai_batches").fetchone()[0] == 5
        assert not db.execute(
            "SELECT 1 FROM ai_batches WHERE nodes LIKE '%SECRET%'"
        ).fetchone()
    second = service.handle(data, "index", "C", index_mode="ai")
    assert second["index"]["mode"] == "ai" and second["index"]["reused_batches"] == 5
    assert calls == [
        ("map", 1),
        ("map", 3),
        ("map", 5),
        ("map", 7),
        ("reduce", 1),
        ("reduce", 5),
        ("reduce", 5),
        ("reduce", 5),
        ("reduce", 5),
    ]
    nodes = service.handle(data, "outline", "C")["concepts"]
    assert {n["title"] for n in nodes} == {"Do not replace", "Dynamics"}
    assert second["trace"] and str(tmp_path) not in str(second)
    third = service.handle(data, "index", "C", index_mode="ai")
    assert third["index"]["new_batches"] == 0 and len(calls) == 9


@pytest.mark.parametrize(
    "failure", ["HTTP 429", "CLI timeout", "Network error", "bad JSON"]
)
def test_transient_first_attempt_recovers(tmp_path, monkeypatch, failure):
    data = tmp_path / "study"
    service.handle(data, "ingest", "C", path=source(tmp_path, 2))
    calls = []

    def run(d, t, payload, cancel, **kw):
        calls.append(payload["stage"])
        if len(calls) == 1:
            if failure == "bad JSON":
                return dict(provider="cli", text="{")
            return dict(provider="offline", warning=failure)
        return result(payload)

    monkeypatch.setattr(providers, "run", run)
    report = service.run_index(data, "C", "index", index_mode="ai")
    assert report["index"]["mode"] == "ai" and not report["warning"]
    assert calls == ["map", "map", "reduce"]


def test_cancel_during_retry_does_not_fall_back(tmp_path, monkeypatch):
    data = tmp_path / "study"
    service.handle(data, "ingest", "C", path=source(tmp_path, 2))
    monkeypatch.setattr(ai_index, "RETRY_DELAYS", (30, 60))
    entered = Event()
    calls = []

    class Cancel(Event):
        def wait(self, timeout=None):
            entered.set()
            return super().wait(timeout)

    def run(*args, **kwargs):
        calls.append(1)
        raise ConnectionResetError()

    cancel = Cancel()
    monkeypatch.setattr(providers, "run", run)

    def work():
        try:
            service.run_index(data, "C", "index", index_mode="ai", cancel=cancel)
        except ValueError as exc:
            calls.append(str(exc))

    worker = Thread(target=work, daemon=True)
    worker.start()
    try:
        assert entered.wait(5)
    finally:
        cancel.set()
        worker.join(2)
    assert not worker.is_alive() and calls == [1, "Cancelled"]


def test_split_both_stages_and_reuse_partial_tree(tmp_path, monkeypatch):
    data = tmp_path / "study"
    service.handle(data, "ingest", "C", path=source(tmp_path, 16))
    calls = []

    def run(d, t, payload, cancel, **kw):
        ids = [p["id"] for p in payload["pages"]]
        stage = payload["stage"]
        calls.append((stage, len(ids), ids[0]))
        if len(ids) > 4:
            if stage == "map":
                return dict(provider="cli", text='{"concepts":[')
            return result(dict(payload, pages=payload["pages"][:-1]))
        if stage == "map" and ids[0] == 5 and calls.count(("map", 4, 5)) == 1:
            return dict(provider="offline", warning="HTTP 401")
        reply = result(payload)
        if stage == "map":
            # Distinct topics keep the four reduce inputs from sharing a digest.
            reply["text"] = reply["text"].replace("Forces", f"Forces {ids[0]}")
        return reply

    monkeypatch.setattr(providers, "run", run)

    def build():
        return service.run_index(data, "C", "index", index_mode="ai")["index"]

    first = build()
    assert "认证" in first["warning"] and first["new_batches"] == 1
    resumed = build()
    assert resumed["mode"] == "ai" and resumed["reused_batches"] == 1
    assert resumed["new_batches"] == 7
    assert calls.count(("map", 16, 1)) == calls.count(("map", 8, 1)) == 3
    assert calls.count(("map", 4, 1)) == 1
    assert calls.count(("reduce", 16, 1)) == 3
    before = calls.copy()
    assert build()["reused_batches"] == 8 and calls == before
    with closing(connect(data)) as db:
        assert db.execute("SELECT count(*) FROM ai_batches").fetchone()[0] == 8
        assert (
            db.execute("""SELECT count(DISTINCT cp.page_id) FROM concept_pages cp
            JOIN concepts c ON c.id=cp.concept_id WHERE c.active AND c.title='Dynamics'""").fetchone()[
                0
            ]
            == 16
        )


@pytest.mark.parametrize(
    ("response", "reason", "attempts"),
    [
        (dict(provider="offline", warning="CLI authentication required"), "认证", 1),
        (dict(provider="offline", warning="HTTP 429"), "限流", 3),
        (dict(provider="offline", warning="Network error"), "网络", 3),
        (
            dict(
                provider="offline",
                warning="⚠️ Suspicious instructions detected. Automatic transmission blocked.",
            ),
            "阻止",
            1,
        ),
        (dict(provider="cli", text="SECRET /path"), "JSON", 3),
        (
            dict(
                provider="cli",
                text='{"concepts":[{"title":"a","chapter":"b","stars":1,"pages":[1],"prereqs":[]}]}',
            ),
            "覆盖不全",
            3,
        ),
        (
            dict(
                provider="cli",
                text='{"concepts":[{"title":"a","chapter":"b","stars":1,"pages":[1,2],"prereqs":["a"]}]}',
            ),
            "循环",
            3,
        ),
    ],
)
def test_fallback_reasons_are_fixed_and_safe(
    tmp_path, monkeypatch, response, reason, attempts
):
    data = tmp_path / "study"
    service.handle(data, "ingest", "C", path=source(tmp_path, 2))
    calls = []

    def run(*args, **kwargs):
        calls.append(1)
        return response

    monkeypatch.setattr(providers, "run", run)
    report = service.run_index(data, "C", "index", index_mode="ai")
    assert len(calls) == attempts and report["index"]["mode"] == "auto"
    assert reason in report["warning"]
    assert "SECRET" not in str(report) and "/path" not in str(report)


def test_pause_after_map_commits_without_retaining_writer_lock(tmp_path, monkeypatch):
    data = tmp_path / "data"
    monkeypatch.setattr(indexing, "BATCH", 2)
    service.handle(data, "ingest", "C", path=source(tmp_path, 3))
    monkeypatch.setattr(providers, "run", lambda d, t, p, e, **kw: result(p))

    def checkpoint(stage, done, total, name):
        if (stage, done) == ("map", 2):
            with closing(connect(data)) as other, other:
                other.execute("BEGIN IMMEDIATE")
                assert (
                    other.execute("SELECT count(*) FROM ai_batches").fetchone()[0] == 1
                )
            raise InterruptedError

    with closing(connect(data)) as db, pytest.raises(InterruptedError):
        ai_index.build(db, data, "C", {}, checkpoint)
    resumed = service.run_index(data, "C", "index", index_mode="ai")
    assert resumed["index"]["reused_batches"] == 1
    assert resumed["index"]["new_batches"] == 2


@pytest.mark.parametrize(
    "response",
    [
        dict(provider="offline", warning="private/path"),
        dict(provider="cli", text="bad json"),
        dict(
            provider="cli",
            text=json.dumps(
                dict(
                    concepts=[
                        dict(
                            title="Invalid",
                            chapter="No",
                            stars=2,
                            prereqs=[],
                            pages=[1000],
                        )
                    ]
                )
            ),
        ),
    ],
)
def test_offline_and_invalid_model_output_preserve_local_mode(
    tmp_path, monkeypatch, response
):
    data = tmp_path / "study"
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: pytest.fail("offline called provider")
    )
    offline = service.handle(
        data, "ingest", "C", path=source(tmp_path, 2), index_mode="ai", offline=True
    )
    assert offline["index"]["mode"] == "auto" and "offline" in offline["warning"]
    monkeypatch.setattr(providers, "run", lambda *a, **kw: response)
    failed = service.handle(data, "index", "C", index_mode="ai")
    assert failed["index"]["mode"] == "auto" and failed["warning"]
    assert "private/path" not in str(failed)
    assert len(service.handle(data, "outline", "C")["concepts"]) == 2
    with closing(connect(data)) as db:
        assert not db.execute("SELECT * FROM ai_batches").fetchone()


def test_background_real_cli_route_and_resume_in_new_job_server(tmp_path, monkeypatch):
    """Use a local process with the real CLI bridge, independently of HTTP providers."""
    import sys
    from cram_coach import web

    data = tmp_path / "study"
    data.mkdir()
    cli = tmp_path / "index-cli.py"
    cli.write_text(
        """import sys, json
raw = sys.stdin.buffer.read().decode("utf8")
body = raw.split("<<<MATERIAL ", 1)[1].split("\\n",1)[1].split("\\nMATERIAL ",1)[0]
payload = json.loads(body)
ids = [p['id'] for p in payload['pages']]
print(json.dumps({'concepts':[dict(title=payload['stage'],chapter='CLI grouped',
    stars=3, pages=ids, prereqs=[])]}))
""",
        "utf8",
    )
    (data / "config.toml").write_text(
        f"[cli]\ncommand={json.dumps(sys.executable)}\nargs=[{json.dumps(str(cli))}]\n",
        "utf8",
    )
    monkeypatch.setenv("CRAM_COACH_CORE", "offline")
    monkeypatch.setenv("CRAM_COACH_INDEX_PROVIDER", "cli")
    jobs = web.Jobs(data)
    queued = service.run_index(
        data,
        "C",
        "ingest",
        path=source(tmp_path, 2),
        index_mode="ai",
        background=jobs.start,
    )
    frames = list(jobs.events(jobs.table[queued["job"]]))
    assert frames[-1]["state"] == "done"
    assert frames[-1]["result"]["index"]["mode"] == "ai", frames[-1]
    assert {f["progress"]["stage"] for f in frames if "progress" in f} == {
        "map",
        "reduce",
        "publish",
    }
    assert str(tmp_path) not in str(frames)
    assert service.handle(data, "outline", "C")["concepts"][0]["title"] == "reduce"
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: pytest.fail("checkpoint not reused")
    )
    fresh = web.Jobs(data)
    job = fresh.start(dict(task="index", course="C", index_mode="ai"))
    last = list(fresh.events(fresh.table[job["job"]]))[-1]
    assert last["result"]["index"]["reused_batches"] == 2


def test_semantic_checkpoints_survive_snapshot_id_translation(tmp_path, monkeypatch):
    from cram_coach import snapshots

    first, second = tmp_path / "first", tmp_path / "second"
    monkeypatch.setattr(providers, "run", lambda d, t, p, e, **kw: result(p))
    service.handle(first, "ingest", "C", path=source(tmp_path, 2), index_mode="ai")
    service.handle(second, "demo")
    payload = snapshots.backup(first, "C")
    assert snapshots.restore(second, payload, "C")["remapped"]

    def reject(*args, **kwargs):
        raise AssertionError("Model called again")

    monkeypatch.setattr(providers, "run", reject)
    result_after = service.handle(second, "index", "C", index_mode="ai")
    assert result_after["index"]["reused_batches"] == 2
    assert result_after["index"]["mode"] == "ai"
    with closing(connect(second)) as db:
        assert (
            db.execute("""SELECT count(*) FROM concept_pages cp
            JOIN concepts c ON c.id=cp.concept_id JOIN pages p ON p.id=cp.page_id
            WHERE c.active AND c.course='C' AND p.course='C'""").fetchone()[0]
            == 2
        )
