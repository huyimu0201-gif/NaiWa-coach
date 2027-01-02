"""Learner-owned evidence. No model IDs, prompts, or provider state."""

from contextvars import ContextVar
from datetime import UTC, datetime, timedelta

from . import mastery

event_order = ContextVar("event_order", default="")

TAGS = {
    "prerequisite": ("前置缺失", "先用一道简短问题确认必需的前置知识。"),
    "recognition": ("不会选题型", "对比两道表面相似但解法不同的题，先问判别信号。"),
    "condition": ("漏条件", "只改一个限定词，用正反两例检验边界。"),
    "derivation": ("推导中断", "给出上一步，让学生补出下一步和依据。"),
    "calculation": ("计算失误", "逐行核对代入、符号、单位和反算。"),
    "hint_dependence": ("依赖提示", "逐轮撤去提示，最后要求从空白起步。"),
    "english": ("英文题意误解", "先让学生用中文复述英文题的限定词和所求量。"),
}
LEGACY = {
    "forgot_formula": "prerequisite",
    "no_idea": "prerequisite",
    "wrong_method": "recognition",
    "choice": "recognition",
    "guessed": "recognition",
    "omission": "condition",
    "misread": "condition",
    "too_slow": "derivation",
    "calc_error": "calculation",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS learning_state(
    concept_id INTEGER PRIMARY KEY, course TEXT NOT NULL,
    verified_at TEXT, verified_via TEXT, reason TEXT, due_at TEXT, failures INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS remedial_due ON learning_state(course,due_at);
CREATE TABLE IF NOT EXISTS mastery_holds(
    course TEXT NOT NULL, event_id INTEGER PRIMARY KEY, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS learning_events(
    id INTEGER PRIMARY KEY, course TEXT NOT NULL, concept_id INTEGER NOT NULL,
    occurred_at TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, via TEXT,
    review_log_id INTEGER, attempt_id INTEGER, due_at TEXT, failures INTEGER NOT NULL DEFAULT 1,
    rules INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS events_by_topic ON learning_events(course,concept_id,occurred_at,id);
CREATE INDEX IF NOT EXISTS events_by_review ON learning_events(review_log_id,id);
CREATE TABLE IF NOT EXISTS error_causes(
    id INTEGER PRIMARY KEY, course TEXT NOT NULL, concept_id INTEGER NOT NULL,
    attempt_id INTEGER UNIQUE, review_log_id INTEGER UNIQUE, tag TEXT NOT NULL,
    origin TEXT NOT NULL, corrected INTEGER NOT NULL DEFAULT 0, occurred_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS cause_history ON error_causes(course,concept_id,id);
"""


def topic(db, course, cid):
    if type(cid) is not int or not 0 < cid < 2**63:
        raise ValueError("Invalid concept id")
    node = db.execute(
        "SELECT * FROM concepts WHERE course=? AND id=? AND active", (course, cid)
    ).fetchone()
    if not node:
        raise LookupError("Unknown concept")
    return node


def _tag(value):
    if not isinstance(value, str) or value not in TAGS:
        raise ValueError("Invalid cause tag")
    return value


def infer(tag, response="", *, hinted=False):
    if hinted:
        return "hint_dependence"
    if tag in TAGS:
        return tag
    if any(word in response for word in ("英文", "英语", "翻译", "单词")):
        return "english"
    if any(word in response for word in ("题型", "选方法", "起步")):
        return "recognition"
    if any(word in response for word in ("没学过", "忘了", "不懂定义")):
        return "prerequisite"
    return LEGACY.get(tag, "derivation")


def _append(db, course, cid, when, kind, *, reason=None, via=None,
            review_log_id=None, attempt_id=None, due=None, rules=1):
    # Carry the pre-upgrade projection once. It is not a new certificate.
    db.execute(
        """INSERT INTO learning_events(course,concept_id,occurred_at,kind,reason,via,
           due_at,failures,rules)
           SELECT course,concept_id,coalesce(verified_at,'0001-01-01'),'legacy',reason,
                  verified_via,due_at,failures,0 FROM learning_state s
           WHERE course=? AND concept_id=? AND NOT EXISTS (
              SELECT 1 FROM learning_events WHERE course=s.course AND concept_id=s.concept_id)""",
        (course, cid),
    )
    db.execute(
        """INSERT INTO learning_events(course,concept_id,occurred_at,kind,reason,via,
           review_log_id,attempt_id,due_at,rules) VALUES(?,?,?,?,?,?,?,?,?,?)""",
        (course, cid, when.astimezone(UTC).isoformat(timespec="microseconds"), kind,
         reason, via, review_log_id, attempt_id, due, rules),
    )


def _replay(db, course, cid):
    """Fold the latest decision per log at the original event time, not correction time."""
    verified = via = reason = due = None
    failures = 0
    for event in db.execute(
        """SELECT * FROM learning_events e WHERE course=? AND concept_id=?
           AND (review_log_id IS NULL OR id=(SELECT max(id) FROM learning_events
           WHERE review_log_id=e.review_log_id AND course=e.course AND concept_id=e.concept_id))
           ORDER BY occurred_at,coalesce((SELECT event_order FROM review_logs
               WHERE id=e.review_log_id),''),coalesce(review_log_id,id),id""", (course, cid)
    ):
        if event["via"]:
            verified, via = event["occurred_at"], event["via"]
            reason = due = None
            failures = 0
        elif event["reason"]:
            verified = via = None
            reason = event["reason"]
            if not due or due <= event["occurred_at"] or event["due_at"] < due:
                due = event["due_at"]
            failures += event["failures"]
    db.execute(
        """INSERT INTO learning_state(course,concept_id,verified_at,verified_via,reason,due_at,failures)
           VALUES(?,?,?,?,?,?,?) ON CONFLICT(concept_id) DO UPDATE SET
           verified_at=excluded.verified_at,verified_via=excluded.verified_via,
           reason=excluded.reason,due_at=excluded.due_at,failures=excluded.failures""",
        (course, cid, verified, via, reason, due, failures),
    )


def correct_review(db, course, cid, log_id, when, level, tag):
    if cid is None:
        return
    reason = ("miss" if level < 2 else "uncertain") if level < 3 else None
    due = when + timedelta(minutes=5 if reason == "miss" else 10)
    old = db.execute(
        "SELECT occurred_at FROM error_causes WHERE course=? AND review_log_id=?",
        (course, log_id),
    ).fetchone()
    if old and not db.execute(
        "SELECT 1 FROM learning_events WHERE course=? AND review_log_id=?", (course, log_id)
    ).fetchone():
        # Legacy failures may also contain unrelated open issues.
        _append(db, course, cid, when, "original", reason="miss", review_log_id=log_id,
                due=(when + timedelta(minutes=5)).isoformat())
        db.execute(
            """UPDATE learning_events SET failures=max(0,failures-1),
               reason=CASE WHEN failures>1 THEN reason END
               WHERE course=? AND concept_id=? AND kind='legacy'""", (course, cid)
        )
    _append(db, course, cid, when, "correction", reason=reason, review_log_id=log_id,
            due=due.isoformat() if reason else None)
    if old or reason:
        db.execute(
            """INSERT INTO error_causes(course,concept_id,review_log_id,tag,origin,occurred_at)
               VALUES(?,?,?,?,'automatic',?) ON CONFLICT(review_log_id) DO UPDATE SET
               tag=excluded.tag WHERE course=excluded.course AND NOT corrected""",
            (course, cid, log_id, infer(tag) if reason else "", when.isoformat()),
        )
    _replay(db, course, cid)


def correct_uncertainty(db, course, cid, attempt_id, tag):
    """Reapply a confidence edit at the original time, without granting a pass."""
    key = (course, cid, attempt_id)
    changed = db.execute(
        """UPDATE learning_events SET reason=?,kind='confidence'
           WHERE course=? AND concept_id=? AND attempt_id=?
           AND (reason='uncertain' OR kind='confidence')""",
        ("uncertain" if tag else None, *key),
    ).rowcount
    if changed:
        db.execute(
            """UPDATE error_causes SET tag=? WHERE course=? AND concept_id=?
               AND attempt_id=? AND origin='automatic' AND NOT corrected""",
            (tag or "", *key),
        )
        _replay(db, course, cid)
    return bool(changed)


def record(
    db,
    course,
    cid,
    reason,
    *,
    tag=None,
    attempt_id=None,
    review_log_id=None,
    origin="automatic",
    now=None,
):
    """A miss is due soon, never a synthetic FSRS event or a new lesson."""
    if cid is None:
        return
    now = now or datetime.now(UTC)
    if tag:
        changed = db.execute(
            """INSERT INTO error_causes(course,concept_id,tag,attempt_id,review_log_id,
               origin,occurred_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
            (
                course,
                cid,
                _tag(tag),
                attempt_id,
                review_log_id,
                origin,
                now.isoformat(),
            ),
        ).rowcount
        if not changed:
            return
    due = now + timedelta(minutes=5 if reason == "miss" else 10)
    _append(db, course, cid, now, "failure", reason=reason, review_log_id=review_log_id,
            attempt_id=attempt_id, due=due.isoformat())
    if event_order.get():
        _replay(db, course, cid)
        return
    db.execute(
        """INSERT INTO learning_state(course,concept_id,reason,due_at,failures)
           VALUES(?,?,?,?,1) ON CONFLICT(concept_id) DO UPDATE SET
           verified_at=NULL,verified_via=NULL,reason=excluded.reason,
           due_at=CASE WHEN due_at>? THEN min(due_at,excluded.due_at) ELSE excluded.due_at END,
           failures=failures+1 WHERE course=excluded.course""",
        (course, cid, reason, due.isoformat(), now.isoformat()),
    )


def passed(db, course, cid, via):
    now = datetime.now(UTC)
    _append(db, course, cid, now, "verification", via=via)
    db.execute(
        """INSERT INTO learning_state(course,concept_id,verified_at,verified_via)
           VALUES(?,?,?,?) ON CONFLICT(concept_id) DO UPDATE SET
           verified_at=excluded.verified_at,verified_via=excluded.verified_via,
           reason=NULL,due_at=NULL,failures=0 WHERE course=excluded.course""",
        (course, cid, now.isoformat(timespec="microseconds"), via),
    )
    db.execute(
        "UPDATE concepts SET mastery=3,mastery_level=5 WHERE id=? AND course=?",
        (cid, course),
    )


def states(db, course):
    return {
        row["concept_id"]: dict(
            verified_mastery=bool(row["trusted"]),
            pending_verification=bool((row["verified_at"] and not row["trusted"])
                                      or row["reason"] in ("pending_verification", "assisted", "uncertain", "start_unverified")),
            verified_via=row["verified_via"] if row["trusted"] else None,
            verified_at=row["verified_at"] if row["trusted"] else None,
            in_remediation=bool(row["reason"]),
        )
        for row in db.execute(
            """SELECT s.*,EXISTS(SELECT 1 FROM learning_events e
               WHERE e.course=s.course AND e.concept_id=s.concept_id AND e.occurred_at=s.verified_at
               AND e.via=s.verified_via AND e.rules=1) trusted
               FROM learning_state s WHERE course=?""", (course,)
        )
    }


EMPTY_STATE = dict(
    verified_mastery=False, pending_verification=False, verified_via=None, verified_at=None, in_remediation=False
)


def queue(db, course, args):
    now = datetime.now(UTC).isoformat()
    due_only = mastery.flag(args, "due_only")
    rows = db.execute(
        """SELECT s.concept_id,c.chapter,c.title,s.reason,s.due_at,s.failures,
           (SELECT tag FROM error_causes e WHERE e.course=s.course
             AND e.concept_id=c.id AND e.tag!='' ORDER BY id DESC LIMIT 1) tag
           FROM learning_state s JOIN concepts c ON c.id=s.concept_id AND c.course=s.course
           WHERE s.course=? AND c.active AND s.reason IS NOT NULL
             AND (NOT ? OR s.due_at<=?) ORDER BY s.due_at,s.failures DESC,c.id""",
        (course, due_only, now),
    )
    items = [dict(row, due=row["due_at"] <= now) for row in rows]
    return dict(items=items, due_count=sum(x["due"] for x in items), total=len(items))


def context(db, course, cid):
    # Feed only the taxonomy and the learner's corrections, never raw answers or notes.
    return [
        dict(tag=tag, label=TAGS[tag][0], count=n, intervention=TAGS[tag][1])
        for tag, n in db.execute(
            """SELECT tag,count(*) FROM error_causes
               WHERE course=? AND concept_id=? AND tag!=''
               GROUP BY tag ORDER BY max(corrected) DESC,count(*) DESC,max(id) DESC LIMIT 3""",
            (course, cid),
        )
        if tag in TAGS
    ]


def profile(db, course, args):
    cid = args.get("concept_id")
    if cid is not None:
        topic(db, course, cid)
    limit, offset = args.get("limit", 50), args.get("offset", 0)
    if (
        type(limit) is not int
        or not 1 <= limit <= 200
        or type(offset) is not int
        or offset < 0
    ):
        raise ValueError("Invalid pagination")
    where = """ FROM error_causes e JOIN concepts c ON c.course=e.course AND c.id=e.concept_id
                WHERE e.course=? AND c.active AND e.tag!='' AND (? IS NULL OR e.concept_id=?)"""
    values = (course, cid, cid)
    counts = dict(
        db.execute("SELECT e.tag,count(*)" + where + " GROUP BY e.tag", values)
    )
    items = [
        dict(row, corrected=bool(row["corrected"]))
        for row in db.execute(
            "SELECT e.*,c.title" + where + " ORDER BY e.id DESC LIMIT ? OFFSET ?",
            (*values, limit, offset),
        )
    ]
    return dict(
        items=items,
        counts=counts,
        total=sum(counts.values()),
        tags={k: v[0] for k, v in TAGS.items()},
    )


def error_context(db, course, args):
    """Read just one submitted response, never its page, notes or card back."""
    from .verification import fingerprint

    eid = args.get("id")
    if set(args) != {"id"} or type(eid) is not int or not 0 < eid < 2**63:
        raise ValueError("Invalid cause id")
    item = db.execute(
        """SELECT e.attempt_id,e.review_log_id,e.concept_id FROM error_causes e
           JOIN concepts c ON c.id=e.concept_id AND c.course=e.course AND c.active
           WHERE e.id=? AND e.course=? AND e.tag!=''
             AND (e.attempt_id IS NULL) != (e.review_log_id IS NULL)""",
        (eid, course),
    ).fetchone()
    if not item:
        raise LookupError("No submitted response")
    if item["attempt_id"] is not None:
        row = db.execute(
            """SELECT qid,response FROM attempts
               WHERE id=? AND course=? AND length(trim(response))>0""",
            (item["attempt_id"], course),
        ).fetchone()
    else:
        # A self-rating has no typed response. A submitted mock can have one,
        # but an unfinished exam draft and private review notes stay out.
        row = db.execute(
            """SELECT s.question_id AS qid,s.front,
                  coalesce((SELECT i.student_answer FROM mock_items i
                    JOIN mock_exams m ON m.id=i.exam_id
                    WHERE i.review_log_id=l.id AND i.question_id=s.question_id
                    AND m.course=s.course AND m.status='submitted'),'') AS response
               FROM review_logs l JOIN available_cards s ON s.id=l.card_id
               WHERE l.id=? AND s.course=? AND s.concept_id=? AND l.attempt_id IS NULL""",
            (item["review_log_id"], course, item["concept_id"]),
        ).fetchone()
        if row and row["qid"] is None and row["front"]:
            return dict(question=row["front"], answer="")
    if not row:
        raise LookupError("No submitted response")
    q = db.execute(
        """SELECT q.stem,q.options,q.answer,
               EXISTS(SELECT 1 FROM courses WHERE name=q.course AND current=q.id AND step<5)
               OR EXISTS(SELECT 1 FROM mock_items i JOIN mock_exams m ON m.id=i.exam_id
                    WHERE m.course=q.course AND i.question_id=q.id AND m.status='active') gated
           FROM active_questions q WHERE q.course=? AND q.id=?
             AND NOT EXISTS(SELECT 1 FROM paper_sealed WHERE page_id=q.page_id)""",
        (course, row["qid"]),
    ).fetchone()
    if not q or not q["stem"] or db.execute(
        """SELECT 1 FROM verification_trials WHERE course=? AND outcome IS NULL
           AND (question_id=? OR fingerprint=?)""",
        (course, row["qid"], fingerprint(q["stem"])),
    ).fetchone():
        raise LookupError("No released question")
    result = dict(question=q["stem"], answer=row["response"])
    if q["options"]:
        result["options"] = q["options"].splitlines()
    if q["answer"] and not q["gated"]:
        result["reference"] = q["answer"]
    return result


def correct(db, course, args):
    """Correct/dismiss a suggestion without rewriting the original grading history."""
    tag = args["tag"]
    if tag is not None:
        _tag(tag)
    if "id" not in args:
        cid = topic(db, course, args["concept_id"])["id"]
        record(db, course, cid, "self_report", tag=_tag(tag), origin="student")
    else:
        eid = args["id"]
        if type(eid) is not int or not 0 < eid < 2**63:
            raise ValueError("Invalid cause id")
        row = db.execute(
            """UPDATE error_causes SET tag=?,corrected=1
               WHERE course=? AND id=? AND concept_id IN
               (SELECT id FROM concepts WHERE course=? AND active) RETURNING concept_id""",
            (tag or "", course, eid, course),
        ).fetchone()
        if not row:
            raise LookupError("Unknown cause")
        cid = row[0]
    return profile(db, course, {"concept_id": cid})
