"""Bounded, process-local projections of versioned course data.

SQLite owns invalidation. All writers (including imports, sync and restore)
advance the revision in the same transaction as the change. The random token
distinguishes identical names/revisions across libraries, recreation and a
rolled-back write followed by another write with the same revision number.
"""

from collections import OrderedDict
from contextlib import nullcontext
import json
from threading import Lock
from weakref import WeakValueDictionary


_MAX_BYTES = 24 * 1024 * 1024
_MAX_ENTRIES = 384
_snapshots = OrderedDict()
_bytes = 0
_lock = Lock()
_readers = WeakValueDictionary()


# Keep nested projections' inputs in their callers' keys. The whole-course
# token is for optimistic writes (e.g. outline undo), never a snapshot key.
_BANK = "source_token,exposure_token"
_PROGRESS = _BANK + ",mastery_token"
_STATS = _PROGRESS + ",review_token,schedule_token,exam_token"
_WEAKNESSES = "source_token,mastery_token,review_token,schedule_token,evidence_token"
_COLUMNS = {
    "needs_index": "source_token",
    "bank.teaching": _BANK,
    "bank.excluded": _BANK,
    "logic_canvas": _BANK,
    "tree": "source_token,order_token",
    "navigation": "source_token,order_token,study_token",
    "progression": "source_token,order_token",
    "coverage": "source_token",
    "outline": _BANK + ",order_token,study_token",
    "mastery.progress": _PROGRESS,
    "srs.radar": "source_token,review_token",
    "weak_chains": _WEAKNESSES,
    "graph.structure": _WEAKNESSES,
    "overview": _STATS,
    "dashboard": _STATS + ",evidence_token,dashboard_token",
}
_TOKENS = tuple(dict.fromkeys(
    column for fields in _COLUMNS.values() for column in fields.split(",")
)) + ("lesson_token",)


def _changed(columns):
    return " OR ".join(f"old.{col} IS NOT new.{col}" for col in columns.split())


