"""Guided study. Never hold the SQLite writer lock during model I/O."""

import json
from contextlib import closing
from . import (
    conversation as discussions,
    legal_freshness,
    mastery,
    drill_filters,
    media,
    memory,
    outline,
    priority,
    providers,
    retrieval,
    sprint,
    teacher_context,
    verification,
)
from .db import connect
from .engine import study, required, GENERATED

ACTIONS = {
    "outline",
    "panorama",
    "priority_queue",
    "concept",
    "assess",
    "placement",
    "mastery",
    "note",
    "practice",
    "archive",
    "outline_undo",
}
TASKS = {"merge", "teach", "rethink", "followup", "generate"}


def topic(db, course, cid, active=True):
    row = db.execute(
        "SELECT * FROM concepts WHERE course=? AND id=? AND active=?",
        (course, cid, int(active)),
    ).fetchone()
    if not row:
        raise LookupError("Unknown concept")
    node = {**row, "prereqs": json.loads(row["prereqs"])}
    outline.subject_labels(db, [node])
    return node


def questions(
    db, course, cid, only_mistakes=False, cram=False, *, timezone=None, question_id=None
):
    rows = priority.ranked(
        db, course, cid=cid, mistakes=only_mistakes, cram=cram, timezone=timezone
    )
    if question_id is not None:
        rows = [priority.target(rows, question_id)]
    return [
        dict(r)
        for r in db.execute(
            """SELECT q.id,q.stem,q.label FROM json_each(?) j JOIN active_questions q
               ON q.id=j.value AND q.course=? ORDER BY j.key""",
            (json.dumps([r.question_id for r in rows[:3]]), course),
        )
    ]


def saved_material(db, course, cid, *, limit=-1, for_model=False):
    """Read each source once, including diamonds produced by split then merge.

    Ambiguous historical conversations are visible to the learner only. They
    are not model input for the newly created lesson.
    """
    lineage = [
        dict(row) for row in db.execute(
            """WITH RECURSIVE sources(id) AS (
                   SELECT ? UNION
                   SELECT l.source_concept_id FROM sources s CROSS JOIN concept_lineage l
                   ON l.concept_id=s.id WHERE l.course=? AND (NOT ? OR l.kind='rename')
               )
               SELECT c.id,c.title,c.chapter,c.mastery,c.mastery_level,n.note,n.card,
                   (SELECT count(*) FROM learning_events e
                    WHERE e.course=c.course AND e.concept_id=c.id) event_count
               FROM sources s JOIN concepts c ON c.id=s.id
               LEFT JOIN concept_notes n ON n.concept_id=c.id
               WHERE c.course=? ORDER BY c.id=? DESC,c.id DESC""",
            (cid, course, for_model, course, cid),
        )
    ]
    own = lineage[0]
    inherited = lineage[1:]
    note = own["note"]
    if note is None and inherited:
        note = "\n\n".join(dict.fromkeys(row["note"] for row in inherited if row["note"]))
    messages = discussions.messages(db, course, cid, limit=limit, for_model=for_model)
    return dict(
        card=json.loads(own["card"]) if own["card"] else None,
        note=note or "",
        messages=[dict(role=m["role"], content=m["content"]) for m in messages],
        source_history=[
            {key: row[key] for key in ("id", "title", "chapter", "mastery", "mastery_level", "event_count")}
            for row in inherited
        ],
    )


def detail(db, data, node, selected=None, *, for_model=False):
    cid = node["id"]
    pool = verification.enrich(db, node["course"], [node])
    budget = providers.settings(data)["context_limit"]
    pages = [
        dict(r)
        for r in db.execute(
            """SELECT p.id,p.filename,p.num,coalesce(p.body,'') body,p.title,p.anchor
        FROM pages p JOIN concept_pages m ON p.id=m.page_id WHERE m.concept_id=? AND p.course=?
        AND NOT EXISTS (SELECT 1 FROM paper_sealed x WHERE x.page_id=p.id AND x.hidden)
        AND (?=0 OR NOT EXISTS (SELECT 1 FROM retired_files r WHERE r.id=p.file_id))
        ORDER BY m.position""",
            (cid, node["course"], node["active"]),
        )
    ]
    if selected is not None:
        if not isinstance(selected, list) or any(type(x) is not int for x in selected):
            raise ValueError("Select page ids")
        priority = set(selected)
        if priority.difference(p["id"] for p in pages):
            raise ValueError("Unrelated page")
        pages.sort(key=lambda p: p["id"] not in priority)
    truncated = False
    for p in pages:
        p["media"] = media.for_page(db, node["course"], p["id"])
        p["partial"] = len(p["body"]) > budget
        truncated |= p["partial"]
        p["body"] = p["body"][:budget]
        budget -= len(p["body"])
    pool.sanitize(db, pages)
    return dict(
        concept=node,
        legal_update=legal_freshness.legal_update(db, node["course"], cid),
        pages=pages,
        truncated=truncated,
        **saved_material(db, node["course"], cid, for_model=for_model),
        questions=questions(db, node["course"], cid),
    )


