"""Cross-device, privacy, publication and local file safety regression gates."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
import json
import sys
from threading import Event

import pytest

from cram_coach import cli, graph, learning_evidence, mobile, operations, service, snapshots, srs, web
from cram_coach.db import connect
import test_verification

course = test_verification.course


def test_delayed_phone_miss_cannot_revoke_a_newer_blind_pass(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        card = srs.record(db, "Lab", 1, 1, 4)
    trial = next(t for t in course("blind_test")["items"] if "71" in t["stem"])
    assert course("verification_submit", token=trial["token"], answer="213", first_step="71×3")["verified_mastery"]
    with closing(connect(tmp_path)) as db:
        event = dict(event_id="phone.late.7", kind="review", course="Lab", card_id=card["id"],
                     mastery_level=1, occurred_at=(datetime.now(UTC) - timedelta(days=2)).isoformat())
        assert mobile.sync_events(db, [event, event]) == dict(accepted=["phone.late.7"], duplicates=["phone.late.7"])
        node = next(n for n in graph.graph(db, "Lab")["nodes"] if n["id"] == 1)
        assert node["status"] == "mastered" and node["mastery_level"] == 5
        assert node["verified_mastery"] and not node["in_remediation"]
        assert not learning_evidence.queue(db, "Lab", {})["items"]
        assert db.execute("SELECT count(*) FROM review_logs WHERE card_id=?", (card["id"],)).fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM learning_events WHERE kind='failure'").fetchone()[0] == 1
        newer = event | dict(event_id="phone.current.8", occurred_at=datetime.now(UTC).isoformat())
        mobile.sync_events(db, [newer])
        assert not learning_evidence.states(db, "Lab")[1]["verified_mastery"]


def test_equal_time_ratings_follow_sequence_then_event_id_across_batches(course, tmp_path):
    now = datetime.now(UTC) - timedelta(days=1)
    with closing(connect(tmp_path)) as db, db:
        card = srs.record(db, "Lab", 1, 1, 4, reviewed_at=now-timedelta(hours=1))
    event = dict(kind="review", course="Lab", card_id=card["id"], occurred_at=now.isoformat(),
                 closed_book=True, device_sequence=6)
    batch = [
        event | dict(event_id="phone-b", mastery_level=2),
        event | dict(event_id="phone-a", mastery_level=1),
        event | dict(event_id="phone-z", device_sequence=5, mastery_level=1),
    ]
    backup = snapshots.backup(tmp_path, "Lab")
    results = []
    for i, order in enumerate([batch, list(reversed(batch))]):
        dest = tmp_path / str(i)
        snapshots.restore(dest, backup, "Lab")
        with closing(connect(dest)) as db:
            for rating in order:
                mobile.sync_events(db, [rating])
            results.append(tuple(db.execute(
                """SELECT c.mastery_level,s.stability,s.difficulty,s.reps,l.reason,l.failures
                   FROM srs_cards s JOIN concepts c ON c.id=s.concept_id
                   JOIN learning_state l ON l.concept_id=c.id WHERE s.id=?""", (card["id"],)
            ).fetchone()))
    assert results[0] == results[1]
    assert results[0][0] == 2 and results[0][-2:] == ("uncertain", 3)


def test_notes_and_inline_keys_are_separated_before_indexing(tmp_path):
    root, data = tmp_path / "src", tmp_path / "data"
    root.mkdir()
    (root / "slide.md").write_text(
        "Q: 选出物理量\nA. 质量\nB. 时间\n【演讲者备注】\n答案: A 解析: HiddenLectureKey", "utf8")
    (root / "quiz.md").write_text("Q: What is constant? Answer: Momentum Analysis: HiddenInlineKey", "utf8")
    (root / "third.md").write_text(
        "Lecture A\nQ: Gravity?【答案】Force Solution: HiddenEnglishKey", "utf8")
    service.handle(data, "ingest", "Physics", path=root)
    with closing(connect(data)) as db:
        quiz = list(db.execute("SELECT stem,options,answer,analysis FROM questions ORDER BY id"))
        assert {q["answer"] for q in quiz} == {"A", "Momentum", "Force"}
        assert all("Hidden" not in q["stem"]+q["options"] for q in quiz)
        assert all("Hidden" in q["analysis"] for q in quiz)
        assert "HiddenLectureKey" in db.execute("SELECT original FROM private_page_text").fetchone()[0]
        assert "Hidden" not in str([tuple(r) for r in db.execute("SELECT title,anchor,body FROM pages")])
        assert "Hidden" not in str(mobile.snapshot(db, "Physics")["nodes"])
    for term in ("答案", "HiddenLectureKey", "HiddenInlineKey", "HiddenEnglishKey"):
        with pytest.raises(LookupError, match="No coverage"):
            service.handle(data, "search", "Physics", query=term)


def test_legacy_speaker_solution_is_private_after_snapshot_restore(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Physics')")
        text = "Gravity\n【演讲者备注】\n答案: A 解析: PrivateSolution"
        db.execute("""INSERT INTO pages(course,title,anchor,body,filename,num)
                      VALUES('Physics','Gravity','PrivateSolution',?,'deck.pptx',1)""", (text,))
        db.execute("INSERT INTO idx(rowid,title,anchor,body) VALUES(1,'Gravity','PrivateSolution',?)", (text,))
    dest = tmp_path / "copy"
    snapshots.restore(dest, snapshots.backup(tmp_path, "Physics"), "Physics")
    with pytest.raises(LookupError, match="No coverage"):
        service.handle(dest, "search", "Physics", query="PrivateSolution")
    assert "PrivateSolution" not in str(service.handle(dest, "page", "Physics", id=1))
    with closing(connect(dest)) as db:
        assert "PrivateSolution" in db.execute("SELECT original FROM private_page_text").fetchone()[0]


def test_anki_cli_refuses_collision_and_cleans_incomplete_output(tmp_path, monkeypatch, capsys):
    target = tmp_path / "test.apkg"
    monkeypatch.setattr(sys, "argv", ["naiwa-coach", "export-anki", "--data-dir", str(tmp_path),
                                     "--json", "-o", str(target)])
    monkeypatch.setattr(cli, "anki_package", lambda *_: b"new")
    target.write_bytes(b"previous")
    assert cli.main() == 2
    assert "exists" in json.loads(capsys.readouterr().out)["error"]
    assert target.read_bytes() == b"previous"
    monkeypatch.setattr(cli.os, "fsync", lambda _: (_ for _ in ()).throw(OSError("full")))
    with pytest.raises(OSError):
        cli._publish_deck(tmp_path / "partial.apkg", b"data")
    assert list(tmp_path.iterdir()) == [target]


def test_published_outline_receipt_survives_disconnect_cancel_and_restart(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    jobs = web.Jobs(tmp_path)
    blocked, release = Event(), Event()
    real = operations.publish_index

    def delayed(db, course, result):
        real(db, course, result)
        blocked.set()
        assert release.wait(6)

    monkeypatch.setattr(operations, "publish_index", delayed)
    req = dict(task="index", course="Orbit", index_mode="auto", operation_id="publish-once-01")
    job = jobs.start(req)["job"]
    try:
        assert blocked.wait(6)
        assert jobs.poll(job, True)["state"] == "committing"
        fresh = web.Jobs(tmp_path)
        restored = fresh.start(req)
        assert restored["state"] == "completed"
        version = fresh.poll(restored["job"], False)["result"]["index"]["published_version"]
    finally:
        release.set()
    with jobs.lock:
        assert jobs.lock.wait_for(lambda: jobs.table[job].result is not None, 5)
    final = jobs.poll(job, True)
    assert final["state"] == "completed"
    assert final["result"]["index"]["published_version"] == version
    # Evicting the live stream must not lose a durable publication receipt.
    with jobs.lock:
        del jobs.table[job]
    recovered = jobs.start(req)
    assert jobs.poll(recovered["job"], False)["result"]["index"]["published_version"] == version
    with closing(connect(tmp_path)) as db:
        assert db.execute("SELECT count(*) FROM index_receipts").fetchone()[0] == 1


def test_retained_outline_does_not_claim_a_new_published_version(tmp_path):
    service.handle(tmp_path, "demo")
    op = operations.Operation("retained-result", tmp_path / "events.jsonl", 0, lambda: None, None)
    with closing(connect(tmp_path)) as db, operations.running(op):
        db.execute("BEGIN IMMEDIATE")
        result = dict(published=False, paused=True, concepts=2)
        operations.publish_index(db, "Orbit", result)
        assert op.receipt["index"] == {"published": False, "paused": True, "concepts": 2}
        assert "published_version" not in result


def test_cancel_at_last_publish_checkpoint_rolls_back_entire_write(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    jobs = web.Jobs(tmp_path)
    blocked, release = Event(), Event()
    real = operations.publish_index

    def delayed(db, course, result):
        db.execute("UPDATE concepts SET title='MUST_ROLL_BACK' WHERE course=?", (course,))
        blocked.set()
        assert release.wait(6)
        real(db, course, result)

    monkeypatch.setattr(operations, "publish_index", delayed)
    job = jobs.start(dict(task="index", course="Orbit", operation_id="before-commit-01"))["job"]
    try:
        assert blocked.wait(6)
        assert jobs.poll(job, True)["state"] == "cancel_requested"
    finally:
        release.set()
    with jobs.lock:
        assert jobs.lock.wait_for(lambda: jobs.table[job].result is not None, 5)
    assert jobs.poll(job, False)["state"] == "cancelled"
    with closing(connect(tmp_path)) as db:
        assert not db.execute("SELECT 1 FROM concepts WHERE title='MUST_ROLL_BACK'").fetchone()
        assert not db.execute("SELECT 1 FROM index_receipts").fetchone()


def test_library_restore_barrier_excludes_all_courses_and_releases_on_error(tmp_path):
    jobs = web.Jobs(tmp_path)
    with jobs.request(), pytest.raises(web.JobsBusy), jobs.exclusive():
        pytest.fail("A writer must prevent a full restore")
    with pytest.raises(OSError), jobs.exclusive():
        with pytest.raises(web.JobsBusy), jobs.request():
            pytest.fail("New work must not enter")
        with pytest.raises(web.JobsBusy):
            jobs.start(dict(course="B", task="index"))
        raise OSError("invalid archive")
    with jobs.request():
        assert not jobs.maintenance
