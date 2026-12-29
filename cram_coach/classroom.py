"""Learner-owned navigation and drafts, separate from grades and model inputs."""

from datetime import UTC, datetime, time, timedelta
from hashlib import sha256
import json

from . import priority, sprint, study_cards

ACTIONS = {"tutor_thread", "tutor_draft", "outline_order", "source_resolve", "study_batch"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS outline_positions(
    course TEXT NOT NULL, concept_id INTEGER NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(course,concept_id));
CREATE TABLE IF NOT EXISTS tutor_drafts(
    course TEXT NOT NULL, session_id INTEGER NOT NULL, check_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, purpose TEXT NOT NULL, parent_turn_id INTEGER NOT NULL,
    anchor TEXT NOT NULL, text TEXT NOT NULL, cursor INTEGER NOT NULL,
    revision INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(course,session_id,check_id,attempt,purpose,parent_turn_id,anchor));
"""


def ordered(db, course, nodes):
    positions = dict(db.execute("SELECT concept_id,position FROM outline_positions WHERE course=?", (course,)))
    if not positions:
        return nodes
    return sorted(nodes, key=lambda node: positions.get(node["id"], float("inf")))


def order(db, course, cid=None):
    from . import indexing

    tree = indexing.tree(db, course)
    ids = [n["id"] for chapter in tree["chapters"] for section in chapter["sections"]
           for n in section["concepts"]]
    manual = [row[0] for row in db.execute(
        "SELECT concept_id FROM outline_positions WHERE course=? ORDER BY position", (course,)
    )]
    if manual:
        ranks = {key: i for i, key in enumerate(manual)}
        ids.sort(key=lambda key: ranks.get(key, len(manual)))
    revision = sha256(json.dumps([study_cards.scope(db, course), ids]).encode()).hexdigest()
    if cid is not None and cid not in ids:
        raise LookupError("Unknown concept")
    index = ids.index(cid) if cid is not None else -1
    return dict(order=ids, order_revision=revision,
                next_concept_id=ids[index + 1] if index + 1 < len(ids) else None,
                complete=index + 1 == len(ids))


def save_order(db, course, args):
    ids = args["order"]
    current = order(db, course)
    if args.get("order_revision") != current["order_revision"]:
        raise ValueError("Refresh stale outline")
    if (not isinstance(ids, list) or not all(type(i) is int for i in ids)
            or sorted(ids) != sorted(current["order"])):
        raise ValueError("Expected a permutation of current concepts")
    db.execute("DELETE FROM outline_positions WHERE course=?", (course,))
    db.executemany("INSERT INTO outline_positions VALUES(?,?,?)",
                   ((course, i, n) for n, i in enumerate(ids)))


def draft(db, course, args):
    from . import tutor

    session, lesson, turns = tutor.load(db, course, args.get("session_id"))
    check_id, attempt = args.get("check_id"), args.get("attempt")
    purpose = args.get("purpose")
    parent = args.get("parent_turn_id", 0)
    anchor = args.get("anchor", "")
    if (not isinstance(check_id, str) or not check_id or len(check_id) > 160
            or type(attempt) is not int or not 0 <= attempt < 2**31
            or purpose not in ("answer", "ask", "retest", "recall")
            or type(parent) is not int or parent and parent not in {t["id"] for t in turns}
            or not isinstance(anchor, str) or len(anchor) > 256):
        raise ValueError("Invalid draft key")
    key = (course, session["id"], check_id, attempt, purpose, parent, anchor)
    where = """course=? AND session_id=? AND check_id=? AND attempt=? AND purpose=?
               AND parent_turn_id=? AND anchor=?"""
    row = db.execute(f"SELECT * FROM tutor_drafts WHERE {where}", key).fetchone()
    if "text" not in args:
        return dict(draft=dict(row) if row else None)
    if not row and (lesson.get("flow") != "live" or not any(
        c.get("check_id") == check_id for c in lesson["checks"]
    )):
        raise ValueError("Refresh stale check")
    text = args["text"]
    if not isinstance(text, str) or len(text) > 200000 or "\0" in text:
        raise ValueError("Invalid draft")
    cursor = args.get("cursor", len(text))
    if type(cursor) is not int or not 0 <= cursor <= len(text):
        raise ValueError("Invalid cursor")
    revision = args.get("revision")
    if type(revision) is not int or revision != (row["revision"] if row else 0):
        raise ValueError("Refresh stale draft")
    # An empty acknowledged revision is a tombstone. A late save cannot revive it.
    db.execute("""INSERT INTO tutor_drafts VALUES(?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
                  ON CONFLICT DO UPDATE SET text=excluded.text,cursor=excluded.cursor,
                  revision=excluded.revision,updated_at=CURRENT_TIMESTAMP""",
               (*key, text, cursor, revision + 1))
    return dict(draft=dict(db.execute(f"SELECT * FROM tutor_drafts WHERE {where}", key).fetchone()))


def selection(db, course, args, turns):
    from . import source_refs

    parent = args.get("parent_turn_id")
    selected = args.get("selection")
    result = {}
    if parent is not None:
        if type(parent) is not int or parent not in {t["id"] for t in turns}:
            raise ValueError("Unknown parent turn")
        result["parent_turn_id"] = parent
    if selected is None:
        return result
    if not isinstance(selected, dict):
        raise ValueError("Invalid selection")
    if "turn_id" in selected:
        tid, span = selected["turn_id"], selected.get("span")
        turn = next((t for t in turns if t["id"] == tid), None)
        if type(tid) is not int or not turn or not isinstance(span, dict):
            raise ValueError("Unknown quote")
        start, end = span.get("start"), span.get("end")
        if (type(start) is not int or type(end) is not int
                or not 0 <= start < end <= len(turn["content"])
                or selected.get("quote") != turn["content"][start:end]):
            raise ValueError("Refresh stale quote")
        result["selection"] = dict(turn_id=tid, span=dict(start=start, end=end),
                                   quote=selected["quote"], kind="conversation")
        result.setdefault("parent_turn_id", tid)
    else:
        result["selection"] = source_refs.resolve(db, course, selected)
    return result


def _batch(db, course, args):
    from . import mastery, study_settings

    goal = study_settings.get(db, course)["intake"]["goal"]
    key = None
    reason = "先处理到期复习和薄弱知识点。"
    if any(word in goal for word in ("刷题", "练题", "及格")):
        def key(task):
            return task.band != 0, not task.red, task.question_id is None, task.order()

        reason = "优先补错题，再用现有题目练习。"
    elif "系统" in goal:
        positions = {cid: i for i, cid in enumerate(order(db, course)["order"])}

        def key(task):
            return task.band != 0, positions.get(task.concept_id, len(positions)), task.order()

        reason = "先处理紧急复习，再按目录顺序学习。"
    result = priority.build(db, course, args, batch_order=key)
    resume = db.execute("SELECT kind,target_id,updated_at FROM study_resume WHERE course=?",
                        (course,)).fetchone()
    drafts = db.execute(
        """SELECT session_id,check_id,attempt,purpose,parent_turn_id,anchor,updated_at,revision
           FROM tutor_drafts WHERE course=? AND text!='' ORDER BY updated_at DESC""", (course,)
    )
    queue = result["queue"]
    if not queue:
        reason = "当前没有可安排的任务。"
    elif all(t["source"] == "concept" for t in queue):
        reason = "本批次以阅读和自测为主，没有可独立核验的题目。"
    extra = []
    if args.get("exam_reminder", True) and result["days"] in (0, 1):
        # A separate suggestion. Never change FSRS state or count it as a review.
        exam = datetime.fromisoformat(study_settings.get(db, course)["intake"]["exam"]).date()
        end = datetime.combine(exam + timedelta(days=1), time.min,
                               tzinfo=mastery.user_zone(result["timezone"])).astimezone(UTC)
        extra = [r[0] for r in db.execute(
            """SELECT id FROM scheduled_cards WHERE course=? AND due_at>=?
               ORDER BY due_at,id LIMIT 8""", (course, end.isoformat())
        )]
    return dict(course=course, goal=goal, reason=reason, resume=dict(resume) if resume else None,
                drafts=list(map(dict, drafts)), minutes=result["minutes"],
                planned_minutes=result["planned_minutes"], queue=queue, stop_after=len(queue),
                practice_available=any(t["question_id"] is not None for t in queue),
                exam_retest_card_ids=extra)


def dispatch(db, course, action, args):
    write = (action == "outline_order" and "order" in args) or (action == "tutor_draft" and "text" in args)
    db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    sprint.guard(db, course, "tutor_live" if write else action, args)
    scope_id = study_cards.scope(db, course)
    if write or "scope_id" in args:
        study_cards.check_scope(db, course, args)
    cid = args.get("concept_id")
    if action == "source_resolve":
        from . import source_refs
        return source_refs.resolve(db, course, args.get("reference"))
    if action == "outline_order":
        if write:
            save_order(db, course, args)
        result = order(db, course, cid)
    elif action == "tutor_thread":
        from . import conversation, learn
        learn.topic(db, course, cid)
        result = conversation.project(db, course, cid)
        result["progression"] = order(db, course, cid)
    elif action == "study_batch":
        result = _batch(db, course, args)
    else:
        result = draft(db, course, args)
    return dict(result, course=course, scope_id=scope_id)
