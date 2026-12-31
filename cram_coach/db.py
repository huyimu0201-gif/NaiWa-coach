import sqlite3
import time
from . import operations
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from threading import Lock
import tomllib

from . import lexical, time_machine


def default_data_dir(home=None):
    """Continue an existing library in place. Never move or merge personal files."""
    home = Path.home() if home is None else Path(home)
    current = home / ".naiwa-coach"
    previous = home / ".cram-coach"
    if previous.is_dir() and not (current / "study.sqlite").is_file():
        return previous
    return current


DEFAULT = default_data_dir()
VERSION = 5
_journal_lock = Lock()
_migrated = {}


daily_backup = time_machine.daily_backup


def config(data):
    p = Path(data) / "config.toml"
    return tomllib.loads(p.read_text("utf-8-sig")) if p.exists() else {}


class _Connection(sqlite3.Connection):
    """Only record timings. SQL text and bound values stay on the connection."""

    def execute(self, sql, parameters=(), /):
        if not operations.current():
            return super().execute(sql, parameters)
        before = self.in_transaction
        start = time.monotonic()
        try:
            result = super().execute(sql, parameters)
        except sqlite3.OperationalError as exc:
            if getattr(exc, "sqlite_errorcode", 0) & 255 in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                operations.trace("sqlite_busy", wait_ms=(time.monotonic() - start) * 1000)
            raise
        if not before and self.in_transaction:
            self._started = start
            operations.trace("transaction", wait_ms=(time.monotonic() - start) * 1000)
        if self.in_transaction and not getattr(self, "_writing", False) and sql.lstrip().upper().startswith(
            ("UPDATE", "INSERT", "DELETE", "REPLACE")
        ):
            self._writing = True
            operations.trace("first_write", wait_ms=(time.monotonic() - start) * 1000)
        return result

    def _end(self, stage):
        now = time.monotonic()
        operations.trace(stage, transaction_ms=(now - getattr(self, "_started", now)) * 1000)
        self._writing = False

    def commit(self):
        active = self.in_transaction
        super().commit()
        if active:
            self._end("db_commit")

    def rollback(self):
        active = self.in_transaction
        super().rollback()
        if active:
            self._end("db_rollback")

    def __exit__(self, *args):
        active = self.in_transaction
        result = super().__exit__(*args)
        if active:
            self._end("db_rollback" if args[0] else "db_commit")
        return result


def connect(data=DEFAULT, *, check_same_thread=True, defer_verification=None):
    data = Path(data).expanduser().resolve()
    path = data / "study.sqlite"
    if data not in _migrated or not data.is_dir():
        data.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=30, check_same_thread=check_same_thread, factory=_Connection)
    db.row_factory = sqlite3.Row
    try:
        lexical.register(db)
        stat = path.stat()
        today = date.today()
        identity = (
            today,
            stat.st_dev,
            stat.st_ino,
            stat.st_birthtime_ns if hasattr(stat, "st_birthtime_ns") else None,
        )
        if _migrated.get(data) != identity:
            with _journal_lock:
                if _migrated.get(data) != identity:
                    db.execute("PRAGMA journal_mode=WAL").fetchone()
                    version = db.execute("PRAGMA user_version").fetchone()[0]
                    if version > VERSION:
                        raise ValueError("Newer database version")
                    if (
                        not db.execute("SELECT 1 FROM pragma_table_info('review_logs') WHERE name='event_order'").fetchone()
                        or version < VERSION
                        or not _has_lifecycle(db)
                        or not db.execute(
                            "SELECT 1 FROM pragma_table_info('course_revisions') WHERE name='source_token'"
                        ).fetchone()
                        or db.execute(
                            """SELECT count(*) FROM pragma_table_info('courses')
                               WHERE name IN ('remaining_hours','intake_prompt_day')"""
                        ).fetchone()[0] != 2
                        or not db.execute(
                            "SELECT 1 FROM pragma_table_info('attempts') WHERE name='assisted'"
                        ).fetchone()
                        or db.execute(
                            """SELECT count(*) FROM sqlite_master
                               WHERE (type='table' AND name IN ('course_trash','srs_parameters','page_fts','card_anchors','mobile_scopes',
                                   'package_sources','package_links','package_errata','scan_drafts','verification_trials','question_views','learning_state','error_causes','outline_positions','tutor_drafts',
                                   'study_feedback','legal_cache','course_revisions','learning_events','mastery_holds','lens_trash','concept_lineage','outline_undo','index_receipts','private_page_text','logic_canvas_cache','outline_sources','page_signals'))
                                  OR (type='view' AND name='visible_card_anchors')
                                  OR (type='index' AND name IN ('t0_events_by_question','placement_by_course','questions_by_source'))"""
                        ).fetchone()[0] != 32
                    ):
                        with db:
                            db.execute("BEGIN IMMEDIATE")
                            migrate(db)
                    if len(_migrated) >= 512:
                        _migrated.pop(next(iter(_migrated)))
                    _migrated[data] = identity
        if time_machine.due(data, today):
            daily_backup(db, data, today, defer=defer_verification)
        for pragma in (
            "synchronous=NORMAL",
            "temp_store=MEMORY",
            "cache_size=-64000",
            "mmap_size=268435456",
        ):
            db.execute("PRAGMA " + pragma).fetchone()
        return db
    except Exception:
        db.close()
        raise


