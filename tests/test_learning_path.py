"""New courses, lesson activation and learner placement use isolated synthetic data."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
from functools import partial
from hashlib import sha256
from io import BytesIO
import json
import sqlite3
from zipfile import ZipFile

import pytest

from cram_coach import db, learning_path, mobile, service, snapshots, sprint


@pytest.fixture
def lesson(tmp_path):
    service.handle(tmp_path, "demo")
    return partial(service.handle, tmp_path, course="Orbit")


def test_bulk_export_and_new_exercises_create_no_review_debt(lesson, tmp_path):
    # A new question-heavy course can have much more material than today's budget.
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.executemany(
            """INSERT INTO questions(course,page_id,stem,answer)
               VALUES('Orbit',1,?,'Example')""",
            [(f"Question {n}",) for n in range(1450)],
        )
    assert not lesson("flashcards", learned_only=True)["cards"]
    for export in (False, True):
        if export:
            assert lesson("flashcards")["cards"]
            assert service.anki_package(tmp_path, "Orbit").startswith(b"PK")
        for action in ("priority_queue", "panorama"):
            plan = lesson(action, minutes=1)
            assert plan["total"] >= 1450 and plan["queue"]
            assert not plan["postponed"] and not plan["postponed_count"]
            assert not plan["overloaded"] and not plan["overload_minutes"]
            assert not plan["protected_pending"]
        assert lesson("dashboard")["due_count"] == 0
        assert lesson("exam_readiness")["cards"] == 0
        assert not lesson("review_queue")["cards"]
        assert not lesson("audio_brief", source="today")["items"]
        with closing(db.connect(tmp_path)) as conn:
            pack = mobile.snapshot(conn, "Orbit")
            assert not pack["daily"]["postponed_count"]
            assert not any(item.get("card_id") for item in pack["clozes"])


def test_placement_retest_and_time_budget_change_depth_without_grades(lesson, tmp_path):
    today = datetime.now(UTC).date()
    lesson("setup", daily_hours=2, exam=(today + timedelta(days=10)).isoformat())

    def outline():
        result = lesson("outline", timezone="UTC")
        with closing(db.connect(tmp_path)) as conn:
            for item in result["concepts"]:
                assert item["depth"] == learning_path.depth(
                    conn, "Orbit", item["id"], timezone="UTC"
                )
        return result

    fresh = outline()
    for item in fresh["concepts"]:
        assert item["chapter"] != "questions.md"
        assert item["chapter"] == lesson("concept", id=item["id"])["concept"]["chapter"]
    samples = [n for n in fresh["concepts"] if n["sample"]]
    assert 1 < len(samples) <= 5 and all(n["core"] for n in samples)
    assert all(n["depth"] == "deep" and not n["assessed"] for n in samples)
    answers = [dict(id=n["id"], assessment=2) for n in samples]
    assert lesson("placement", answers=answers)["count"] == len(samples)
    assert all(n["depth"] == "standard" for n in outline()["concepts"])
    lesson("setup", daily_hours=1 / 60)
    assert all(n["depth"] == "brief" for n in outline()["concepts"])
    lesson("setup", exam=(today + timedelta(days=3)).isoformat())
    assert outline()["emergency"]
    assert all(n["depth"] == "deep" for n in outline()["concepts"])
    lesson("setup", exam=(today - timedelta(days=1)).isoformat())
    assert not outline()["emergency"]
    lesson("placement", answers=[dict(item, assessment=0) for item in answers])
    for node in outline()["concepts"]:
        assert node["assessment"] == 0 and node["assessed"] == 1
        assert not node["lesson_passed"] and node["mastery_level"] is None
    assert not lesson("review_queue")["cards"]
    assert not lesson("exam_readiness")["review_streak"]


def test_placement_input_is_atomic_and_scoped(lesson, tmp_path):
    first = lesson("outline")["concepts"][0]
    foreign = service.handle(tmp_path, "outline", "Harbor")["concepts"][0]
    valid = dict(id=first["id"], assessment=2)
    for answers in (
        [],
        [valid, valid],
        [valid, dict(valid, id=foreign["id"])],
        [dict(valid, id=True)],
        [dict(valid, assessment=False)],
        [dict(valid, assessment=-1)],
        [dict(valid, assessment=3)],
    ):
        with pytest.raises((ValueError, LookupError)):
            lesson("placement", answers=answers)
        assert not any(n["assessed"] for n in lesson("outline")["concepts"])
    lesson("course_status", status="archived")
    with pytest.raises(ValueError, match="Archived"):
        lesson("placement", answers=[valid])
    lesson("course_status", status="active")
    lesson("mock_create", mode="closed", count=1)
    with pytest.raises(sprint.ExamLocked):
        lesson("placement", answers=[valid])


def test_lesson_releases_its_cards_once_without_fabricating_success(lesson, tmp_path):
    cid = lesson("outline")["concepts"][0]["id"]
    lesson("assess", id=cid, assessment=2)
    lesson("mastery", id=cid, mastery=3)
    lesson("tutor_start", id=cid, mode="quick_card", offline=True)
    assert not lesson("review_queue")["cards"]
    assert not any(n["lesson_passed"] for n in lesson("outline")["concepts"])
    with closing(db.connect(tmp_path)) as conn, conn:
        questions = {
            row[0]
            for row in conn.execute(
                """SELECT q.id FROM active_questions q JOIN concept_pages cp ON cp.page_id=q.page_id
                   WHERE cp.concept_id=? AND q.label='' AND q.parent IS NULL""",
                (cid,),
            )
        }
        assert questions
        count = learning_path.complete(
            conn,
            "Orbit",
            cid,
            card=dict(definition="S = a × b", mistakes="注意面积单位", page_id=3),
        )
        assert count == 2 + len(questions)
        assert not conn.execute("SELECT 1 FROM review_logs").fetchone()
    cards = lesson("review_queue")["cards"]
    assert len(cards) == count == lesson("dashboard")["due_count"]
    assert all(c["concept_id"] == cid and not c["reps"] for c in cards)
    assert {c["question_id"] for c in cards if c["question_id"]} == questions
    concepts = {c["card_type"]: c for c in cards if not c["question_id"]}
    assert concepts["lesson_core"]["back"] == "S = a × b"
    assert concepts["lesson_core"]["source_ref"].endswith("p.7)")
    assert concepts["lesson_pitfall"]["back"] == "注意面积单位"
    assert lesson("exam_readiness")["reviewed"] == 0
    assert lesson("exam_readiness")["projected_retention"] is None
    target = cards[0]["id"]
    reviewed = lesson("review", card_id=target, mastery_level=4)["card"]
    with closing(db.connect(tmp_path)) as conn, conn:
        assert learning_path.complete(conn, "Orbit", cid) == 0
        assert (
            conn.execute(
                "SELECT due_at FROM srs_cards WHERE id=?", (target,)
            ).fetchone()[0]
            == reviewed["due_at"]
        )
        assert conn.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 1
    lesson("placement", answers=[dict(id=cid, assessment=0)])
    forecast = lesson("exam_readiness")
    assert forecast["cards"] == count and forecast["reviewed"] == 1
    assert 0 < forecast["projected_retention"] <= 1
    assert {
        c["concept_id"] for c in lesson("flashcards", learned_only=True)["cards"]
    } == {cid}
    restored = tmp_path / "restored"
    snapshots.restore(restored, snapshots.backup(tmp_path, "Orbit"), "Orbit")
    nodes = service.handle(restored, "outline", "Orbit")["concepts"]
    assert [n["id"] for n in nodes if n["lesson_passed"] and n["assessed"]] == [cid]


def test_legacy_completion_backfill_distinguishes_quick_cards(lesson, tmp_path):
    cids = [n["id"] for n in lesson("outline")["concepts"]]
    with closing(db.connect(tmp_path)) as conn, conn:
        for cid, mode in zip(cids, ("interactive", "quick_card"), strict=True):
            conn.execute(
                """INSERT INTO tutor_sessions(course,concept_id,mode,current_step,status,lesson_json)
                   VALUES('Orbit',?,?,5,'completed','{}')""",
                (cid, mode),
            )
        conn.execute("UPDATE concepts SET assessment=1 WHERE id=?", (cids[1],))
        conn.execute("DROP INDEX placement_by_course")
    # Fresh connection from the perspective of the migration cache.
    db._migrated.pop(tmp_path.resolve(), None)
    with closing(db.connect(tmp_path)) as conn:
        flags = dict(
            conn.execute("SELECT id,lesson_passed FROM concepts WHERE course='Orbit'")
        )
        assert [flags[cid] for cid in cids] == [1, 0]
        assert conn.execute(
            "SELECT assessed FROM concepts WHERE id=?", (cids[1],)
        ).fetchone()[0]
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE concepts SET lesson_passed=2")


def test_legacy_mid_lesson_check_is_not_due_before_passing(lesson, tmp_path):
    cid = lesson("outline")["concepts"][0]["id"]
    sid = lesson("tutor_start", id=cid, offline=True)["session"]["id"]
    for message in ("猜想改变组数", "3"):
        lesson("tutor_reply", session_id=sid, message=message, offline=True)
    with closing(db.connect(tmp_path)) as conn, conn:
        card = conn.execute(
            "SELECT id FROM available_cards WHERE session_id=?", (sid,)
        ).fetchone()
        assert (
            card
            and not conn.execute(
                "SELECT 1 FROM scheduled_cards WHERE id=?", (card[0],)
            ).fetchone()
        )
        learning_path.complete(conn, "Orbit", cid)
        assert conn.execute(
            "SELECT 1 FROM scheduled_cards WHERE id=?", (card[0],)
        ).fetchone()


def test_restore_before_placement_columns_backfills_only_earned_progress(
    lesson, tmp_path
):
    first, second = lesson("outline")["concepts"]
    lesson("assess", id=first["id"], assessment=2)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute(
            """INSERT INTO tutor_sessions(course,concept_id,mode,current_step,status,lesson_json)
               VALUES('Orbit',?,'interactive',5,'completed','{}')""",
            (second["id"],),
        )
    old = BytesIO()
    with (
        ZipFile(BytesIO(snapshots.backup(tmp_path, "Orbit"))) as src,
        closing(sqlite3.connect(":memory:")) as stripped,
        ZipFile(old, "w") as archive,
    ):
        stripped.deserialize(src.read("study.sqlite"))
        stripped.executescript("""
            -- This revision trigger also depends on the later lesson_passed column.
            DROP TRIGGER rev_concepts_update;
            DROP VIEW scheduled_cards;
            DROP INDEX placement_by_course;
            ALTER TABLE concepts DROP COLUMN assessed;
            ALTER TABLE concepts DROP COLUMN lesson_passed;
            ALTER TABLE source_roots DROP COLUMN include_meta;
        """)
        raw = stripped.serialize()
        manifest = json.loads(src.read("manifest.json"))
        manifest["database_sha256"] = sha256(raw).hexdigest()
        archive.writestr("study.sqlite", raw)
        archive.writestr("manifest.json", json.dumps(manifest))
        for name in src.namelist():
            if name.startswith("assets/"):
                archive.writestr(name, src.read(name))
    restored = tmp_path / "legacy"
    snapshots.restore(restored, old.getvalue(), "Orbit")
    nodes = service.handle(restored, "outline", "Orbit")["concepts"]
    assert [n["id"] for n in nodes if n["lesson_passed"]] == [second["id"]]
    assert [n["id"] for n in nodes if n["assessed"]] == [first["id"]]
