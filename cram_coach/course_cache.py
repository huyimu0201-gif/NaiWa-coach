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


# Each tuple describes the inputs to a projection. Writers rotate only the
# affected tokens, in the same transaction as the underlying change.
_COLUMNS = {
    "needs_index": "source_token",
    "bank.teaching": "source_token,exposure_token",
    "bank.excluded": "source_token,exposure_token",
    "logic_canvas": "source_token,exposure_token",
    "tree": "source_token,order_token",
    "navigation": "source_token,order_token,study_token",
    "progression": "source_token,order_token",
    "coverage": "source_token",
    "outline": "source_token,order_token,exposure_token,study_token",
    "dashboard": "source_token,order_token,exposure_token,study_token,dashboard_token",
}
_TOKENS = ("source_token", "order_token", "exposure_token", "study_token", "dashboard_token")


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
        rotate("dashboard_token", "term step")
    elif table == "concepts":
        rotate("source_token", "id course chapter title section stars prereqs active origin locked")
        rotate("order_token", "mastery assessment")
        rotate("study_token")
    elif table == "questions":
        # Hints and generated variants are learner activity. Only the
        # original question bank participates in indexing and coverage.
        original = ("old.parent IS NULL OR new.parent IS NULL" if event == "update"
                    else f"{affected}.parent IS NULL")
        rotate("source_token", "id course page_id stem options answer analysis label parent frequency concept_id",
               when=original)
        rotate("exposure_token", "id course page_id stem parent", when=f"{affected}.parent IS NOT NULL")
        rotate("dashboard_token", "variant_change")
    elif table in {"files", "pages", "file_tiers", "source_roots",
                   "retired_files", "paper_sealed", "paper_items", "concept_pages",
                   "outline_sources", "mobile_scopes"}:
        rotate("source_token")
    elif table == "outline_positions":
        rotate("order_token")
    elif table in {"learning_state", "learning_events"}:
        rotate("study_token")
    elif table == "concept_notes":
        # Outline only exposes whether a card exists, never its text.
        changed = ("(old.card IS NULL) != (new.card IS NULL) OR old.concept_id IS NOT new.concept_id"
                   if event == "update" else f"{affected}.card IS NOT NULL")
        rotate("study_token", when=changed)
    elif table in {"question_views", "verification_trials", "paper_reveals", "mock_items", "card_anchors"}:
        rotate("exposure_token")
    elif table in {"attempts", "t0_events", "srs_cards", "mock_exams"}:
        fields = {"srs_cards": "course question_id", "mock_exams": "course id"}
        if table != "srs_cards" or event == "update":
            rotate("exposure_token", fields.get(table, ""))
        else:
            rotate("exposure_token", when=f"{affected}.question_id IS NOT NULL")
        rotate("dashboard_token")
    elif table in {"review_logs", "t0_mastery", "srs_parameters", "study_resume", "tutor_sessions", "memories"}:
        rotate("dashboard_token")
    return ", ".join(changes)


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS course_revisions(
        course TEXT PRIMARY KEY, course_rev INTEGER NOT NULL DEFAULT 0,
        token BLOB NOT NULL DEFAULT (randomblob(16)))""")
    existing = {r[1] for r in db.execute("PRAGMA table_info(course_revisions)")}
    for column in _TOKENS:
        if column not in existing:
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
            "t0_mastery t0_events memories tutor_sessions srs_cards srs_parameters "
            "study_resume mock_exams learning_state learning_events question_views verification_trials "
            "study_feedback legal_cache outline_positions"
        ).split(),
        "{row}.course",
    )
    owners["mobile_scopes"] = "{row}.name"
    for parent, column, tables in (
        ("files", "id", "retired_files"),
        ("pages", "page_id", "paper_sealed outline_sources"),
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
    columns = _COLUMNS.get(name, "token")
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
