"""Phase 1 evidence projection, historical checks and adjudication."""
from contextlib import closing

from cram_coach import graph, learning_evidence, mastery, mastery_audit, mock_exam, snapshots, srs
from cram_coach.db import connect
from test_v5_mock import _model

import test_t0_mastery
import test_verification

db = test_t0_mastery.db
course = test_verification.course


def test_unknown_and_open_t0_ratings_share_conservative_projection(db):
    card = srs.record(db, "Atlas", 3, 3, 4)
    for flags in ({}, {"closed_book": False}):
        outcome = srs.review(db, "Atlas", dict(card_id=card["id"], mastery_level=4, **flags))
        assert outcome["effective_level"] == 1 and outcome["evidence"] == "assisted"
        assert outcome["closed_book"] is flags.get("closed_book")
        assert db.execute("SELECT mastery_level FROM review_logs ORDER BY id DESC").fetchone()[0] == 1


def test_mock_correction_replays_cause_queue_graph_and_schedule(db):
    def run(action, **args):
        with db:
            return mock_exam.dispatch(db, "Atlas", action, args, _model(5, 0))

    run("mock_create", count=1, mode="closed", dual_grade=True)
    cid, qid = db.execute("SELECT concept_id,question_id FROM mock_items").fetchone()
    run("mock_save", exam_id=1, item_id=1, student_answer=str(qid + 1))
    assert run("mock_submit", exam_id=1)["report"]["review_count"] == 1

    def check(failed):
        assert learning_evidence.profile(db, "Atlas", {})["total"] == int(failed)
        assert learning_evidence.queue(db, "Atlas", {})["total"] == int(failed)
        n = next(n for n in graph.graph(db, "Atlas")["nodes"] if n["id"] == cid)
        assert (n["status"] == "weak") is failed
        assert db.execute("SELECT reps FROM srs_cards").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 1

    check(True)
    for decision in ("primary", "primary", "auxiliary"):
        run("mock_adjudicate", decision=decision, exam_id=1, item_id=1)
        check(decision == "auxiliary")
    assert db.execute("SELECT count(*) FROM learning_events WHERE kind='correction'").fetchone()[0] == 2


def test_legacy_proof_rechecked_offline_and_preserved_across_restore(course, tmp_path):
    for cid, answer in [(1, "213"), (2, "79")]:
        token = course("verification_start", concept_id=cid)["check"]["token"]
        assert course("verification_submit", token=token, answer=answer)["verified_mastery"]
    with closing(connect(tmp_path)) as db, db:
        # Simulate the pre-fix projection. Its original history remains untouched by audit.
        db.execute("DELETE FROM learning_events")
        db.execute("UPDATE attempts SET response='85-6=100=79' WHERE id=2")
        db.commit()
        assert not any(s["verified_mastery"] for s in learning_evidence.states(db, "Lab").values())
        before = db.total_changes
        assert {r["status"] for r in mastery_audit.audit(db, "Lab")} == {"revalidated", "pending"}
        assert db.total_changes == before
        db.execute("BEGIN IMMEDIATE")
        mastery_audit.audit(db, "Lab", apply=True)
        assert mastery_audit.audit(db, "Lab", apply=True) == []
    dest = tmp_path / "restored"
    snapshots.restore(dest, snapshots.backup(tmp_path, "Lab"), "Lab")
    with closing(connect(dest)) as db:
        states = learning_evidence.states(db, "Lab")
        assert states[1]["verified_mastery"] and states[2]["pending_verification"]
        assert db.execute("SELECT response FROM attempts WHERE id=2").fetchone()[0] == "85-6=100=79"


def test_legacy_wrong_t0_clean_is_held_without_changing_original(db):
    db.execute("INSERT INTO attempts(course,qid,response,score) VALUES('Atlas',3,'99',100)")
    mastery.record(db, "Atlas", 3, True, {}, kind="grade", source_id=1)
    assert mastery.progress(db, "Atlas", True)["green"] == 1
    assert mastery_audit.audit(db, "Atlas", apply=True)[0]["status"] == "pending"
    assert db.execute("SELECT outcome FROM t0_events").fetchone()[0] == "clean"
    assert mastery.progress(db, "Atlas", True)["green"] == 0
