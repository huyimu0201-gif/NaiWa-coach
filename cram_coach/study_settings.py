"""Course preferences and explicit self-assessment, separate from verified recall."""

from datetime import date, datetime
import math

from . import learning_evidence, mastery, priority

INTAKE_FIELDS = ("exam", "remaining_hours", "baseline", "goal", "focus")
EDIT_FIELDS = frozenset(("study_mode", "old_syllabus", "intake", *INTAKE_FIELDS[1:]))


def ensure_schema(db):
    columns = {row[1] for row in db.execute("PRAGMA table_info(courses)")}
    for name in INTAKE_FIELDS[1:]:
        if name not in columns:
            kind = "REAL" if name == "remaining_hours" else "TEXT NOT NULL DEFAULT ''"
            db.execute(f"ALTER TABLE courses ADD COLUMN {name} {kind}")
    if "study_mode" not in columns:
        db.execute("""ALTER TABLE courses ADD COLUMN study_mode TEXT NOT NULL
                      DEFAULT 'cram' CHECK(study_mode IN ('cram','deep'))""")
    if "old_syllabus" not in columns:
        db.execute("""ALTER TABLE courses ADD COLUMN old_syllabus INTEGER NOT NULL
                      DEFAULT 0 CHECK(old_syllabus IN (0,1))""")
    if "intake_prompt_day" not in columns:
        db.execute("ALTER TABLE courses ADD COLUMN intake_prompt_day TEXT")
    db.execute("""CREATE TABLE IF NOT EXISTS study_feedback(
        id INTEGER PRIMARY KEY, course TEXT NOT NULL, concept_id INTEGER NOT NULL,
        mastery_level INTEGER NOT NULL CHECK(mastery_level BETWEEN 0 AND 5),
        mistake_tag TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
    db.execute("""CREATE INDEX IF NOT EXISTS study_feedback_topic
                  ON study_feedback(course,concept_id,id DESC)""")


def intake(row):
    return {name: row[name] for name in INTAKE_FIELDS}


def claim_intake(db, course, timezone=None):
    """Reserve one optional question across concurrent classrooms before streaming."""
    day = datetime.now(mastery.user_zone(timezone)).date().isoformat()
    with db:
        claimed = db.execute(
            """UPDATE courses SET intake_prompt_day=? WHERE name=?
               AND (intake_prompt_day IS NULL OR intake_prompt_day<?)
               AND (baseline='' OR remaining_hours IS NULL)""",
            (day, course, day),
        ).rowcount
    return day if claimed else None


def release_intake(db, course, day):
    with db:
        db.execute(
            "UPDATE courses SET intake_prompt_day=NULL WHERE name=? AND intake_prompt_day=?",
            (course, day),
        )


def get(db, course):
    row = db.execute(
        """SELECT study_mode,old_syllabus,exam,remaining_hours,baseline,goal,focus
           FROM courses WHERE name=?""",
        (course,),
    ).fetchone()
    if not row:
        raise LookupError("Unknown course")
    return dict(study_mode=row[0], old_syllabus=bool(row[1]), intake=intake(row))


def pacing(db, course, timezone=None):
    """Read again on every turn. Hours are the student's estimate, not elapsed wall time."""
    row = db.execute(
        """SELECT exam,remaining_hours,baseline,goal,focus,daily_hours,mode,template
           FROM courses WHERE name=?""",
        (course,),
    ).fetchone()
    return dict(
        intake(row),
        daily_hours=row["daily_hours"],
        exam_mode=row["mode"],
        discipline=row["template"],
        days_remaining=priority.exam_days(row["exam"], timezone),
    )


def _intake_changes(args, current):
    incoming = args.get("intake", {})
    if not isinstance(incoming, dict) or incoming.keys() - set(INTAKE_FIELDS):
        raise ValueError("Invalid study intake")
    values = current | {k: args[k] for k in INTAKE_FIELDS if k in args} | incoming
    hours = values["remaining_hours"]
    if hours is not None and (
        type(hours) not in (int, float)
        or not 0 <= hours <= 1_000_000
        or not math.isfinite(hours)
    ):
        raise ValueError("Invalid remaining study hours")
    for key in ("baseline", "goal", "focus"):
        text = values[key]
        if not isinstance(text, str) or len(text) > 12000 or "\0" in text:
            raise ValueError("Invalid study intake")
        values[key] = text.strip()
    exam = values["exam"]
    if exam is not None and not isinstance(exam, str):
        raise ValueError("Invalid exam date")
    values["exam"] = date.fromisoformat(exam).isoformat() if exam else None
    return values


def update(db, course, args):
    current = get(db, course)
    mode = args.get("study_mode", current["study_mode"])
    old = args.get("old_syllabus", current["old_syllabus"])
    if mode not in ("cram", "deep") or type(old) is not bool:
        raise ValueError("Invalid study settings")
    profile = _intake_changes(args, current["intake"])
    result = dict(study_mode=mode, old_syllabus=old, intake=profile)
    if result != current:
        db.execute(
            """UPDATE courses SET study_mode=?,old_syllabus=?,exam=?,remaining_hours=?,
                baseline=?,goal=?,focus=? WHERE name=?""",
            (mode, old, *(profile[k] for k in INTAKE_FIELDS), course),
        )
        if (
            mode != current["study_mode"]
            or profile["exam"] != current["intake"]["exam"]
        ):
            from . import srs

            srs.reschedule(db, course)
    return result


TAGS = {
    "misread": "圈出题干的范围和否定词，再只改一个条件，对比结论。",
    "wrong_method": "把两种容易混淆的方法放在一起，找出决定用哪一种的条件。",
    "forgot_formula": "先找课件中的公式或条文，逐项对应符号、适用条件和单位，再遮住重写。",
    "no_idea": "先写下已知条件和要找的量，只尝试第一步，卡住时可直接看示范。",
    "guessed": "先说出选择依据，再找一个能排除其他答案的条件。",
    "calc_error": "逐行核对代入、符号和单位，最后用逆运算检验。",
    "too_slow": "找出最耗时的一步，先单练这一步再计时完成整题。",
}


def remediation(tag):
    if tag is not None and (not isinstance(tag, str) or tag not in TAGS):
        raise ValueError("Invalid mistake tag")
    return TAGS.get(tag, "")


def feedback(db, course, args):
    cid, level = args.get("concept_id"), args.get("mastery_level")
    tag = args.get("mistake_tag")
    if type(level) is not int or not 0 <= level <= 5:
        raise ValueError("Expected mastery_level 0..5")
    learning_evidence.topic(db, course, cid)
    if tag is None and level < 3:
        tag = ("no_idea", "wrong_method", "guessed")[level]
    advice = remediation(tag)
    db.execute(
        """INSERT INTO study_feedback(course,concept_id,mastery_level,mistake_tag)
           VALUES(?,?,?,?)""",
        (course, cid, level, tag),
    )
    # Self-reporting neither awards nor revokes independent verification or FSRS history.
    return dict(mastery_level=level, mistake_tag=tag, remediation=advice)


def latest(db, course, cid):
    row = db.execute(
        """SELECT mastery_level,mistake_tag FROM study_feedback
           WHERE course=? AND concept_id=? ORDER BY id DESC LIMIT 1""",
        (course, cid),
    ).fetchone()
    return dict(row, remediation=remediation(row["mistake_tag"])) if row else None
