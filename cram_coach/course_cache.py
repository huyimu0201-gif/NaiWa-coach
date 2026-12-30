"""Bounded, process-local projections of versioned course data.

SQLite owns invalidation. All writers (including imports, sync and restore)
advance the revision in the same transaction as the change. The random token
distinguishes identical names/revisions across libraries, recreation and a
rolled-back write followed by another write with the same revision number.
"""

from collections import OrderedDict
import json
from threading import Lock


_MAX_BYTES = 24 * 1024 * 1024
_MAX_ENTRIES = 384
_snapshots = OrderedDict()
_bytes = 0
_lock = Lock()


def ensure_schema(db):
    # Deliberately outside snapshots.SCOPE. Import and undo rebuild this
    # derived state so they cannot revive cached data from a different host.
    db.execute("""CREATE TABLE IF NOT EXISTS course_revisions(
        course TEXT PRIMARY KEY, course_rev INTEGER NOT NULL DEFAULT 0,
        token BLOB NOT NULL DEFAULT (randomblob(16)))""")
    db.execute(
        "INSERT OR IGNORE INTO course_revisions(course) SELECT name FROM courses"
    )
    db.execute("""CREATE TRIGGER IF NOT EXISTS rev_course_insert AFTER INSERT ON courses
        BEGIN INSERT INTO course_revisions(course) VALUES(new.name); END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS rev_course_delete AFTER DELETE ON courses
        BEGIN DELETE FROM course_revisions WHERE course=old.name; END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS rev_course_edit AFTER UPDATE ON courses
        BEGIN UPDATE course_revisions SET course=new.name, course_rev=course_rev+1,
              token=randomblob(16) WHERE course=old.name; END""")
    # Names are fixed schema constants, never request parameters. Include the
    # child tables which can change visibility without editing their parents.
    owners = dict.fromkeys(
        (
            "files pages questions concepts file_tiers source_roots attempts "
            "t0_mastery t0_events memories tutor_sessions srs_cards srs_parameters "
            "study_resume mock_exams learning_state learning_events question_views verification_trials "
            "study_feedback legal_cache outline_positions tutor_drafts"
        ).split(),
        "{row}.course",
    )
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
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS rev_{table}_{event}
                AFTER {event} ON {table} BEGIN
                    UPDATE course_revisions SET course_rev=course_rev+1,
                      token=randomblob(16) WHERE course={target};
                END""")


def _key(db, course, name, flags):
    row = db.execute(
        "SELECT course_rev,token FROM course_revisions WHERE course=?", (course,)
    ).fetchone()
    if row:
        return course, row[0], row[1], name, flags


def _put(key, value):
    global _bytes
    # Never hold a DB handle, a mutable response object or an unbounded course
    # in the cache. Encoding also gives an exact memory budget for the payload.
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > _MAX_BYTES // 4:
        return
    with _lock:
        _bytes -= len(_snapshots.pop(key, b""))
        _snapshots[key] = encoded
        _bytes += len(encoded)
        while _bytes > _MAX_BYTES or len(_snapshots) > _MAX_ENTRIES:
            _bytes -= len(_snapshots.popitem(last=False)[1])


def snapshot(db, course, name, flags, compute):
    """Call after access checks. Do not serialize unrelated readers on a miss."""
    key = _key(db, course, name, flags)
    if key is None:
        return compute()
    with _lock:
        encoded = _snapshots.get(key)
        if encoded is not None:
            _snapshots.move_to_end(key)
    if encoded is not None:
        return json.loads(encoded)
    value = compute()
    if key == _key(db, course, name, flags):
        _put(key, value)
    return value


def excluded_questions(db, course, pool=None):
    """Reuse the visibility decision, not stems, reference answers or page text."""

    def compute():
        from .verification import Pool

        bank = pool if pool is not None else Pool(db, course)
        return sorted(bank.held | bank.rejected)

    return snapshot(db, course, "bank.excluded", (), compute)
