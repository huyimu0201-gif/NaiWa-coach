"""Read a small, attributed path through the course DAG, never a proposed edge.

The normal graph remains cheap to prefetch. Only the trace view asks for page
quotes and question stems, and only a launch request computes a practice plan.
"""

import json
import re

from . import content_hygiene as hygiene
from . import conversation, drill_filters, engine, mastery, priority, rubric, source_refs

MAX_STEPS = 6
MAX_QUESTIONS = 6
_EQUATION = re.compile(r"[=＝≈∝∑∫]|\\(?:d?frac|sqrt|sum|int|approx|propto)\b")
_CONDITION = re.compile(
    r"(?:适用条件|适用范围|前提|限制|条件|假设|当且仅当|仅当|只适用于|只有|除非|须满足|"
    r"(?<![恰相适])当.{1,72}时|若.{1,72}[，,则]|"
    r"\b(?:condition[s]?|provided that|assumptions?|requires?|unless|when|only if|if)\b)",
    re.I,
)
# An exercise can share a page with its key. Never extract a key, rubric, or
# exercise row as a theorem. Read only the introductory material before it.
_STOP = re.compile(
    r"[？?]|参考答案|标准答案|答案[：:]|解析[：:]|题干|\b(?:answer|analysis|solution)\s*[:：]|"
    r"^(?:问题|练习|例题|答案|解答|解|答|[A-H]|Q\d*|answers?|analysis|solution|question)\s*[:：.、)]",
    re.I,
)
# One owner per question, even if a source page is attached to several topics.
# A shared page without a topic assignment cannot justify a diagnosis. The
# CROSS JOIN fixes the lookup order: by_page first, then the concept primary key.
# Otherwise SQLite can rescan the entire topic table for every question.
_OWNED = """(q.concept_id=cp.concept_id OR (q.concept_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM concept_pages m CROSS JOIN concepts c ON c.id=m.concept_id
    WHERE m.page_id=cp.page_id AND m.concept_id!=cp.concept_id
      AND c.active AND c.course=q.course
)))"""


def _path(nodes, topology, counts, target, via):
    """Find one supported path in O(V+E), even for a chain of diamonds."""
    deps, order = topology
    if type(target) is not int or target not in nodes:
        raise ValueError("Expected an active topic in this course")
    if via is not None and (type(via) is not int or via not in deps[target]):
        raise ValueError("Expected a direct prerequisite")
    previous, ranks = {}, {}
    for cid in order:
        parents = deps[cid]
        if via is not None and cid == target:
            parents = [via]
        parent = max(parents, key=ranks.get, default=None)
        previous[cid] = parent
        weak, depth, span = ranks.get(parent, (0, 0, 0))
        crossing = (
            parent is not None and nodes[parent]["chapter"] != nodes[cid]["chapter"]
        )
        ranks[cid] = (weak + int(cid in counts), depth + 1, span + int(crossing))
        if cid == target:
            break
    path = []
    while target is not None:
        path.append(target)
        target = previous[target]
    return path[::-1]


def mistake_topics(db, course):
    """Include legacy attempts without inventing a review log or L2 count."""
    where, params = drill_filters.questions(course, True, None)
    return [
        row[0]
        for row in db.execute(
            f"""SELECT c.id FROM active_questions q
            JOIN concept_pages cp ON cp.page_id=q.page_id
            JOIN concepts c ON c.id=cp.concept_id AND c.active AND c.course=q.course
            LEFT JOIN paper_items pi ON pi.question_id=q.id
            WHERE q.course=? AND q.parent IS NULL AND {_OWNED} {where}
            GROUP BY c.id
            ORDER BY max(pi.question_id IS NOT NULL) DESC, c.prereqs!='[]' DESC,max(q.id) DESC""",
            (course, *params),
        )
    ]


def _default_topic(nodes, counts, mistakes):
    for cid in mistakes:
        if cid in counts:
            return cid

    def rank(cid):
        return (
            max(counts.get(cid, {}).values(), default=0),
            nodes[cid]["prereqs"] != "[]",
            nodes[cid]["stars"] or 1,
        )

    return max(nodes, key=rank)


