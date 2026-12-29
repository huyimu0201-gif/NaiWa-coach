"""Phase 3. Snapshot recovery and nine MCP tools against disposable libraries."""

from contextlib import closing
from datetime import date
from functools import partial
import json
import sqlite3

import pytest

from cram_coach import db, mcp_server, service, time_machine


@pytest.mark.parametrize(
    "damaged", [b"", b"not a sqlite archive", b"SQLite format 3\0" + bytes(100)]
)
def test_backup_retry_quarantines_original_and_restores_fresh_archive(
    tmp_path, damaged
):
    run = partial(service.handle, tmp_path)
    run("setup", "Before")
    day = date.today().isoformat()
    folder = tmp_path / "backups"
    original = folder / f"study-{day}.sqlite"
    original.write_bytes(damaged)
    assert not run("backup_health")["healthy"]
    run("setup", "After")
    assert original.read_bytes() == damaged  # automatic checks never move files
    report = run("backup_health", retry=True)
    assert report["healthy"] and not report["error_code"]
    [daily] = report["snapshots"]
    sid = daily["snapshot_id"]
    assert sid.startswith(day + "-retry-") and daily["kind"] == "daily"
    [saved] = (folder / "quarantine").rglob("*.sqlite")
    assert saved.read_bytes() == damaged and saved.name == original.name
    assert "Error-" in saved.parent.name
    assert not original.exists()
    with closing(
        sqlite3.connect(
            (folder / f"study-{sid}.sqlite").as_uri() + "?mode=ro", uri=True
        )
    ) as src:
        assert src.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert src.execute("SELECT name FROM courses ORDER BY name").fetchall() == [
            ("After",),
            ("Before",),
        ]
    # A restart cannot re-select the broken ID or silently map it to new bytes.
    time_machine._states.pop(tmp_path.resolve())
    assert run("backup_health")["healthy"]
    with pytest.raises(LookupError):
        run("snapshot_restore", snapshot_id=day, confirm=True)
    run("setup", "Later")
    assert run("snapshot_restore", snapshot_id=sid, confirm=True)["undo_snapshot_id"]
    assert [row["name"] for row in run("courses")["courses"]] == ["After", "Before"]
    assert saved.read_bytes() == damaged


def test_backup_retry_reads_published_file_and_survives_repeat_damage(
    tmp_path, monkeypatch
):
    run = partial(service.handle, tmp_path)
    run("setup", "Lab")
    folder = tmp_path / "backups"
    data = folder / f"study-{date.today()}.sqlite"
    data.write_bytes(b"broken")
    verify = time_machine._verify
    visited = []

    def fail_readback(path):
        visited.append(path)
        if "-retry-" in path.name:
            path.write_bytes(b"second failure")
        verify(path)

    with monkeypatch.context() as context:
        context.setattr(time_machine, "_verify", fail_readback)
        assert not run("backup_health", retry=True)["healthy"]
    assert visited[0] == data and "-retry-" in visited[-1].name
    result = run("backup_health", retry=True)
    assert result["healthy"] and len(result["snapshots"]) == 1
    assert {p.read_bytes() for p in (folder / "quarantine").rglob("*.sqlite")} == {
        b"broken",
        b"second failure",
    }


def rpc(data, name, **args):
    req = dict(
        jsonrpc="2.0",
        id=17,
        method="tools/call",
        params=dict(name=name, arguments=args),
    )
    reply = json.loads(
        json.dumps(mcp_server.dispatch(data, json.loads(json.dumps(req))))
    )
    assert reply["id"] == 17 and "error" not in reply, reply
    result = reply["result"]
    if not result["isError"]:
        assert json.loads(result["content"][0]["text"]) == result["structuredContent"]
    return result


@pytest.fixture
def lab(tmp_path, learned_deck):
    data = tmp_path / "data"
    source = tmp_path / "source"
    source.mkdir()
    (source / "lesson.md").write_text(
        "Anchor: velocity\nQ: 2 + 3\nAnswer: 5\n", encoding="utf8"
    )
    run = partial(service.handle, data, course="Lab")
    run("ingest", path=source, offline=True)
    learned_deck("Lab", data=data)
    run("flashcards")
    return data, run


