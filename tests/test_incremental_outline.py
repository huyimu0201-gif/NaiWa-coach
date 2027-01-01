"""Real imports, receipts and graph transactions with a recording model."""

from contextlib import closing
import json
from threading import Event

import pytest

from cram_coach import (
    course_compiler, index_scope, indexing, learning_evidence, operations, outline, providers,
    service, snapshots, web,
)
from cram_coach.db import connect


def api(data, action, **args):
    return service.handle(data, action, "Geo", **args)


def submit(data, preview, **args):
    return api(data, "index", index_mode="ai", preview_token=preview["preview_token"],
               force_recompute=preview["force_recompute"], **args)["index"]


@pytest.fixture
def prepared(tmp_path, monkeypatch):
    data = tmp_path / "study"
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_EMBEDDING_PROVIDER", "offline")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "appdata"))
    old = tmp_path / "old"
    old.mkdir()
    (old / "private-old.md").write_text("Anchor: Surface\nOLD_BODY_1 square tiles", "utf8")
    (old / "private-more.md").write_text("Area of a circle OLD_BODY_2", "utf8")
    api(data, "ingest", path=old)
    calls = []

    def model(data, task, payload, event, **kwargs):
        assert task == "index"
        with closing(connect(data)) as conn:
            conn.execute("BEGIN IMMEDIATE")  # model work cannot hold the writer
        calls.append(payload)
        ids = [r["id"] for r in payload["pages"]]
        area = dict(chapter="Geometry", title="Area", stars=2, prereqs=[])
        if payload["protocol"] == "merge-v1":
            concepts = [dict(area, pages=[ids[0]])]
            if len(ids) > 1:
                concepts.append(dict(chapter="Geometry", title="Volume", stars=3,
                                     pages=ids[1:], prereqs=["Area"]))
            out = dict(concepts=concepts)
        elif payload["stage"] == "map":
            out = dict(concepts=[area])
        else:
            out = dict(assign=[[i, 1] for i in ids])
        return dict(provider="local", text=json.dumps(out))

    monkeypatch.setattr(providers, "run", model)
    assert submit(data, api(data, "index_preview"))["published"]
    calls.clear()
    cid = api(data, "outline")["concepts"][0]["id"]
    with closing(connect(data)) as db, db:
        db.execute("INSERT INTO concept_notes(concept_id,note) VALUES(?, 'PRIVATE_NOTE')", (cid,))
        db.execute("INSERT INTO concept_messages(concept_id,role,content) VALUES(?, 'user','PRIVATE_CHAT')", (cid,))
        db.execute("UPDATE concepts SET mastery=3,assessment=2,assessed=1 WHERE id=?", (cid,))
        learning_evidence.passed(db, "Geo", cid, "holdout")
    folder = tmp_path / "extra"
    folder.mkdir()
    (folder / "private-new.md").write_text(
        "## Page 1\nAnchor: Tiling\nNEW_BODY triangles\n"
        "## Page 2\nQ: NEW_QUIZ What volume?\nA. One\nB. Two\n答案：SECRET_KEY", "utf8"
    )
    assert api(data, "ingest", path=folder, index_mode="ai")["files"] == 1
    assert not calls
    return data, cid, calls


def history(data, cid):
    with closing(connect(data)) as db:
        return [
            [tuple(r) for r in db.execute(f"SELECT * FROM {table} WHERE {key}=? ORDER BY rowid", (cid,))]
            for table, key in (("concepts", "id"), ("concept_notes", "concept_id"),
                               ("concept_messages", "concept_id"), ("learning_state", "concept_id"),
                               ("learning_events", "concept_id"))
        ]