def _source(row, quote):
    return dict(page_id=row["page_id"], cite=engine.citation(row), quote=quote)


def _related_topic(db, course, nodes, target):
    """Reference a unique namesake in a different chapter, never score it as a miss.

    Unlinked papers often name a theorem explicitly. Require an exact phrase or
    the same printed formula. Never match by individual letters or topic words.
    """
    prompts = [
        text
        for (text,) in db.execute(
            f"""SELECT substr(q.stem,1,480) FROM active_questions q
                JOIN concept_pages cp ON cp.page_id=q.page_id
                WHERE q.course=? AND cp.concept_id=? AND q.parent IS NULL
                  AND q.label='' AND {_OWNED} ORDER BY q.id LIMIT 8""",
            (course, target),
        )
        if text
    ]
    name = nodes[target]["title"]
    key = rubric.math_key(name) if _EQUATION.search(name) else None
    if not (key or prompts):
        return None
    found = None
    for cid, row in nodes.items():
        title = row["title"].strip()
        if row["chapter"] == nodes[target]["chapter"] or not 4 <= len(title) <= 96:
            continue
        if (key and key == rubric.math_key(title)) or any(
            title in p
            and re.search(
                r"(?<![A-Za-z0-9_])" + re.escape(title) + r"(?![A-Za-z0-9_])", p
            )
            for p in prompts
        ):
            if found is not None:
                return None
            found = cid
    if found is None:
        return None
    # A retired chapter or sealed paper cannot supply a public reference.
    if db.execute(
        """SELECT 1 FROM concept_pages cp JOIN active_pages p ON p.id=cp.page_id
           WHERE cp.concept_id=? AND p.course=?
             AND NOT EXISTS(SELECT 1 FROM paper_sealed ps WHERE ps.page_id=p.id)
           LIMIT 1""",
        (found, course),
    ).fetchone():
        return found
    return None


def clues(db, course, cid, title, protected):
    """Pair a formula only with a condition on its own public page."""
    best, best_score = dict(formula=None, condition=None, core=None), 0
    fallback = None
    for page in db.execute(
        """SELECT p.id page_id,p.filename,p.num,p.title,p.anchor,p.body,p.ocr
           FROM concept_pages cp JOIN active_pages p ON p.id=cp.page_id
           WHERE cp.concept_id=? AND p.course=?
             AND NOT EXISTS(SELECT 1 FROM paper_sealed ps WHERE ps.page_id=p.id)
           ORDER BY cp.position,p.id""",
        (cid, course),
    ):
        if page["page_id"] in protected:
            continue
        filename = re.split(r"[/\\]", page["filename"])[-1]
        raw = "" if page["ocr"] else source_refs.public_body(page)
        body = hygiene.without_citations(hygiene.clean(raw, mark_headings=True), filename)
        has_text = any(not hygiene.empty_page(line) for line in body.splitlines())
        if fallback is None or fallback["quote"] == hygiene.EMPTY_PAGE and has_text:
            fallback = _source(page, hygiene.LOW_CONFIDENCE if has_text else hygiene.EMPTY_PAGE)
        if not has_text:
            continue
        page_matches = hygiene.matches_topic(page["title"], title)
        anchor = hygiene.without_citations(hygiene.clean(page["anchor"]), filename)
        # A symbolic formula can be the printed anchor of a page for this topic.
        formula = (
            _source(page, anchor)
            if hygiene.balanced(anchor) and (
                page_matches and hygiene.symbolic_formula(anchor)
                or hygiene.formula(anchor) and hygiene.matches_topic(anchor, title)
            )
            else None
        )
        condition = core = None
        formula_line = 0 if formula else -10
        pending_condition = None
        for number, line in enumerate(body.splitlines(), 1):
            if _STOP.search(line) or hygiene.kind(line) == "question":
                break
            for quote in hygiene.facts(line, titles=(title, page["title"])):
                if _CONDITION.search(quote):
                    named = hygiene.matches_topic(quote, title)
                    match = re.search(r"\$[^$]{2,160}\$", quote) if page_matches or named else None
                    if match and hygiene.formula(match[0]):
                        formula = _source(page, match[0])
                        formula_line = number
                    if named or page_matches and number - formula_line <= 1:
                        condition = _source(page, quote)
                    if page_matches:
                        pending_condition = (number, _source(page, quote))
                elif hygiene.formula(quote) and (
                    hygiene.matches_topic(quote, title)
                    or page_matches and hygiene.symbolic_formula(quote)
                ):
                    formula = _source(page, quote)
                    formula_line = number
                    condition = pending_condition[1] if pending_condition and number - pending_condition[0] <= 1 else None
                elif core is None and hygiene.matches_topic(quote, title):
                    core = _source(page, quote)
        score = 4 * bool(formula) + 2 * bool(condition) + bool(core)
        if score > best_score:
            best = dict(formula=formula, condition=condition, core=core)
            best_score = score
            if formula and condition:
                break
    if not best_score:
        best["core"] = fallback
    # Preserve the legacy three-field display shape. The corresponding source
    # reference is verified against the untouched page, not the display text.
    refs = {
        key: source_refs.bind(db, course, clue) if clue else None
        for key, clue in best.items()
    }
    return dict(best, references=refs)


