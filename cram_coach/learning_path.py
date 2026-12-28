"""Separate placement, completing a lesson, and recalling it later.

Course-local operations here run under the caller's transaction. A placement
answer is self-report only. No lesson completion synthesizes a review event.
"""

from collections import defaultdict
import json

from . import engine, mastery, priority, srs


def migrate(db):
    if db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name='placement_by_course'"
    ).fetchone():
        return
    for table, flags in (
        ("source_roots", ("include_meta",)),
        ("concepts", ("assessed", "lesson_passed")),
    ):
        existing = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
        for flag in flags:
            if flag not in existing:
                db.execute(
                    f"ALTER TABLE {table} ADD COLUMN {flag} INTEGER NOT NULL "
                    f"DEFAULT 0 CHECK({flag} IN (0,1))"
                )
    backfill(db)
    # An Anki export can contain every chapter. Neither exporting the deck
    # nor merely reading a topic should schedule untouched generated cards.
    # A learner's own cards and real practice/review history remain intact.
    db.execute("DROP VIEW scheduled_cards")
    db.execute("""CREATE VIEW scheduled_cards AS
        SELECT c.* FROM available_cards c
        JOIN courses h ON h.name=c.course AND h.status='active'
        LEFT JOIN concepts n ON n.id=c.concept_id AND n.course=c.course AND n.active
        WHERE (c.concept_id IS NULL OR n.id IS NOT NULL)
          AND (c.card_type NOT IN ('transfer','reasoning') OR c.reps>0 OR n.lesson_passed)
          AND (c.card_type!='check' OR c.session_id IS NULL OR n.lesson_passed)
          AND (c.question_id IS NULL OR EXISTS(SELECT 1 FROM active_questions q
              WHERE q.id=c.question_id AND q.course=c.course))""")
    db.execute(
        "CREATE INDEX placement_by_course ON concepts(course,active,lesson_passed)"
    )


def backfill(db, course=None):
    """Recover only explicit evidence. A quick card is not a passed lesson."""
    db.execute(
        """UPDATE concepts SET assessed=coalesce(assessment>0,0),
            lesson_passed=EXISTS(SELECT 1 FROM tutor_sessions t
                WHERE t.course=concepts.course AND t.concept_id=concepts.id
                  AND t.mode='interactive' AND t.status='completed'
                  AND CASE WHEN json_valid(t.lesson_json) THEN
                    json_extract(t.lesson_json,'$.flow') IS NOT 'problem_first'
                    OR (json_extract(t.lesson_json,'$.grading.score')=100
                      AND coalesce(json_extract(t.lesson_json,'$.grading.passed'),1))
                    ELSE 0 END)
           WHERE (? IS NULL OR course=?)""",
        (course, course),
    )


def _samples(nodes):
    """Choose up to five core prompts, spreading them over different chapters."""
    candidates = [n for n in nodes if n["core"]]
    # Keep the sample stable when a placement answer changes lesson priority.
    candidates.sort(key=lambda n: (-(n["stars"] or 1), -n["question_count"], n["id"]))
    selected, chapters = set(), set()
    for node in candidates:
        if node["chapter"] not in chapters:
            chapters.add(node["chapter"])
            selected.add(node["id"])
            if len(selected) == 5:
                break
    for node in candidates:
        if len(selected) == 5:
            break
        selected.add(node["id"])
    return selected