def test_incremental_canvas_tracks_sources_and_undo_without_copying_mastery(prepared, monkeypatch):
    data, cid, _ = prepared
    annotation = dict(id=cid, exam_weight="core", weight_reason="Original grouping",
                      logic_summary="Start with the square tiles.")
    with monkeypatch.context() as patch:
        patch.setenv("NAIWA_COACH_REASONING_PROVIDER", "local")
        patch.setenv("NAIWA_COACH_REASONING_MODEL", "fixture")
        patch.setattr(providers, "run", lambda *a, **kw: dict(provider="local", text=json.dumps(
            dict(nodes=[annotation]))))
        service.model(data, "logic_canvas_generate", "Geo",
                      route_token=api(data, "settings")["reasoning_route_token"])
    original = api(data, "logic_canvas")
    assert original["mode"] == "ai"
    report = submit(data, api(data, "index_preview"))
    current = api(data, "logic_canvas")
    assert current["source_revision"] != original["source_revision"]
    assert current["mode"] == "fallback" and current["stale"]
    assert annotation["logic_summary"] not in str(current)
    area, volume = sorted(current["nodes"], key=lambda n: n["title"])
    assert area["id"] == cid and area["status"] == "mastered"
    assert volume["title"] == "Volume" and volume["status"] == "unstarted"
    api(data, "outline_undo", undo_id=report["undo_id"])
    assert api(data, "logic_canvas") == original


def test_merge_only_new_material_preserves_old_ids_and_history(prepared, monkeypatch):
    data, cid, calls = prepared
    saved = history(data, cid)
    assert all(saved)
    before = api(data, "tree")
    original = indexing.map_page

    def new_only(row, *args):
        assert row["filename"] == "private-new.md"
        return original(row, *args)

    with monkeypatch.context() as guard:
        guard.setattr(indexing, "map_page", new_only)
        preview = api(data, "index_preview")
        assert (preview["scope"], preview["file_count"], preview["page_count"],
                preview["question_count"]) == ("incremental", 1, 2, 1)
        assert preview["skeleton"] == [["Geometry", "Area"]]
        assert not calls
        report = submit(data, preview)
        assert report["published"] and report["model_calls"] == 1
        payload, = calls
        assert payload["skeleton"] == preview["skeleton"]
        assert sorted(set(index_scope._fields(payload))) == preview["fields"]
        assert [r["text"] for r in payload["pages"]] == preview["samples"]
        assert "NEW_BODY" in str(payload) and "NEW_QUIZ" in str(payload)
        for secret in ("OLD_BODY", "private-", "SECRET_KEY", "PRIVATE_NOTE", "PRIVATE_CHAT"):
            assert secret not in str([preview, payload])
        empty = api(data, "index_preview")
        assert empty["scope"] == "empty" and not empty["fields"] and empty["page_count"] == 0
        assert not submit(data, empty)["published"] and len(calls) == 1
    assert history(data, cid) == saved
    detail = api(data, "concept", id=cid)
    assert detail["concept"]["verified_mastery"] and len(detail["pages"]) == 3
    volume = next(c for c in api(data, "outline")["concepts"] if c["title"] == "Volume")
    assert volume["prereqs"] == [cid] and volume["question_count"] == 1
    api(data, "outline_undo", undo_id=report["undo_id"])
    assert api(data, "tree") == before and history(data, cid) == saved
    assert api(data, "index_preview")["page_count"] == 2
    full = api(data, "index_preview", force_recompute=True)
    assert full["scope"] == "full" and not full["skeleton"] and full["file_count"] == 3
    assert submit(data, full)["published"]
    assert "OLD_BODY" in str(calls[1:]) and "NEW_BODY" in str(calls[1:])


def test_approval_rejects_mutation_and_stale_skeleton(prepared, monkeypatch):
    data, cid, calls = prepared
    preview = api(data, "index_preview")
    with monkeypatch.context() as patch:
        original = course_compiler.Checkpoints.merge

        def expand(self, payload):
            payload["skeleton"].append(["Unauthorized", "Old topic"])
            return original(self, payload)

        patch.setattr(course_compiler.Checkpoints, "merge", expand)
        with pytest.raises(index_scope.Changed):
            submit(data, preview)
    api(data, "concept_edit", id=cid, title="Plane area")
    with pytest.raises(index_scope.Changed):
        submit(data, preview)
    assert not calls and api(data, "index_preview")["skeleton"][0][1] == "Plane area"