def _questions(db, course, path, focus):
    """Rank misses, exam originals and other exercises separately.

    A miss can also be a past-paper problem. Keep one question identity. Never
    return student input, notes, keys, model feedback, or even a whole page.
    """
    if focus is not None and (type(focus) is not int or not 0 < focus < 2**63):
        raise ValueError("Invalid question_id")
    rows = db.execute(
        f"""WITH reviews AS (
            SELECT s.question_id, {drill_filters.RED} red,l.mistake_tag,l.attempt_id,
                   row_number() OVER (PARTITION BY s.question_id
                       ORDER BY l.review_time_ms DESC,l.event_order DESC,l.id DESC) seq
            FROM available_cards s JOIN review_logs l ON l.id={drill_filters.latest_review("s")}
            WHERE s.course=? AND s.question_id IS NOT NULL
        ), facts AS (
            SELECT q.id question_id,cp.concept_id,j.key position,q.page_id,
                   CASE WHEN q.label!='' THEN 'added'
                        WHEN pi.question_id IS NOT NULL THEN 'paper'
                        WHEN ft.tier='T0' THEN 't0' ELSE 'original' END kind,
                   pi.number,pi.points,
                   coalesce((({mastery.ORIGINAL}) AND tm.red_card),0)
                     OR coalesce(r.red,a.score<100 OR a.uncertain,0) AS missed,
                   CASE WHEN r.seq IS NULL OR r.attempt_id=a.id THEN a.score END score,
                   CASE WHEN r.seq IS NULL THEN a.mistake_tag ELSE r.mistake_tag END tag
            FROM json_each(?) j JOIN concept_pages cp ON cp.concept_id=j.value
            JOIN active_questions q ON q.page_id=cp.page_id
            JOIN pages p ON p.id=q.page_id AND p.course=q.course
            {mastery.JOIN}
            LEFT JOIN paper_items pi ON pi.question_id=q.id
            LEFT JOIN reviews r ON r.question_id=q.id AND r.seq=1
            LEFT JOIN attempts a ON a.id=(
                SELECT id FROM attempts WHERE course=q.course AND qid=q.id ORDER BY id DESC LIMIT 1)
            WHERE q.course=? AND q.parent IS NULL AND {_OWNED}
        ), ranked AS (
            SELECT *,row_number() OVER (PARTITION BY missed,kind
                ORDER BY question_id=? DESC,position DESC,points DESC,question_id) AS pos FROM facts
        )
        SELECT r.*,p.filename,p.num,substr(q.stem,1,320) stem
        FROM ranked r JOIN questions q ON q.id=r.question_id JOIN pages p ON p.id=r.page_id
        WHERE r.pos<=? ORDER BY position DESC,missed DESC,
             CASE kind WHEN 'paper' THEN 1 WHEN 't0' THEN 2 WHEN 'original' THEN 3 ELSE 4 END,pos""",
        (course, json.dumps(path), course, focus, MAX_QUESTIONS),
    )
    return [
        dict(
            _source(r, r["stem"] or ""),
            question_id=r["question_id"],
            concept_id=r["concept_id"],
            kind=r["kind"],
            number=r["number"],
            points=r["points"],
            missed=bool(r["missed"]),
            score=r["score"],
            tag=r["tag"] if r["missed"] else None,
        )
        for r in rows
    ]


