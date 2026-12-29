"""Read-only graph projections and explicit desktop-only summarization."""

from contextlib import closing
import json

from . import cards, content_hygiene as hygiene, conversation, mastery, providers, sprint
from .db import connect


def originals(db, course, cid=None):
    from .course_cache import excluded_questions

    held = set(excluded_questions(db, course))
    scope = (
        """ AND (q.concept_id=? OR (q.concept_id IS NULL AND EXISTS
    (SELECT 1 FROM concept_pages m WHERE m.page_id=q.page_id AND m.concept_id=?)))"""
        if cid is not None
        else ""
    )
    return [
        dict(row, red_card=bool(row["red_card"]))
        for row in db.execute(
            f"""SELECT q.id qid,q.stem,q.options,q.answer,q.analysis,
            tm.red_card,coalesce((SELECT mistake_tag FROM attempts a WHERE a.course=q.course
            AND a.qid=q.id AND a.mistake_tag!='' ORDER BY a.id DESC LIMIT 1),
            (SELECT l.mistake_tag FROM srs_cards s JOIN review_logs l ON l.card_id=s.id
            WHERE s.course=q.course AND s.question_id=q.id AND l.mistake_tag!='' ORDER BY l.id DESC LIMIT 1),'') mistake_tag
            {mastery.SOURCE} {scope} ORDER BY q.id""",
            (course, cid, cid) if scope else (course,),
        )
        if row["qid"] not in held
    ]


def previous_lenses(db, course, cid=None):
    """Older v5 sessions predate concept_notes.lens_summaries."""
    found = {}
    for table, turns, fk, meta, content in (
        ("little_threads", "little_turns", "thread_id", "lens_json", "answer"),
        ("tutor_sessions", "tutor_turns", "session_id", "meta_json", "content"),
    ):
        scope = "AND parent.concept_id=?" if cid is not None else ""
        for concept, raw, text in db.execute(
            f"""SELECT parent.concept_id,t.{meta},t.{content} FROM {table} parent
                JOIN {turns} t ON t.{fk}=parent.id WHERE parent.course=? {scope}
                AND t.{meta} LIKE '%"lens_id"%' ORDER BY t.id""",
            (course, cid) if scope else (course,),
        ):
            data = json.loads(raw)
            if key := data.get("lens_id"):
                found.setdefault(data.get("concept_id") or concept, {})[key] = text[
                    :400
                ]
    for concept, history in db.execute(
        "SELECT concept_id,history_json FROM lens_probes WHERE course=? AND (? IS NULL OR concept_id=?) ORDER BY id",
        (course, cid, cid),
    ):
        from .lenses import PROBE

        turns = json.loads(history)
        if turns:
            found.setdefault(concept, {})[PROBE] = turns[-1]["content"][:400]
    return found


def node_digest(db, course, concept_id, *, compact=False, history=None, protected=None):
    from .graph_trace import clues
    from .verification import Pool

    if type(concept_id) is not int or concept_id <= 0:
        raise ValueError("Expected concept id")
    if not compact:
        sprint.guard(db, course, "node_digest", {})
    row = db.execute(
        """SELECT c.title,n.note,n.digest,n.lens_summaries
        FROM concepts c LEFT JOIN concept_notes n ON c.id=n.concept_id
        WHERE c.course=? AND c.id=? AND c.active""",
        (course, concept_id),
    ).fetchone()
    if not row:
        raise LookupError("Unknown concept")
    if protected is None:
        pool = Pool(db, course)
        protected = pool.pages | pool.invalid_pages
    evidence = clues(db, course, concept_id, row["title"], protected)
    source = evidence["core"] or evidence["condition"] or evidence["formula"]
    core = source["quote"] if source else hygiene.LOW_CONFIDENCE
    if source and source is evidence["formula"]:
        core = f"原页给出的公式为 {core.rstrip('。')}。"
    if history is None:
        history = previous_lenses(db, course, concept_id)
    lenses = history.get(concept_id, {}) | json.loads(row["lens_summaries"] or "{}")
    questions = [] if compact else originals(db, course, concept_id)
    discussion = conversation.project(db, course, concept_id, compact=compact)
    cached = json.loads(row["digest"] or "[]")
    # Old summaries cover only concept_messages. Original turn IDs are
    # append-only, including replies that add no new student round.
    if isinstance(cached, dict):
        summary = cached["points"] if cached.get("revision") == discussion["revision"] else []
    else:
        summary = [] if "tutor" in discussion["revision"] else cached
    reference = next(
        (evidence["references"][k] for k in ("core", "condition", "formula") if evidence[k]),
        None,
    )
    return dict(
        course=course,
        concept_id=concept_id,
        title=row["title"],
        core=core,
        core_source=source,
        core_reference=reference,
        note=row["note"] or "",
        summary=summary,
        t0_questions=questions,
        red_cards=[q for q in questions if q["red_card"]],
        lenses=[dict(lens_id=k, summary=v) for k, v in lenses.items()],
        conversation=discussion,
    )


def summarize(data, course, concept_id):
    with closing(connect(data)) as db:
        db.execute("BEGIN")
        node = node_digest(db, course, concept_id)
        if node["summary"]:
            return node
        messages = conversation.messages(db, course, concept_id, for_model=True)
        if not messages:
            raise ValueError("No conversation")
        material = dict(title=node["title"], messages=messages)
        db.rollback()
        result = providers.run(
            data,
            "node_digest",
            material,
            instruction='仅根据讨论提炼三条不同的考前要点。只返回 JSON 对象 {"points":["要点一","要点二","要点三"]}。',
        )
        if result.get("provider") == "offline" or result.get("error") or result.get("partial"):
            raise ValueError("Provider unavailable")
        points = cards.parse_json(result["text"]).get("points")
        if (
            not isinstance(points, list)
            or len(points) != 3
            or not all(isinstance(p, str) and 0 < len(p.strip()) <= 500 for p in points)
            or len({p.strip() for p in points}) != 3
        ):
            raise ValueError("Expected three points")
        with db:
            db.execute("BEGIN IMMEDIATE")
            current = node_digest(db, course, concept_id)
            if current["conversation"]["revision"] != node["conversation"]["revision"]:
                raise ValueError("Conversation changed")
            if not current["summary"]:
                cached = dict(points=points, revision=current["conversation"]["revision"])
                db.execute(
                    """INSERT INTO concept_notes(concept_id,digest) VALUES(?,?)
                    ON CONFLICT(concept_id) DO UPDATE SET digest=excluded.digest""",
                    (concept_id, json.dumps(cached, ensure_ascii=False)),
                )
                current["summary"] = points
            return current