def dispatch(db, data, course, action, args):
    if action == "outline_undo":
        return outline.undo(db, course, args.get("undo_id"))
    if action == "placement":
        from . import learning_path

        return learning_path.place(db, course, args)
    if action == "priority_queue":
        return priority.build(db, course, args)
    if action == "archive":
        return dict(
            concepts=[
                dict(r)
                for r in db.execute(
                    """
             SELECT c.id,c.chapter,c.title FROM concepts c WHERE c.course=? AND NOT active
             AND (EXISTS(SELECT 1 FROM concept_notes WHERE concept_id=c.id)
              OR EXISTS(SELECT 1 FROM concept_messages WHERE concept_id=c.id)
              OR EXISTS(SELECT 1 FROM concept_lineage WHERE course=c.course AND source_concept_id=c.id)
              OR EXISTS(SELECT 1 FROM learning_state WHERE course=c.course AND concept_id=c.id))""",
                    (course,),
                )
            ]
        )
    node = topic(
        db, course, args["id"], not (action == "concept" and args.get("archived"))
    )
    cid = node["id"]
    if action in ("assess", "mastery"):
        field = "assessment" if action == "assess" else "mastery"
        level = args[field]
        if type(level) is not int or not 0 <= level <= (2 if action == "assess" else 3):
            raise ValueError("Invalid level")
        db.execute(f"UPDATE concepts SET {field}=? WHERE id=?", (level, cid))
        if action == "mastery":
            db.execute("UPDATE concepts SET mastery_level=NULL WHERE id=?", (cid,))
        else:
            db.execute("UPDATE concepts SET assessed=1 WHERE id=?", (cid,))
        return topic(db, course, cid)
    if action == "practice":
        mistakes, stars = drill_filters.parse(args)
        if stars and (node["stars"] or 1) < stars:
            raise LookupError("No matching concept")
        items = questions(
            db,
            course,
            cid,
            mistakes,
            mastery.flag(args, "cram_24h_mode"),
            timezone=args.get("timezone"),
            question_id=args.get("question_id"),
        )
        if not items:
            raise LookupError("No questions")
        return study(
            db,
            course,
            "practice",
            concept_id=cid,
            qids=[q["id"] for q in items],
            lang=args.get("lang"),
            timezone=args.get("timezone"),
        )
    if action == "note":
        from .cards import validate_card

        db.execute("INSERT OR IGNORE INTO concept_notes(concept_id) VALUES(?)", (cid,))
        if "note" in args:
            if not isinstance(args["note"], str) or len(args["note"]) > 30000:
                raise ValueError("Invalid note")
            db.execute(
                "UPDATE concept_notes SET note=? WHERE concept_id=?",
                (args["note"], cid),
            )
        if "card" in args:
            pages = detail(db, data, node)["pages"]
            card = validate_card(args["card"], pages)
            db.execute(
                "UPDATE concept_notes SET card=? WHERE concept_id=?",
                (json.dumps(card, ensure_ascii=False), cid),
            )
    return detail(db, data, node, args.get("pages"))


def conversation(section):
    """Keep a short excerpt of every card section and the most recent exchanges."""
    card = section["card"]
    if card:
        card = {k: v[:1000] for k, v in card.items() if k != "checks"} | {
            "checks": [
                {k: v[:160] for k, v in check.items()} for check in card["checks"]
            ]
        }
    history = []
    remaining = 6000
    for message in reversed(section["messages"][-12:]):
        if not remaining:
            break
        content = message["content"][-remaining:]
        remaining -= len(content)
        history.append(dict(role=message["role"], content=content))
    return dict(card=card, history=history[::-1])