def _plan(db, course, args, path):
    from .sprint import guard

    guard(db, course, "priority_queue", args)
    mode = args["plan"]
    if mode not in ("repair", "rescue", "minimum", "retry"):
        raise ValueError("Invalid trace plan")
    work = priority.ranked(
        db,
        course,
        include_topics=True,
        timezone=args.get("timezone"),
        cram=mastery.flag(args, "cram_24h_mode"),
    )
    owners = dict(
        db.execute(
            f"""SELECT q.id,j.value FROM json_each(?) j
                JOIN concept_pages cp ON cp.concept_id=j.value
                JOIN active_questions q ON q.page_id=cp.page_id
                WHERE q.course=? AND q.parent IS NULL AND {_OWNED}""",
            (json.dumps(path), course),
        )
    )
    members = set(path)
    tasks = [
        task
        for task in work
        if task.concept_id in members
        and (
            task.question_id is None or owners.get(task.question_id) == task.concept_id
        )
    ]
    if mode == "retry":
        tasks = [priority.target(tasks, args.get("question_id"))]
    if mode in priority.ENERGY:
        return priority._pack(tasks, priority.ENERGY[mode])
    # Take the best available question per step, from prerequisite to target.
    # A spacing block or a pending final still wins over an explicit selection.
    ready = {}
    for task in tasks:
        if not task.ready_at and task.band != priority.HELD_FOR_FINALS:
            ready.setdefault(task.concept_id, task.public(task.minutes))
    queue = [ready[cid] for cid in path if cid in ready]
    return dict(queue=queue, planned_minutes=sum(t["minutes"] for t in queue))


def trace(db, course, args, scope_id, rows, topology, counts, mistakes):
    if "scope_id" in args and args["scope_id"] != scope_id:
        raise LookupError("Course replaced")
    nodes = {row["id"]: row for row in rows}
    if "concept_id" in args:
        target = args["concept_id"]
    elif not nodes:
        return dict(scope_id=scope_id, steps=[], questions=[], omitted=0, path=[], weak_ids=[])
    else:
        target = _default_topic(nodes, counts, mistakes)
    chain = _path(nodes, topology, counts, target, args.get("via"))
    related = _related_topic(db, course, nodes, target) if len(chain) == 1 else None
    if related is not None:
        chain.insert(0, related)
    basis = dict(
        scope_id=scope_id, concept_id=target, path=chain,
        weak_ids=[cid for cid in chain if cid in counts],
        signals={str(cid): counts[cid] for cid in chain if cid in counts},
    )
    if "plan" in args:
        return dict(basis, **_plan(db, course, args, chain))
    # Collapse only the expensive visible cards. The plan, retry lookup and
    # missed-exercise evidence always use the entire prerequisite path.
    path = chain if len(chain) <= MAX_STEPS else [chain[0], *chain[1 - MAX_STEPS :]]
    from .verification import Pool

    pool = Pool(db, course)
    questions = _questions(db, course, chain, args.get("question_id"))
    visible = []
    for item in questions:
        qid = item["question_id"]
        if qid in pool.held:
            continue
        if qid in pool.rejected:
            # A legacy grade may link here. Preserve its identity and score
            # without ever presenting the broken extraction as an exercise.
            if qid != args.get("question_id") or item["score"] is None:
                continue
            item["quote"] = ""
        visible.append(source_refs.bind(db, course, item, pool=pool))
    summary = conversation.summaries(db, course, scope_id, target)
    return dict(
        basis,
        **summary.get(target, conversation.empty(scope_id, target)),
        related=related is not None,
        omitted=len(chain) - len(path),
        steps=[
            dict(id=cid, **clues(db, course, cid, nodes[cid]["title"], pool.pages | pool.invalid_pages))
            for cid in path
        ],
        questions=visible,
    )
