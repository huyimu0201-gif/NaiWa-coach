"""Offline, content-free mastery review. Read-only unless --apply is explicit."""

from contextlib import closing
from pathlib import Path
import argparse
import json
import sqlite3

from . import engine, learning_evidence, mastery, mock_exam, verification
from .db import connect


def _valid(question, answer):
    if not answer or not question["answer"]:
        return False
    result = engine.mark_lines(dict(question), answer)
    return bool(result["passed"] and result["score"] == 100 and not result.get("pending_verification"))


def _check(db, course, cid):
    trial = db.execute(
        """SELECT t.*,a.assisted,a.uncertain,a.response,a.qid FROM verification_trials t
           LEFT JOIN attempts a ON a.id=t.attempt_id AND a.course=t.course
           WHERE t.course=? AND t.concept_id=? AND t.outcome='passed'
           ORDER BY t.rowid DESC LIMIT 1""", (course, cid),
    ).fetchone()
    if not trial or not trial["qid"] or trial["assisted"] or trial["uncertain"]:
        return "insufficient_evidence"
    source = db.execute(
        """SELECT q.*,p.anchor,p.filename,p.num FROM active_questions q JOIN pages p ON p.id=q.page_id
           JOIN concept_pages cp ON cp.page_id=q.page_id AND cp.concept_id=?
           WHERE q.course=? AND q.id=?""", (cid, course, trial["question_id"]),
    ).fetchone()
    if not source:
        return "source_changed"
    variant = None
    if trial["kind"] == "verified_variant":
        variant = next((v for v in verification._variants(db, source)
                        if verification.fingerprint(v["stem"]) == trial["fingerprint"]), None)
        if not variant:
            return "source_changed"
    if verification._signature(source, variant) != trial["signature"]:
        return "source_changed"
    question = dict(source) | (variant or {})
    if not _valid(question, trial["response"]):
        return "local_grade"
    if trial["blind"] and not verification._blind_start(question, source["anchor"], trial["first_step"] or ""):
        return "first_step"
    if verification.coverage_gaps(db, course, cid, source, question, before_attempt=trial["attempt_id"]):
        return "incomplete"
    return None


def audit(db, course, *, apply=False):
    """Do not touch raw attempts, submitted scores, trial outcomes or original T0 events."""
    if apply and not db.in_transaction:
        raise ValueError("Apply inside a write transaction")
    if mock_exam.closed_lock(db, course):
        raise ValueError("Close the exam before auditing this course")
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    reports = []
    if "learning_state" in tables:
        for row in db.execute(
            "SELECT * FROM learning_state WHERE course=? AND verified_at IS NOT NULL", (course,)
        ).fetchall():
            cid = row["concept_id"]
            if "learning_events" in tables and db.execute(
                """SELECT 1 FROM learning_events WHERE course=? AND concept_id=? AND occurred_at=?
                   AND via=? AND rules=1""", (course, cid, row["verified_at"], row["verified_via"])
            ).fetchone():
                continue
            reason = _check(db, course, cid)
            reports.append(dict(concept_id=cid, status="pending" if reason else "revalidated", reason=reason))
            if apply:
                if reason:
                    learning_evidence.record(db, course, cid, "pending_verification")
                    db.execute("""UPDATE concepts SET mastery_level=min(mastery_level,3),mastery=min(mastery,2)
                                  WHERE course=? AND id=?""", (course, cid))
                else:
                    db.execute(
                        """INSERT INTO learning_events(course,concept_id,occurred_at,kind,via)
                           VALUES(?,?,?,'revalidated',?)""",
                        (course, cid, row["verified_at"], row["verified_via"]),
                    )
    if "t0_events" not in tables:
        return reports
    affected = set()
    for event in db.execute(
        """SELECT * FROM t0_events WHERE course=? AND outcome='clean' AND kind IN ('grade','mock')""",
        (course,),
    ).fetchall():
        if event["kind"] == "grade":
            item = db.execute(
                """SELECT q.*,p.anchor,p.filename,p.num,a.response FROM attempts a JOIN questions q ON q.id=a.qid
                   JOIN pages p ON p.id=q.page_id WHERE a.course=? AND a.id=? AND a.qid=?
                   AND NOT a.assisted AND NOT a.uncertain""", (course, event["source_id"], event["qid"])
            ).fetchone()
            valid = item and _valid(item, item["response"])
        else:
            item = db.execute(
                """SELECT i.*,p.anchor FROM mock_items i JOIN mock_exams e ON e.id=i.exam_id
                   JOIN questions q ON q.id=i.question_id JOIN pages p ON p.id=q.page_id
                   WHERE e.course=? AND i.id=? AND i.question_id=? AND e.mode='closed'
                   AND e.status='submitted' AND NOT i.guessed AND NOT i.flagged""",
                (course, event["source_id"], event["qid"]),
            ).fetchone()
            valid = False
            if item and item["snapshot_json"]:
                question = dict(item) | json.loads(item["snapshot_json"])
                mock_exam._merge_draft(question)
                valid = _valid(question, question["student_answer"])
        if not valid:
            reports.append(dict(event_id=event["id"], question_id=event["qid"], status="pending"))
            if apply:
                db.execute("INSERT OR IGNORE INTO mastery_holds VALUES(?,?,'local_grade')",
                           (course, event["id"]))
                affected.add(event["qid"])
    for qid in affected:
        mastery.replay(db, course, qid)
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--course", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    path = (args.data_dir / "study.sqlite").resolve(strict=True)
    with closing(connect(args.data_dir) if args.apply else
                 sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN IMMEDIATE" if args.apply else "BEGIN")
        print(json.dumps(audit(db, args.course, apply=args.apply)))


if __name__ == "__main__":
    main()