def excerpt(run):
    page = run("page", id=1)
    return run(
        "study_cards",
        mode="excerpt",
        scope_id=page["scope_id"],
        page_id=1,
        page_version=page["page_version"],
        front="What quantity?",
        back="velocity",
    )["card_ids"][0]


def current(data, cid):
    plan = rpc(data, "get_exam_plan", course="Lab")["structuredContent"]
    row = next(c for c in plan["due_cards"] if c["id"] == cid)
    return dict(card_id=cid, scope_id=row["scope_id"], card_version=row["card_version"])


@pytest.mark.parametrize(
    "state", ["normal", "versioned", "expired", "locked", "no_course"]
)
def test_mcp_nine_tools_by_library_state(tmp_path, lab, state):
    data, run = lab
    if state == "no_course":
        data = tmp_path / "empty"
        target = dict(card_id=1)
    elif state == "normal":
        [first, *_] = rpc(data, "get_exam_plan", course="Lab")["structuredContent"][
            "due_cards"
        ]
        target = dict(card_id=first["id"])
    else:
        target = current(data, excerpt(run))
        if state == "expired":
            with closing(db.connect(data)) as conn, conn:
                conn.execute("UPDATE pages SET body='velocity revised' WHERE id=1")
        if state == "locked":
            run("mock_create", mode="closed", count=1)
    calls = {
        "list_courses": ({}, "courses"),
        "get_t0_mastery": ({}, "total"),
        "get_weak_chain": ({}, "weak_chains"),
        "search_evidence": (dict(query="velocity"), "results"),
        "run_lens": (dict(lens_id="premortem"), "content"),
        "generate_drill": ({}, "step"),
        "export_exam_kit": ({}, "html"),
        "get_exam_plan": ({}, "due_cards"),
        "log_mistake_or_srs": (dict(**target, mastery_level=1), "card"),
    }
    assert len(calls) == 9 and calls.keys() == mcp_server.TOOLS.keys()
    for name, (args, key) in calls.items():
        if name != "list_courses":
            args["course"] = "Lab"
        result = rpc(data, name, **args)
        if state == "locked" and name not in {"list_courses", "get_exam_plan"}:
            assert (
                result["isError"] and result["content"][0]["text"] == "exam_locked"
            ), name
        elif state == "no_course" and name != "list_courses":
            assert (
                result["isError"]
                and "No matching course" in result["content"][0]["text"]
            ), name
        elif state == "expired" and name == "log_mistake_or_srs":
            assert result["isError"] and "get_exam_plan" in result["content"][0]["text"]
        else:
            assert not result["isError"], (name, result)
            output = result["structuredContent"]
            assert key in output
            if name == "get_exam_plan":
                assert output["locked"] == (state == "locked")
                if state == "locked":
                    assert output[key] == []
                if state == "expired":
                    assert all(c["id"] != target["card_id"] for c in output[key])
            if name == "list_courses":
                assert bool(output[key]) == (state != "no_course")
            if name == "log_mistake_or_srs":
                assert (
                    output[key]["id"] == target["card_id"] and output[key]["reps"] == 1
                )
    with closing(db.connect(data)) as conn:
        assert conn.execute("SELECT count(*) FROM review_logs").fetchone()[0] == int(
            state in {"versioned", "normal"}
        )


def test_mcp_version_contract_and_stale_write_rollback(lab):
    data, run = lab
    review = "log_mistake_or_srs"
    schema = next(t["inputSchema"] for t in mcp_server.catalog() if t["name"] == review)
    for field in ("scope_id", "card_version"):
        assert schema["properties"][field] == {"type": "string"}
        assert field not in schema["required"]
    cid = excerpt(run)
    target = current(data, cid)
    ordinary = run("flashcards")["cards"][0]
    for ref in (
        {"card_id": cid},
        target | {"scope_id": "another"},
        target | {"card_version": "outdated"},
        target | {"card_id": ordinary["id"]},
    ):
        result = rpc(data, review, course="Lab", mastery_level=3, **ref)
        assert result["isError"] and "stale_card" in result["content"][0]["text"]
    with closing(db.connect(data)) as conn:
        assert not conn.execute("SELECT 1 FROM review_logs").fetchone()
    assert not rpc(data, review, course="Lab", mastery_level=3, **target)["isError"]