def enrich(db, course, result, *, target=None):
    """Attach pace and sample flags, or just the pace of one live lesson."""
    nodes = result["concepts"]
    sample = _samples(nodes) if target is None else None
    by_chapter, ratings = defaultdict(list), []
    remaining = 0
    for node in nodes:
        if sample is not None:
            node["sample"] = node["id"] in sample
        if node["assessed"]:
            by_chapter[node["chapter"]].append(node["assessment"])
            ratings.append(node["assessment"])
        if not node["lesson_passed"] and not node.get("in_remediation"):
            remaining += 1
    days = result["days"]
    daily = max(1, round(result["daily_hours"] * 60))
    # Without a date, budget for at most three new topics a day. With a
    # deadline, share remaining lesson time over the actual unfinished topics.
    minutes = (
        daily / max(1, min(remaining, 3))
        if days is None or days < 0
        else daily * max(1, days) / max(1, remaining)
    )
    fallback = sum(ratings) / len(ratings) if ratings else 0
    estimates = {k: sum(v) / len(v) for k, v in by_chapter.items()}
    for node in nodes:
        if target is not None and node["id"] != target:
            continue
        familiarity = (
            node["assessment"]
            if node["assessed"]
            else estimates.get(node["chapter"], fallback)
        )
        core = node["core"]
        if core and (result["emergency"] or familiarity < 0.75):
            level = "deep"
        elif familiarity >= 1.75:
            level = "standard" if core and minutes >= 12 else "brief"
        elif minutes < 8:
            level = "standard" if core or familiarity < 0.75 else "brief"
        elif familiarity < 0.75 or core and minutes >= 20:
            level = "deep"
        else:
            level = "standard"
        node["depth"] = level


def depth(db, course, cid, *, timezone=None):
    """Read only placement evidence and the curriculum needed for this lesson."""
    from . import outline

    exam, hours = db.execute(
        "SELECT exam,daily_hours FROM courses WHERE name=?", (course,)
    ).fetchone()
    days = priority.exam_days(exam, timezone)
    emergency = days is not None and 0 <= days <= 3
    nodes = [
        dict(row, prereqs=json.loads(row["prereqs"]), question_count=0)
        for row in db.execute(
            """SELECT id,chapter,title,locked,origin,stars,prereqs,mastery,
                assessment,assessed,lesson_passed
                FROM concepts WHERE course=? AND active
                AND EXISTS(SELECT 1 FROM concept_pages WHERE concept_id=concepts.id)""",
            (course,),
        )
    ]
    # An uncompiled source library may contain thousands of file labels.
    # Only this topic and topics with a rating affect its chapter estimate.
    outline.subject_labels(db, [n for n in nodes if n["assessed"] or n["id"] == cid])
    from . import learning_evidence

    states = learning_evidence.states(db, course)
    for node in nodes:
        node.update(states.get(node["id"], {}))
    result = dict(
        concepts=outline.schedule(nodes, emergency),
        days=days,
        daily_hours=hours,
        emergency=emergency,
    )
    enrich(db, course, result, target=cid)
    for node in nodes:
        if node["id"] == cid:
            return node["depth"]
    raise LookupError("Unknown concept")


def place(db, course, args):
    """Save all answers together. Reassessment does not revoke a passed lesson."""
    answers = args.get("answers")
    if not isinstance(answers, list) or not 1 <= len(answers) <= 5:
        raise ValueError("Expected one to five placement answers")
    seen = set()
    for item in answers:
        if not isinstance(item, dict):
            raise ValueError("Invalid answer")
        cid, rating = item.get("id"), item.get("assessment")
        if (
            type(cid) is not int
            or not 0 < cid < 2**63
            or cid in seen
            or type(rating) is not int
            or not 0 <= rating <= 2
        ):
            raise ValueError("Invalid placement answer")
        if not db.execute(
            """UPDATE concepts SET assessment=?,assessed=1
                WHERE id=? AND course=? AND active""",
            (rating, cid, course),
        ).rowcount:
            raise LookupError("Unknown concept")
        seen.add(cid)
    return {"ok": True, "count": len(seen)}