class ConnectionPool:
    """Server-owned idle handles. A request exclusively leases one at a time."""

    def __init__(self, data, capacity=8):
        self.data = Path(data).expanduser().resolve()
        self.capacity = capacity
        self._lock = Lock()
        self._idle = []

    @contextmanager
    def lease(self, *, defer_verification=None, reuse_only=False):
        operations.trace("lease_requested")
        with self._lock:
            if reuse_only:
                # Borrow a slot without creating one. Ordinary leases can still
                # claim its place if demand rises before the read returns.
                db = self._idle[-1] if self._idle else None
                if db is not None:
                    self._idle.pop()
                    self._idle.insert(0, None)
            else:
                db = self._idle.pop() if self._idle else None
        if db is None:
            db = connect(self.data, check_same_thread=False, defer_verification=defer_verification)
        try:
            # A long-running server can reuse the same connection across midnight.
            today = date.today()
            if time_machine.due(self.data, today):
                daily_backup(db, self.data, today)
            operations.trace("lease_acquired")
            yield db
        finally:
            operations.trace("lease_returned")
            # Defensive rollback also ends any read snapshot before handoff.
            clean = False
            try:
                db.rollback()
                clean = True
            finally:
                try:
                    with self._lock:
                        # Even a failed rollback must release a borrowed slot.
                        if reuse_only and self._idle and self._idle[0] is None:
                            self._idle.pop(0)
                            reuse_only = False
                        if clean and not reuse_only and len(self._idle) < self.capacity:
                            self._idle.append(db)
                            db = None
                finally:
                    if db is not None:
                        db.close()

    def close(self):
        with self._lock:
            self.capacity = 0
            idle, self._idle = self._idle, []
        for db in idle:
            if db is not None:
                db.close()


def apply_schema(db, schema):
    # executescript commits any open transaction. Keep migration DDL atomic.
    for statement in schema.split(";"):
        if statement.strip():
            db.execute(statement)


def _has_lenses(db):
    # This table is the last statement of the atomic v5 extension.
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='custom_lenses'"
    ).fetchone()


def _has_lifecycle(db):
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='view' AND name='scheduled_cards'"
    ).fetchone()