def test_cancel_after_merge_before_receipt_rolls_back_and_retry_survives_restore(prepared, tmp_path, monkeypatch):
    data, cid, calls = prepared
    before, saved = api(data, "tree"), history(data, cid)
    stop = Event()
    preview = api(data, "index_preview")
    with monkeypatch.context() as patch:
        def abort(db, course, result):
            assert result["published"] and db.in_transaction
            assert db.execute("SELECT count(*) FROM outline_sources").fetchone()[0] == 4
            stop.set()
            raise ValueError("Cancelled")

        patch.setattr(operations, "publish_index", abort)
        with pytest.raises(ValueError, match="Cancelled"):
            service.run_index(data, "Geo", "index", cancel=stop, index_mode="ai",
                              preview_token=preview["preview_token"])
    assert api(data, "tree") == before and history(data, cid) == saved
    assert api(data, "index_preview") == preview
    restored = tmp_path / "restored"
    service.handle(restored, "demo")
    assert snapshots.restore(restored, snapshots.backup(data, "Geo"), "Geo")["remapped"]
    approved = api(restored, "index_preview")
    assert approved["scope"] == "incremental" and approved["page_count"] == 2
    task = dict(task="index", course="Geo", index_mode="ai", operation_id="incremental-001",
                preview_token=approved["preview_token"])
    jobs = web.Jobs(restored)
    key = jobs.start(task)["job"]
    receipt = list(jobs.events(jobs.table[key]))[-1]["result"]["index"]
    assert receipt["published_version"] and receipt["reused_batches"] == 1
    reboot = web.Jobs(restored)
    result = reboot.poll(reboot.start(task)["job"], False)["result"]
    assert result["index"]["published_version"] == receipt["published_version"]
    assert len(calls) == 1 and api(restored, "index_preview")["scope"] == "empty"


def test_index_progress_burst_does_not_flood_webview(tmp_path, monkeypatch):
    def burst(data, progress, **kwargs):
        for stage in ("map", "reduce"):
            for i in range(5001):
                progress(stage, i, 5000, "")
            for _ in range(200):
                progress(stage, 5000, 5000, "")
        progress("publish", 0, 1, "")
        operations.begin_commit()
        progress("publish", 1, 1, "")
        return {"ok": True}

    monkeypatch.setattr(web, "run_index", burst)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    jobs = web.Jobs(tmp_path)
    job = jobs.table[jobs.start(dict(task="index", operation_id="stress-10000"))["job"]]
    frames = list(jobs.events(job))
    assert job.cursor < 64 and frames[-1]["state"] == "completed"
    observed = {(f["progress"]["stage"], f["progress"]["current"]) for f in frames if "progress" in f}
    assert {("map", 5000), ("reduce", 5000), ("publish", 1)} <= observed


def test_question_bank_publication_does_not_rescan_assignments_per_question(tmp_path):
    # Count SQLite VM instructions, independent of CPU speed or desktop load.
    def cost(n):
        ticks = 0

        def count():
            nonlocal ticks
            ticks += 1
            return 0

        with closing(connect(tmp_path / str(n))) as db, db:
            db.execute("INSERT INTO courses(name) VALUES('Geo')")
            db.execute("INSERT INTO pages(id,course,filename,num) VALUES(1,'Geo','bank.md',1)")
            owners = dict.fromkeys(range(1, n + 1), "Area")
            db.executemany(
                "INSERT INTO questions(id,course,page_id,stem) VALUES(?,'Geo',1,?)",
                ((i, f"Question {i}") for i in owners)
            )
            db.set_progress_handler(count, 1000)
            outline.replace(db, "Geo", [dict(chapter="Geometry", title="Area", pages=[1],
                                              stars=2, prereqs=[])], {1},
                            question_topics=owners, summary_only=True)
            db.set_progress_handler(None, 0)
            assert db.execute("SELECT count(*) FROM questions WHERE concept_id=1").fetchone()[0] == n
        return ticks

    # Four times as many questions used to take nearly sixteen times the work.
    assert cost(2000) < 6 * cost(500)