def _assignments(table, event):
    changes = ["course_rev=course_rev+1", "token=randomblob(16)"]

    affected = "old" if event == "delete" else "new"

    def rotate(column, fields="", *, when=""):
        if event == "update" and fields:
            changed = _changed(fields)
            when = f"({when}) AND ({changed})" if when else changed
        if when:
            changes.append(f"{column}=CASE WHEN {when} THEN randomblob(16) ELSE {column} END")
        else:
            changes.append(f"{column}=randomblob(16)")

    if table == "courses":
        rotate("source_token", "name template status mode focus old_syllabus")
        rotate("order_token", "exam study_mode")
        rotate("exposure_token", "current")
        rotate("study_token", "daily_hours")
        rotate("exam_token", "term exam")
        rotate("dashboard_token", "step study_mode")
    elif table == "concepts":
        rotate("source_token", "id course chapter title section stars prereqs active origin locked")
        rotate("order_token", "mastery assessment")
        rotate("study_token")
        rotate("evidence_token", "mastery mastery_level evergreen")
        rotate("schedule_token", "lesson_passed")
    elif table == "questions":
        # Hints and generated variants are learner activity. Only the
        # original question bank participates in indexing and coverage.
        original = ("old.parent IS NULL OR new.parent IS NULL" if event == "update"
                    else f"{affected}.parent IS NULL")
        rotate("source_token", "id course page_id stem options answer analysis label parent frequency concept_id",
               when=original)
        variant = f"{affected}.parent IS NOT NULL"
        rotate("exposure_token", "id course page_id stem parent concept_id", when=variant)
        rotate("mastery_token", "options answer variant_change", when=variant)
        rotate("review_token", "id course page_id concept_id", when=variant)
    elif table in {"files", "pages", "file_tiers", "source_roots",
                   "retired_files", "paper_sealed", "paper_items", "concept_pages",
                   "outline_sources", "mobile_scopes"}:
        rotate("source_token")
    elif table == "outline_positions":
        rotate("order_token")
    elif table in {"learning_state", "learning_events"}:
        rotate("study_token")
        rotate("evidence_token")
    elif table == "concept_notes":
        # Outline only exposes whether a card exists, never its text.
        changed = ("(old.card IS NULL) != (new.card IS NULL) OR old.concept_id IS NOT new.concept_id"
                   if event == "update" else f"{affected}.card IS NOT NULL")
        rotate("study_token", when=changed)
    elif table in {"question_views", "verification_trials"}:
        rotate("exposure_token")
    elif table == "mock_items":
        rotate("exposure_token", "exam_id question_id")
        rotate("schedule_token", "dispute_priority_log_id")
    elif table in {"paper_reveals", "card_anchors"}:
        rotate("exposure_token", "card_id page_id" if table == "card_anchors" else "")
        rotate("schedule_token")
    elif table in {"media", "question_images", "paper_originals"}:
        # Occlusion cards can enter or leave visible_card_anchors independently.
        rotate("schedule_token")
    elif table == "mock_exams":
        rotate("exposure_token", "course id")
        rotate("exam_token", "course id status mode started_at duration_min")
    elif table == "srs_cards":
        rotate("exposure_token", "course question_id",
               when="" if event == "update" else f"{affected}.question_id IS NOT NULL")
        rotate("review_token")
    elif table == "attempts":
        rotate("exposure_token", "course id qid response")
        rotate("review_token", "course id qid score uncertain mistake_tag")
    elif table == "t0_events":
        rotate("exposure_token", "course qid")
        rotate("dashboard_token")
    elif table == "t0_mastery":
        rotate("mastery_token")
    elif table == "review_logs":
        rotate("review_token")
    elif table == "tutor_sessions":
        rotate("schedule_token", "course id current_step")
        rotate("evidence_token", "course id concept_id mode current_step status lesson_json")
        rotate("dashboard_token")
    elif table in {"memories", "memory_history"}:
        rotate("evidence_token")
    elif table in {"srs_parameters", "study_resume"}:
        rotate("dashboard_token")
    elif table in {"study_feedback", "legal_cache"}:
        # Read live by the classroom. Neither is independent mastery evidence
        # or a change to the indexed sources.
        rotate("lesson_token")
    else:
        raise KeyError(table)
    return ", ".join(changes)