def migrate(db):
    # Recheck after acquiring the writer lock in case of concurrent openers.
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version > VERSION:
        raise ValueError("Newer database version")
    if version < 2:
        migrate_v2(db)
    if version < 3:
        migrate_v3(db)
    if version < 4:
        migrate_v4(db)
    if version < 5:
        migrate_v5(db)
        db.execute("PRAGMA user_version=5")
    if not _has_lenses(db):
        apply_schema(db, LENS_SCHEMA)
    apply_schema(db, MASTERY_SCHEMA)
    if not _has_lifecycle(db):
        apply_schema(db, LIFECYCLE_SCHEMA)
    apply_schema(db, HOT_INDEXES)
    db.execute("""CREATE TRIGGER IF NOT EXISTS clear_tier AFTER DELETE ON files BEGIN
        DELETE FROM file_tiers WHERE file_id=old.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS clear_mastery AFTER DELETE ON questions BEGIN
        DELETE FROM t0_mastery WHERE qid=old.id;
        DELETE FROM t0_events WHERE qid=old.id;
    END""")
    if db.execute("SELECT 1 FROM files LIMIT 1").fetchone():
        from .material_tier import backfill

        backfill(db)
    from . import course_package, learning_path, material_health, mobile, srs, study_cards, verification

    from . import learning_evidence

    apply_schema(db, learning_evidence.SCHEMA)
    srs.migrate(db)
    study_cards.migrate(db)
    learning_path.migrate(db)
    verification.ensure_schema(db)
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_holds AFTER DELETE ON t0_events BEGIN
        DELETE FROM mastery_holds WHERE event_id=old.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_events AFTER DELETE ON concepts BEGIN
        DELETE FROM learning_events WHERE concept_id=old.id;
    END""")
    from . import lenses, outline

    lenses.ensure_schema(db)
    outline.ensure_schema(db)
    db.execute("""CREATE TABLE IF NOT EXISTS index_receipts(
        operation_id TEXT PRIMARY KEY, course TEXT NOT NULL, signature TEXT NOT NULL,
        result TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_receipts AFTER DELETE ON courses BEGIN
        DELETE FROM index_receipts WHERE course=old.name;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS rename_receipts AFTER UPDATE OF name ON courses BEGIN
        UPDATE index_receipts SET course=new.name WHERE course=old.name;
    END""")
    # Derived AI annotations never travel with an exported course. Keep live
    # learning state and source locators out of this cache.
    db.execute("""CREATE TABLE IF NOT EXISTS logic_canvas_cache(
        course TEXT NOT NULL, scope_id TEXT NOT NULL, source_revision TEXT NOT NULL,
        generated_at TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(course,scope_id,source_revision))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_canvas AFTER DELETE ON courses BEGIN
        DELETE FROM logic_canvas_cache WHERE course=old.name;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS rename_canvas AFTER UPDATE OF name ON courses BEGIN
        UPDATE logic_canvas_cache SET course=new.name WHERE course=old.name;
    END""")
    db.execute("""CREATE TABLE IF NOT EXISTS private_page_text(
        page_id INTEGER PRIMARY KEY, original TEXT NOT NULL)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_page_text AFTER DELETE ON pages BEGIN
        DELETE FROM private_page_text WHERE page_id=old.id;
    END""")
    course_package.ensure_schema(db)
    material_health.ensure_schema(db)
    mobile.ensure_scopes(db)
    lexical.migrate(db)
    from .public_text import protect_legacy

    protect_legacy(db)
    from . import classroom, course_cache, legal_freshness, study_settings

    study_settings.ensure_schema(db)
    legal_freshness.ensure_schema(db)
    apply_schema(db, classroom.SCHEMA)
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_drafts AFTER DELETE ON tutor_sessions BEGIN
        DELETE FROM tutor_drafts WHERE session_id=old.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_position AFTER DELETE ON concepts BEGIN
        DELETE FROM outline_positions WHERE concept_id=old.id;
    END""")
    course_cache.ensure_schema(db)
    db.execute("""CREATE TABLE IF NOT EXISTS course_trash(
         undo_id TEXT PRIMARY KEY, course TEXT NOT NULL, deleted_at TEXT NOT NULL,
         expires_at TEXT NOT NULL, payload BLOB NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS trash_expiry ON course_trash(expires_at)")


LIFECYCLE_SCHEMA = """
ALTER TABLE courses ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived'));
ALTER TABLE courses ADD COLUMN term TEXT NOT NULL DEFAULT '';
ALTER TABLE concepts ADD COLUMN evergreen INTEGER NOT NULL DEFAULT 0 CHECK(evergreen IN (0,1));
ALTER TABLE srs_cards ADD COLUMN evergreen INTEGER NOT NULL DEFAULT 0 CHECK(evergreen IN (0,1));
ALTER TABLE concept_notes ADD COLUMN digest TEXT NOT NULL DEFAULT '';
ALTER TABLE concept_notes ADD COLUMN lens_summaries TEXT NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS mobile_events(event_id TEXT PRIMARY KEY,course TEXT NOT NULL,payload TEXT NOT NULL);
CREATE INDEX mobile_events_course ON mobile_events(course);
CREATE VIEW scheduled_cards AS SELECT c.* FROM available_cards c
 JOIN courses h ON h.name=c.course AND h.status='active';
"""


MASTERY_SCHEMA = """
CREATE TABLE IF NOT EXISTS file_tiers(
 file_id INTEGER PRIMARY KEY, course TEXT NOT NULL,
 tier TEXT NOT NULL CHECK(tier IN ('T0','T1','T2')), source TEXT NOT NULL,
 confidence REAL, reason TEXT, manual_override INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS by_tier ON file_tiers(course,tier);
CREATE TABLE IF NOT EXISTS t0_mastery(
 qid INTEGER PRIMARY KEY, course TEXT NOT NULL, closed_book_passes INTEGER DEFAULT 0,
 spaced_passes INTEGER DEFAULT 0, red_card INTEGER DEFAULT 0,
 consecutive_clean INTEGER DEFAULT 0,last_pass_at TEXT, mastered INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS by_mastery ON t0_mastery(course,mastered,red_card);
CREATE TABLE IF NOT EXISTS t0_events(
 id INTEGER PRIMARY KEY, course TEXT NOT NULL,qid INTEGER NOT NULL,
 kind TEXT NOT NULL,source_id INTEGER,outcome TEXT NOT NULL,at TEXT NOT NULL,
 UNIQUE(kind,source_id));
CREATE INDEX IF NOT EXISTS variant_by_parent ON questions(course,parent,id);
CREATE INDEX IF NOT EXISTS t0_events_by_question ON t0_events(qid,id);
"""


# Created atomically on both new and existing v5 databases. The final index
# doubles as the extension marker to keep ordinary openers off the writer lock.
HOT_INDEXES = """
CREATE INDEX IF NOT EXISTS review_attempt ON review_logs(attempt_id)
  WHERE attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mock_review ON mock_items(review_log_id)
  WHERE review_log_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS last_tutor ON tutor_sessions(course,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS open_weaknesses ON memories(course,concept_id,count)
  WHERE layer='L2' AND mastered=0 AND count>0;
CREATE INDEX IF NOT EXISTS active_exams_v5 ON mock_exams(course,mode,id DESC)
  WHERE status='active';
CREATE INDEX IF NOT EXISTS active_courses ON courses(status,name);
CREATE INDEX IF NOT EXISTS files_by_course ON files(course,id);
CREATE INDEX IF NOT EXISTS pages_by_file ON pages(course,file_id,id);
CREATE INDEX IF NOT EXISTS course_events ON t0_events(course,qid,id);
CREATE INDEX IF NOT EXISTS srs_question_history ON srs_cards(course,question_id);
CREATE INDEX IF NOT EXISTS questions_by_source ON questions(course,page_id,label,parent);
"""


LENS_SCHEMA = """
ALTER TABLE little_turns ADD COLUMN lens_json TEXT NOT NULL DEFAULT '{}';
CREATE TABLE lens_topics(course TEXT NOT NULL, topic TEXT NOT NULL,
    seen_at REAL NOT NULL, PRIMARY KEY(course,topic));
CREATE TABLE lens_probes(id INTEGER PRIMARY KEY, course TEXT NOT NULL,
    concept_id INTEGER, question_id INTEGER, topic TEXT NOT NULL, history_json TEXT NOT NULL);
CREATE TABLE custom_lenses(id TEXT PRIMARY KEY, title TEXT NOT NULL,
    summary TEXT NOT NULL, category TEXT NOT NULL, template TEXT NOT NULL,
    contexts_json TEXT NOT NULL);
"""


V5_SCHEMA = """
CREATE TABLE media_uploads(media_id INTEGER PRIMARY KEY);
INSERT INTO media_uploads SELECT id FROM media m
 WHERE NOT EXISTS (SELECT 1 FROM page_media x WHERE m.id=x.media_id);
CREATE TABLE study_resume(course TEXT PRIMARY KEY, kind TEXT NOT NULL,
    target_id INTEGER NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
"""


def migrate_v5(db):
    from . import ai_index, mock_exam, papers, problem_first

    for schema in (
        V5_SCHEMA,
        papers.V5_SCHEMA,
        ai_index.V5_SCHEMA,
        mock_exam.V5_SCHEMA,
        problem_first.V5_SCHEMA,
    ):
        apply_schema(db, schema)

    # Capture navigation in the same transaction as the state it points to.
    for name, event, table, course, kind, target in (
        (
            "practice",
            "UPDATE OF current,step",
            "courses",
            "new.name",
            "practice",
            "new.current",
        ),
        (
            "tutor",
            "INSERT",
            "tutor_turns",
            "(SELECT course FROM tutor_sessions WHERE id=new.session_id)",
            "tutor",
            "new.session_id",
        ),
        (
            "review",
            "INSERT",
            "review_logs",
            "(SELECT course FROM srs_cards WHERE id=new.card_id)",
            "review",
            "new.card_id",
        ),
    ):
        db.execute(f"""CREATE TRIGGER resume_{name} AFTER {event} ON {table}
            WHEN {target} IS NOT NULL BEGIN
              INSERT INTO study_resume(course,kind,target_id) VALUES({course},'{kind}',{target})
              ON CONFLICT(course) DO UPDATE SET kind=excluded.kind,target_id=excluded.target_id,
                updated_at=CURRENT_TIMESTAMP;
            END""")


def migrate_v3(db):
    from . import mock_exam, srs, tutor

    db.execute(
        "ALTER TABLE concepts ADD COLUMN mastery_level INTEGER CHECK(mastery_level BETWEEN 0 AND 5)"
    )
    for module in (tutor, srs, mock_exam):
        apply_schema(db, module.SCHEMA)
    db.execute("PRAGMA user_version=3")


V4_SCHEMA = """
ALTER TABLE courses ADD COLUMN coach_mode TEXT NOT NULL DEFAULT 'free'
  CHECK(coach_mode IN ('strict','free'));
ALTER TABLE concepts ADD COLUMN section TEXT NOT NULL DEFAULT '';
ALTER TABLE concepts ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
CREATE TABLE source_roots(id INTEGER PRIMARY KEY, course TEXT NOT NULL,
  root TEXT NOT NULL, safe INTEGER NOT NULL, UNIQUE(course,root));
CREATE TABLE bindings(root_id INTEGER NOT NULL, path TEXT NOT NULL, file_id INTEGER NOT NULL,
  stamp TEXT NOT NULL DEFAULT '', PRIMARY KEY(root_id,path));
CREATE INDEX bound_files ON bindings(file_id);
CREATE INDEX file_hash ON files(hash);
CREATE INDEX file_pages ON pages(file_id,num);
CREATE TABLE retired_files(id INTEGER PRIMARY KEY);
CREATE VIEW active_pages AS SELECT p.* FROM pages p
  WHERE NOT EXISTS (SELECT 1 FROM retired_files r WHERE r.id=p.file_id);
CREATE VIEW active_questions AS SELECT q.* FROM questions q
  JOIN active_pages p ON p.id=q.page_id AND p.course=q.course;
CREATE TABLE page_maps(page_id INTEGER PRIMARY KEY, summary TEXT NOT NULL, applied INTEGER DEFAULT 0);
CREATE INDEX issue_by_file ON issues(course,path,reason);
CREATE INDEX mapped_by_position ON concept_pages(concept_id,position);
DROP INDEX srs_key;
CREATE UNIQUE INDEX srs_key ON srs_cards(course,ifnull(concept_id,0),ifnull(question_id,0),card_type,
    CASE WHEN card_type='check' THEN front ELSE '' END) WHERE card_type!='vision';
"""


def migrate_v4(db):
    from . import little, media, memory, mock_exam, tutor, vision

    for schema in (
        V4_SCHEMA,
        tutor.V4_SCHEMA,
        little.SCHEMA,
        media.SCHEMA,
        vision.SCHEMA,
        memory.SCHEMA,
        mock_exam.V4_SCHEMA,
    ):
        apply_schema(db, schema)
    # A restricted v3 source must never silently expand to a whole directory.
    db.execute("""INSERT INTO source_roots(course,root,safe)
        SELECT course,root,max(t.file_id IS NOT NULL)
        FROM files f LEFT JOIN text_only t ON t.file_id=f.id
        WHERE root IS NOT NULL AND root!='' GROUP BY course,root""")
    db.execute("""INSERT INTO bindings(root_id,path,file_id)
        SELECT r.id,f.path,max(f.id) FROM files f JOIN source_roots r
        ON r.course=f.course AND r.root=f.root WHERE f.path IS NOT NULL
        GROUP BY r.id,f.path""")
    db.execute("""INSERT INTO retired_files SELECT f.id FROM files f
        JOIN source_roots r ON f.course=r.course AND f.root=r.root
        JOIN bindings b ON b.root_id=r.id AND b.path=f.path
        WHERE f.id!=b.file_id""")
    db.execute("UPDATE concepts SET section=chapter,locked=1")
    memory.migrate(db)


def migrate_v2(db):
    apply_schema(
        db,
        """
    CREATE TABLE IF NOT EXISTS courses(name TEXT PRIMARY KEY, template TEXT DEFAULT 'domain_anchor', exam TEXT, mode TEXT DEFAULT 'closed', weights TEXT DEFAULT '', current INTEGER, step INTEGER DEFAULT 1, intuition TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY,course TEXT,root TEXT,path TEXT,hash TEXT,UNIQUE(course,hash));
    CREATE TABLE IF NOT EXISTS text_only(file_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pages(id INTEGER PRIMARY KEY,course TEXT,file_id INTEGER,filename TEXT,num INTEGER,title TEXT,body TEXT,ocr INTEGER,anchor TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS idx USING fts5(title,anchor,body,tokenize='trigram');
    CREATE TABLE IF NOT EXISTS issues(course TEXT,path TEXT,reason TEXT);
    CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY,course TEXT,page_id INTEGER,stem TEXT,options TEXT DEFAULT '',answer TEXT DEFAULT '',analysis TEXT DEFAULT '',label TEXT DEFAULT '',parent INTEGER,frequency INTEGER DEFAULT 1);
    CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY,course TEXT,qid INTEGER,response TEXT,score INTEGER,mistake_tag TEXT,feedback TEXT);
    CREATE TABLE IF NOT EXISTS taught(course TEXT,anchor TEXT,PRIMARY KEY(course,anchor));
    CREATE INDEX IF NOT EXISTS docs ON pages(course);
    CREATE INDEX IF NOT EXISTS quiz ON questions(course);
    """,
    )
    additions = {
        "courses": [
            "daily_hours REAL DEFAULT 2",
            "practice_concept INTEGER",
            "practice_queue TEXT DEFAULT '[]'",
        ],
        "attempts": ["uncertain INTEGER DEFAULT 0"],
        "questions": ["concept_id INTEGER"],
    }
    for table, columns in additions.items():
        present = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
        for column in columns:
            if column.split()[0] not in present:
                db.execute(f"ALTER TABLE {table} ADD COLUMN {column}")
    db.execute("""CREATE TABLE concepts(
      id INTEGER PRIMARY KEY, course TEXT NOT NULL, chapter TEXT NOT NULL, title TEXT NOT NULL,
      stars INTEGER CHECK(stars BETWEEN 1 AND 3), prereqs TEXT DEFAULT '[]',
      assessment INTEGER DEFAULT 0, mastery INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1, origin TEXT DEFAULT 'source')""")
    db.execute("CREATE INDEX topics ON concepts(course,active)")
    db.execute("""CREATE TABLE concept_pages(
      concept_id INTEGER, page_id INTEGER, position INTEGER, PRIMARY KEY(concept_id,page_id))""")
    db.execute("CREATE INDEX by_page ON concept_pages(page_id)")
    db.execute("CREATE INDEX by_question_page ON questions(page_id)")
    db.execute("CREATE INDEX by_attempt ON attempts(course,qid,id)")
    db.execute("""CREATE TABLE concept_notes(
      concept_id INTEGER PRIMARY KEY, card TEXT, note TEXT DEFAULT '')""")
    db.execute("""CREATE TABLE concept_messages(
      id INTEGER PRIMARY KEY, concept_id INTEGER, role TEXT, content TEXT)""")
    db.execute("CREATE INDEX conversations ON concept_messages(concept_id,id)")
    db.execute("PRAGMA user_version=2")