def complete(db, course, cid, *, card=None, timezone=None):
    """Release cited cards once. Preserve prior attempts, due dates and ratings."""
    zone = mastery.user_zone(timezone)
    topic = db.execute(
        """SELECT title FROM concepts WHERE course=? AND id=? AND active""",
        (course, cid),
    ).fetchone()
    if not topic:
        raise LookupError("Unknown concept")
    title = topic[0]
    card = card if isinstance(card, dict) else {}
    from . import verification
    from .ingest import OCR_LABEL

    pool = verification.Pool(db, course)
    page = db.execute(
        """SELECT p.id,p.filename,p.num,p.anchor,substr(p.body,1,700) AS excerpt
            FROM concept_pages cp JOIN active_pages p ON p.id=cp.page_id
            WHERE cp.concept_id=? AND p.course=?
            ORDER BY p.id IS ? DESC, length(trim(coalesce(p.body,'')))=0,
                EXISTS(SELECT 1 FROM questions q WHERE q.page_id=p.id AND q.label=''),
                cp.position,p.id LIMIT 1""",
        (cid, course, card.get("page_id")),
    ).fetchone()
    if not page:
        raise LookupError("Lesson source unavailable")
    if not db.execute(
        """UPDATE concepts SET lesson_passed=1,mastery=CASE WHEN (
              SELECT f.mastery_level FROM study_feedback f WHERE f.course=concepts.course
                AND f.concept_id=concepts.id ORDER BY f.id DESC LIMIT 1
            ) < 4 THEN mastery ELSE max(mastery,2) END
            WHERE course=? AND id=? AND NOT lesson_passed""",
        (course, cid),
    ).rowcount:
        return 0
    source = engine.citation(page)
    excerpt = (page["excerpt"] or "").partition(OCR_LABEL)[0].strip()
    if page["id"] in pool.pages or page["id"] in pool.invalid_pages:
        excerpt = title
    excerpt = excerpt or page["anchor"] or title
    from . import legal_freshness

    legal = bool(legal_freshness.fingerprint(db, course, cid))
    if legal:
        # Don't release a superseded local answer key into a new review deck.
        source_page = dict(page_id=page["id"], quote=excerpt)
        amended = legal_freshness.teaching_sources(db, course, cid, [source_page])[0]
        excerpt = amended["quote"]
        card = {"definition": excerpt} if amended.get("legal_update") else card
    definition = (card.get("definition") or excerpt)[:1000]
    pitfalls = card.get("mistakes")
    existing = {
        r[0]
        for r in db.execute(
            """SELECT question_id FROM scheduled_cards
                WHERE course=? AND card_type='question' AND question_id IS NOT NULL""",
            (course,),
        )
    }
    added = 0
    seen = set()
    # Never publish answers from a sealed paper until the particular exercise
    # has been released. Practice will enroll other items on their first attempt.
    for q in db.execute(
        """SELECT q.*,p.filename,p.num FROM concept_pages cp
            JOIN active_questions q ON q.page_id=cp.page_id
            JOIN active_pages p ON p.id=q.page_id
            WHERE cp.concept_id=? AND q.course=? AND q.parent IS NULL AND q.label=''
              AND (q.concept_id IS NULL OR q.concept_id=?)
              AND (NOT EXISTS(SELECT 1 FROM paper_sealed WHERE page_id=q.page_id)
                OR EXISTS(SELECT 1 FROM paper_reveals WHERE question_id=q.id)
                OR EXISTS(SELECT 1 FROM attempts WHERE course=q.course AND qid=q.id))
            ORDER BY q.frequency DESC,q.id""",
        (cid, course, cid),
    ):
        if legal or q["id"] in pool.held or q["id"] in pool.rejected:
            continue
        front, back = srs.question_faces(q)
        if not pitfalls and q["analysis"]:
            pitfalls = f"{q['stem'][:220]}\n{q['analysis'][:600]} {engine.citation(q)}"
        identity = (engine.norm(front), engine.norm(back))
        if not identity[0] or identity in seen:
            continue
        seen.add(identity)
        if q["id"] not in existing:
            srs._ensure(
                db,
                course,
                cid,
                q["id"],
                "question",
                front,
                back,
                engine.citation(q),
                zone=zone,
            )
            added += 1
    if not pitfalls:
        pitfalls = f"对照原页逐项检查适用条件。\n{excerpt}"
    for kind, front, back in (
        ("lesson_core", f"用自己的话说清「{title}」的定义和适用条件。", definition),
        ("lesson_pitfall", f"「{title}」最容易混淆的条件是什么？如何判断？", pitfalls),
    ):
        srs._ensure(
            db,
            course,
            cid,
            None,
            kind,
            front,
            str(back)[:1000],
            source,
            zone=zone,
        )
        added += 1
    return added