def missing_tokens(db):
    existing = {r[1] for r in db.execute("PRAGMA table_info(course_revisions)")}
    return [column for column in _TOKENS if column not in existing]


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS course_revisions(
        course TEXT PRIMARY KEY, course_rev INTEGER NOT NULL DEFAULT 0,
        token BLOB NOT NULL DEFAULT (randomblob(16)))""")
    for column in missing_tokens(db):
        db.execute(f"ALTER TABLE course_revisions ADD COLUMN {column} BLOB")
    columns = ",".join(_TOKENS)
    values = ",".join("randomblob(16)" for _ in _TOKENS)
    db.execute(f"INSERT OR IGNORE INTO course_revisions(course,{columns}) SELECT name,{values} FROM courses")
    for column in _TOKENS:
        db.execute(f"UPDATE course_revisions SET {column}=randomblob(16) WHERE {column} IS NULL")
    for name in ("course_insert", "course_edit", "tutor_drafts_insert", "tutor_drafts_update", "tutor_drafts_delete"):
        db.execute(f"DROP TRIGGER IF EXISTS rev_{name}")
    db.execute(f"""CREATE TRIGGER rev_course_insert AFTER INSERT ON courses
        BEGIN INSERT INTO course_revisions(course,{columns}) VALUES(new.name,{values}); END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS rev_course_delete AFTER DELETE ON courses
        BEGIN DELETE FROM course_revisions WHERE course=old.name; END""")
    db.execute(f"""CREATE TRIGGER rev_course_edit AFTER UPDATE ON courses
        BEGIN UPDATE course_revisions SET course=new.name, {_assignments("courses", "update")}
        WHERE course=old.name; END""")
    # Names are fixed schema constants, never request parameters. Include the
    # child tables which can change visibility without editing their parents.
    owners = dict.fromkeys(
        (
            "files pages questions concepts file_tiers source_roots attempts "
            "t0_mastery t0_events memories memory_history tutor_sessions srs_cards srs_parameters media "
            "study_resume mock_exams learning_state learning_events question_views verification_trials "
            "study_feedback legal_cache outline_positions"
        ).split(),
        "{row}.course",
    )
    owners["mobile_scopes"] = "{row}.name"
    for parent, column, tables in (
        ("files", "id", "retired_files"),
        ("pages", "page_id", "paper_sealed outline_sources"),
        ("media", "media_id", "question_images paper_originals"),
        ("questions", "question_id", "paper_items paper_reveals"),
        ("concepts", "concept_id", "concept_pages concept_notes"),
        ("srs_cards", "card_id", "review_logs card_anchors"),
        ("mock_exams", "exam_id", "mock_items"),
    ):
        for table in tables.split():
            owners[table] = f"(SELECT course FROM {parent} WHERE id={{row}}.{column})"
    for table, owner in owners.items():
        for event in ("insert", "update", "delete"):
            target = owner.format(row="old" if event == "delete" else "new")
            if event == "update":
                target = f"{target} OR course={owner.format(row='old')}"
            db.execute(f"DROP TRIGGER IF EXISTS rev_{table}_{event}")
            db.execute(f"""CREATE TRIGGER rev_{table}_{event}
                AFTER {event} ON {table} BEGIN
                    UPDATE course_revisions SET {_assignments(table, event)} WHERE course={target};
                END""")


def _key(db, course, name, flags):
    columns = _COLUMNS[name]
    row = db.execute(f"SELECT {columns} FROM course_revisions WHERE course=?", (course,)).fetchone()
    if row:
        return course, tuple(row), name, flags


def _put(key, value):
    global _bytes
    # Never hold a DB handle, a mutable response object or an unbounded course
    # in the cache. Encoding also gives an exact memory budget for the payload.
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > _MAX_BYTES // 4:
        return
    with _lock:
        previous = _snapshots.pop(key, None)
        if previous:
            _bytes -= len(previous[0])
        # Keep at most two response digests with this exact immutable snapshot.
        tags = {}
        _snapshots[key] = encoded, tags
        _bytes += len(encoded)
        while _bytes > _MAX_BYTES or len(_snapshots) > _MAX_ENTRIES:
            _bytes -= len(_snapshots.popitem(last=False)[1][0])
        return tags


def snapshot(db, course, name, flags, compute, *, validate=None):
    """Call after access checks. Do not serialize unrelated readers on a miss."""
    key = _key(db, course, name, flags)
    if key is None:
        return compute()
    # Today loads several endpoints concurrently. Share work only on these
    # read-only projections, never waiting for another reader under _lock.
    reader = nullcontext()
    if name in ("bank.teaching", "navigation", "graph.structure"):
        with _lock:
            reader = _readers.setdefault(key, Lock())
    with reader:
        with _lock:
            entry = _snapshots.get(key)
            if entry is not None:
                _snapshots.move_to_end(key)
        if entry is not None:
            encoded, tags = entry
            if validate and validate(tags):
                return None
            return json.loads(encoded)
        value = compute()
        if key == _key(db, course, name, flags):
            tags = _put(key, value)
            if validate and tags is not None:
                validate(tags)
        return value


def excluded_questions(db, course, pool=None):
    """Reuse the visibility decision, not stems, reference answers or page text."""

    def compute():
        from .verification import teaching_pool

        bank = pool if pool is not None else teaching_pool(db, course)
        return sorted(bank.held | bank.rejected)

    return snapshot(db, course, "bank.excluded", (), compute)