def prepare(db, data, course, task, args):
    settings = db.execute(
        "SELECT template FROM courses WHERE name=?", (course,)
    ).fetchone()
    if not settings:
        raise LookupError("Unknown course")
    node = topic(db, course, args["id"])
    pages, _ = retrieval.recall(
        db,
        course,
        args.get("message", node["title"]),
        cid=node["id"],
        linked_only=task == "generate",
        selected=args.get("pages"),
        budget=providers.context_budget(data, task),
    )
    from . import study_settings

    pacing = study_settings.pacing(db, course, args.get("timezone"))
    pacing.pop("days_remaining", None)
    material = dict(
        intake=pacing,
        self_assessment=memory.self_assessment(db, course, node["id"]),
        concept_id=node["id"],
        topic=node["title"],
        chapter=node["chapter"],
        assessment=node["assessment"],
        template=settings["template"],
        pages=legal_freshness.teaching_sources(db, course, node["id"], pages),
        memory=memory.context(db, course, node["id"]),
        strategy=verification.teaching_context(db, node)["strategy"],
        error_profile=memory.error_profile(db, course, node["id"]),
    )
    if task == "generate":
        material["pages"] = [p for p in material["pages"] if not p.get("metadata_only")]
    if not material["pages"]:
        raise LookupError("No text")
    if task in ("rethink", "followup"):
        material.update(conversation(detail(db, data, node, for_model=True)))
    if task == "followup":
        material["message"] = required(args.get("message"))
    return material


def apply(db, data, course, task, args, material, text):
    from .cards import validate_card, validate_questions
    from .structured import parse

    pages = material["pages"]
    node = topic(db, course, args["id"])
    cid = node["id"]
    if task == "followup":
        db.execute("UPDATE concept_notes SET digest='' WHERE concept_id=?", (cid,))
        db.executemany(
            "INSERT INTO concept_messages(concept_id,role,content) VALUES(?,?,?)",
            [(cid, "user", material["message"]), (cid, "assistant", text)],
        )
    elif task == "generate":
        items = validate_questions(parse(text, list_key="questions")["questions"], pages)
        # A cache hit, retry or concurrent request may replay the same result.
        # Recheck ownership under the writer lock and leave originals intact.
        for q in items:
            values = dict(q, course=course, cid=cid, label=GENERATED)
            if not db.execute(
                """SELECT 1 FROM active_pages p JOIN concept_pages cp ON cp.page_id=p.id
                WHERE p.course=:course AND p.id=:page_id AND cp.concept_id=:cid""",
                values,
            ).fetchone():
                raise ValueError("Source page changed")
            db.execute(
                """INSERT INTO questions(course,concept_id,page_id,stem,answer,analysis,options,label)
                SELECT :course,:cid,:page_id,:stem,:answer,:analysis,:options,:label
                WHERE NOT EXISTS (
                    SELECT 1 FROM questions WHERE course=:course AND concept_id=:cid
                    AND page_id=:page_id AND stem=:stem AND label=:label AND parent IS NULL
                )""",
                values,
            )
    else:
        card = validate_card(parse(text), pages)
        db.execute(
            """INSERT INTO concept_notes(concept_id,card) VALUES(?,?)
            ON CONFLICT(concept_id) DO UPDATE SET card=excluded.card""",
            (cid, json.dumps(card, ensure_ascii=False)),
        )
    return detail(db, data, node, args.get("pages"))


def request(data, course, task, cancel, on_delta=None, **args):
    from .cards import INSTRUCTIONS

    if task == "merge":
        from .indexing import merge

        return merge(data, course, cancel, args)

    with closing(connect(data)) as db:
        db.execute("BEGIN")
        material = prepare(db, data, course, task, args)
        law_version = legal_freshness.fingerprint(db, course, material["concept_id"])
    method = material["strategy"]
    options = dict(
        instruction=INSTRUCTIONS[task] + "\n" + method["teaching"] + method["probe"]
        + "针对 error_profile 中的错因安排讲解。"
        + (legal_freshness.INSTRUCTION if law_version else ""),
        offline=bool(args.get("offline")),
    )
    if on_delta:
        options["on_delta"] = on_delta
    with teacher_context.capture():
        result = teacher_context.request(data, task, material, cancel, **options)
        result["context_manifest"] = teacher_context.manifest()
    if result["provider"] == "offline" or result.get("partial") or cancel.is_set():
        return result
    try:
        with closing(connect(data)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            sprint.guard(db, course, task, args)
            if law_version != legal_freshness.fingerprint(db, course, material["concept_id"]):
                raise ValueError("Syllabus or legal authority changed")
            if cancel.is_set():
                return dict(error="Cancelled")
            result["data"] = apply(
                db, data, course, task, args, material, result["text"]
            )
            if cancel.is_set():
                db.rollback()
                return dict(error="Cancelled")
            from .operations import begin_commit
            begin_commit()
    except (ValueError, TypeError, LookupError, AttributeError):
        result.update(error_code="schema_parse", raw_output=providers.safe_output(result["text"]))
        result["error"] = "生成内容不完整、引用无效或知识点已变更，请补全后重试。"
    return result
