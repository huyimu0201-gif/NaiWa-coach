"""Source-grounded micro-lessons. Tutor storage is shared with the problem lab.

Only teacher prose crosses the streaming boundary. The local state machine owns
the checkpoint, private reference, validated rubric and progress transaction.
"""

import json
import re
from collections import OrderedDict
from hashlib import sha256
from itertools import chain
from threading import Lock

from . import (
    adaptive_checks as adaptive,
    classroom,
    conversation,
    engine,
    learn,
    learning_evidence,
    legal_freshness,
    mastery,
    material_tier,
    memory,
    mistake_recall,
    operations,
    providers,
    question_quality,
    retrieval,
    scoring_card,
    source_refs,
    sprint,
    study_cards,
    study_settings,
    teacher_context,
    verification,
)

SECTIONS = ("直觉与定义", "推理与例题", "辨析与迁移")
GUIDES = (
    "辨明核心概念、必要条件和例外，选择适合本学科的切入点。",
    "按学生的基础展示推理或应用，必要时示范一道不同于抽查的例题。",
    "辨析常见混淆，帮助学生判断何时、怎样迁移。",
)
VOICE = """你是这位学生的私人老师。以学生当前的问题为先，衔接已有讨论，直接回应，不必重讲整节。
intake 仅用于理解基础、目标和关注点。仅在学生问计划时讨论考期。不要输出内部编号、检索代号或诊断日志。
根据最新时间和学生的临时要求调整优先级、详略、举例和讲解结构。
参考 error_profile、recent_mistakes 和 remediation，针对性补足卡点。学生能独立完成时，逐步撤去提示。可在讲解中穿插理解确认，
允许学生随时改变方向。正式抽查和独立核验另行进行，不替学生提交、泄露待答题的答案或判分。
原文事实旁逐字复制 sources 中的 cite。用 🟡 标出模型推断、自拟例子和课外补充。
区分现行法条更新和本地教材。资料未覆盖时说明缺口，不编造出处。公式用 $...$，按 language 回复。"""
FOLLOWUPS = {"ask", "simplify", "example"}
FOLLOWUP_VOICE = """结合最近对话和已有 intake，只回应这次追问，讲清即止；不要重复提考试倒计时或寒暄。按 language 回复。
不替学生完成待答抽查，不透露答案。引用原文逐字保留 cite，自拟例子或补充标 🟡，缺少依据时说明。"""
FIRST_INTAKE = "先直接讲解。如确有必要，结尾可用一句话询问尚缺的基础或时间安排，不要求学生回答。"
NO_INTAKE = "不要主动询问学习基础、目标或时间安排，也不要重复提醒距离考试还有几天，直接讲当前内容。"
DEPTH = {
    "deep": "起点建议：从基础术语和关键推理入手。",
    "standard": "起点建议：串起已知和结论，解释应用。",
    "brief": "起点建议：聚焦容易混淆的差别。",
}
INTENTS = {
    "ask": "停在本段，直接解答学生刚刚的困惑，引用资料指出是哪一步，别替他完成抽查。",
    "simplify": "从学生卡住的地方换一种易懂的说法，保留准确的学科术语。",
    "example": "直接给一个不同于抽查和前例的具体例子，点明它如何说明当前知识点。",
    "expand": "按学生要求，展开解释每个关键词、条件和推理步骤，指出依据。",
    "hint": "仅针对学生的卡点给一个小提示，把决定性的一步留给学生，切勿泄露答案。第二次指出具体错因和纠正方法。",
    "feedback": "学生已答对。结合这次作答和此前错因，点明为什么成立和最易混淆的一点，两三句话即可。",
}

# Keep keys/solutions out of the model payload, even on mixed question pages.
_PRIVATE = re.compile(
    r"^\s*(?:\||(?:参考)?答案|解析|解答|[A-H][.、]|answer|analysis|Q[:：]|A[:：]|#+|锚点[:：]|anchor[:：])"
    r"|(?:参考答案|答案|解析|answer|analysis)\s*[:：]",
    re.I,
)


def _excerpts(db, node, budget, pool):
    from . import content_hygiene as hygiene

    rows = db.execute(
        """SELECT p.id,p.filename,p.file_id,p.num,p.title,p.anchor,p.body,
          coalesce(t.tier,'T1') tier,
          row_number() OVER (PARTITION BY p.file_id ORDER BY m.position,p.id) AS within_file,
          EXISTS(SELECT 1 FROM active_questions q WHERE q.page_id=p.id AND q.label='' AND q.parent IS NULL) AS has_items
        FROM concept_pages m CROSS JOIN active_pages p ON p.id=m.page_id
        LEFT JOIN file_tiers t ON t.file_id=p.file_id
        WHERE m.concept_id=? AND p.course=? AND length(trim(p.body))>0 AND NOT coalesce(p.ocr,0)
          AND NOT EXISTS(SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)
        ORDER BY within_file,has_items,tier,m.position,p.id""",
        (node["id"], node["course"]),
    )
    terms = retrieval._terms(node["title"])
    candidates = []
    for row in rows:
        body = row["body"]
        if hygiene.page_state(body) == "empty":
            continue
        prompts = []
        if row["has_items"]:
            # A paper page can contribute questions to several topics. Only
            # the pre-question lecture and this topic's public stems belong
            # in a classroom. Never pass through the rest of the page.
            items = db.execute(
                """SELECT id,stem,concept_id FROM active_questions
                   WHERE page_id=? AND course=? AND label='' AND parent IS NULL ORDER BY id""",
                (row["id"], node["course"]),
            )
            first = next(items, None)
            if first is None:
                continue
            stem = first["stem"]
            body = body.partition(stem)[0] if stem and stem in body else ""
            body = re.sub(
                r"(?:Q(?:uestion)?\s*[:：]|\d+[.、])\s*$", "", body, flags=re.I
            )
            for item in chain((first,), items):
                if item["id"] in pool.held or item["id"] in pool.rejected:
                    continue
                if item["concept_id"] in (None, node["id"]):
                    prompt = material_tier.public_text(item["stem"])
                    if prompt:
                        prompts.append(prompt[:400])
                if len(prompts) == 3:
                    break
        if row["id"] in pool.pages:
            body = ""
        facts = [
            s.strip()
            for s in material_tier.public_text(body).splitlines()
            if s.strip() and not _PRIVATE.search(s)
        ]
        anchor = (row["anchor"] or "").strip()
        if (
            anchor
            and row["id"] not in pool.pages
            and anchor != row["title"]
            and (hygiene.OCR_LABEL not in row["body"] or anchor in body.partition(hygiene.OCR_LABEL)[0])
            and (not row["has_items"] or anchor in body or anchor == node["title"])
            and not _PRIVATE.search(anchor)
            and anchor not in facts
        ):
            facts.insert(0, anchor)
        body_evidence = list(hygiene.topic_facts(
            "\n".join(facts), node["title"], filename=re.split(r"[/\\]", row["filename"])[-1],
        ))[:5]
        facts.extend("题干：" + " ".join(prompt.split()) for prompt in prompts)
        if not facts:
            continue
        text = "\n".join(facts)
        candidates.append((row, text, body_evidence))
    # A long slide deck must not consume the budget before a statute or note.
    seen, sources, files = set(), [], set()
    clipped = False
    for pass_no in (0, 1):
        for row, text, body_evidence in candidates:
            if not pass_no and row["file_id"] in files:
                continue
            if len(sources) == 8 or budget <= 0 or text in seen:
                continue
            files.add(row["file_id"])
            seen.add(text)
            width = min(
                budget,
                max(180, budget // max(1, min(len(candidates), 4) - len(sources))),
            )
            quote = retrieval.window(text, terms, width).strip()[:width]
            clipped |= len(quote) < len(text)
            source = source_refs.bind(
                db, node["course"], dict(page_id=row["id"], cite=engine.citation(row),
                                         tier=row["tier"], quote=quote), pool=pool
            )
            # Legacy handouts combine non-contiguous evidence. Each constituent
            # has its own span. Never claim one contiguous span for the join.
            if not source["verified"]:
                parts = source_refs.handout_parts(db, node["course"], row["id"], quote, pool=pool)
                source["references"] = [p for p in parts if p["verified"]]
            sources.append(dict(source, body_evidence=body_evidence))
            budget -= len(quote)
    return sources, clipped or len(sources) < len(candidates)


def _bank(db, node, pool, *, used=()):
    from .ingest import OCR_LABEL

    rows = db.execute(
        """SELECT q.*,p.filename,p.num,p.anchor,pi.number,
          EXISTS(SELECT 1 FROM attempts a WHERE a.course=q.course AND a.qid=q.id AND a.score<100) missed
        FROM concept_pages m CROSS JOIN active_pages p ON p.id=m.page_id
        CROSS JOIN questions q ON q.page_id=p.id AND q.course=p.course
        LEFT JOIN paper_items pi ON pi.question_id=q.id
        WHERE m.concept_id=? AND p.course=? AND q.parent IS NULL
          AND EXISTS(SELECT 1 FROM active_questions a WHERE a.id=q.id AND a.course=q.course)
          AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
          AND length(trim(q.stem))>0 AND q.label NOT IN (?,?)
          AND NOT coalesce(p.ocr,0)
          AND NOT EXISTS(SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)
        ORDER BY missed DESC,(pi.number IS NOT NULL) DESC,(q.label='') DESC,q.frequency DESC,q.id""",
        (node["id"], node["course"], engine.GENERATED, engine.ADAPTED),
    )
    checks, seen = [], set()
    for row in rows:
        fingerprint = verification.fingerprint(row["stem"])
        if (
            row["id"] in pool.held
            or row["id"] in pool.rejected
            or not question_quality.valid(row)
            or row["label"] == OCR_LABEL
            or fingerprint in pool.conflicts
            or fingerprint in pool.ambiguous
            or (
                row["concept_id"] is None
                and engine.norm(node["title"])
                not in engine.norm(
                    " ".join([row["anchor"] or "", row["stem"], row["analysis"] or ""])
                )
            )
        ):
            continue
        key = engine.norm(row["stem"] + row["options"])
        if key in seen:
            continue
        if not engine.reference(row)[0].strip():
            continue
        seen.add(key)
        # Count the whole pool, but materialize only the next unused checks.
        if row["id"] in used or len(checks) >= len(SECTIONS):
            continue
        checks.append(
            dict(
                question_id=row["id"],
                stem=row["stem"],
                options=row["options"] or "",
                key_digest=_key_digest(row),
                kind="paper" if row["number"] is not None else "bank",
                source=_exercise_source(db, node["course"], row["page_id"], row["stem"], pool=pool),
                page_id=row["page_id"],
                cite=engine.citation(row),
            )
        )
    return checks, len(seen)


def _exercise_source(db, course, pid, quote, *, pool=None):
    ref = source_refs.bind(db, course, dict(page_id=pid, quote=quote), pool=pool)
    return _exercise_locator(ref)


def _exercise_locator(ref):
    # Never put the hidden key or supporting sentence in the public check.
    fields = ("file_id", "page_id", "source_revision", "span", "verified", "match", "filename", "num")
    return {k: ref[k] for k in fields if k in ref}


def _key_digest(row):
    return sha256(
        json.dumps([engine.reference(row)[0], row["analysis"]]).encode()
    ).hexdigest()


def _source_digest(db, course, node, lesson):
    # Replacing a page in place must invalidate the associated rubric too.
    rows = db.execute(
        """SELECT filename,num,title,anchor,body,coalesce(ocr,0) FROM active_pages
           WHERE course=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id""",
        (course, json.dumps(lesson["pages"])),
    )
    values = [tuple(r) if lesson.get("digest_version") == 2 else tuple(r)[:-1] for r in rows]
    if not lesson.get("full_digest"):
        values = [(*r[:-1], r[-1][:6000] if r[-1] else r[-1]) for r in values]
    return sha256(json.dumps([node["title"], *values]).encode()).hexdigest()


def _inventory(db, course):
    return [dict(file_id=row[0]) for row in db.execute(
        """SELECT DISTINCT file_id FROM active_pages WHERE course=?
           AND file_id IS NOT NULL ORDER BY file_id""", (course,),
    )]


def _changes(db, course, lesson):
    current = {f["file_id"] for f in _inventory(db, course)}
    original = {f["file_id"] for f in lesson.get("inventory", ())}
    known = "inventory" in lesson
    return dict(baseline_known=known, added_file_ids=sorted(current - original) if known else [],
                removed_file_ids=sorted(original - current) if known else [])


def _plan(db, data, course, args, *, pool=None):
    node = learn.topic(db, course, args["id"])
    mode = study_settings.get(db, course)["study_mode"]
    count = 1 if mode == "cram" else len(SECTIONS)
    # Changing the remote context budget must never shorten the local lesson.
    pool = pool or verification.teaching_pool(db, course)
    source_budget = max(8_000, providers.context_budget(data, "tutor_live") * 2 // 3)
    sources, truncated = _excerpts(db, node, source_budget, pool)
    legal = legal_freshness.fingerprint(db, course, node["id"])
    sources = legal_freshness.teaching_sources(db, course, node["id"], sources)
    for src in sources:
        if src.get("legal_update"):
            src.update(span=None, verified=False, match="unverified", references=[], body_evidence=[])
    checks, size = ([], 0) if legal else _bank(db, node, pool)
    checks = checks[:count]
    if not sources and checks:
        c = checks[0]
        sources.append(source_refs.bind(db, course,
            dict(page_id=c["page_id"], cite=c["cite"], tier="T1", quote=c["stem"][:600], body_evidence=[]),
            pool=pool,
        ))
    if not sources:
        # The desktop reader can show the existing, sanitized concept preview
        # even for a scan or a question with no usable teaching text.
        if args.get("allow_read_only") is True:
            return None
        raise LookupError("No source text")
    if len(checks) < count:
        checks.extend(adaptive.local_checks(sources, node["title"], count - len(checks)))
    while len(checks) < count:
        checks.append(adaptive.reading(sources[len(checks) % len(sources)]))
    for item in checks:
        if "source" not in item:
            quote = item.get("explanation") or next(
                src["quote"] for src in sources if src["page_id"] == item["page_id"]
            )
            item["source"] = _exercise_source(db, course, item["page_id"], quote, pool=pool)
    checks = [adaptive.bind(item, node["id"], i) for i, item in enumerate(checks, 1)]
    lesson = dict(
        flow="live",
        full_digest=True,
        digest_version=2,
        inventory=_inventory(db, course),
        attempt=0,
        study_mode=mode,
        language=args.get("lang", "zh"),
        legal_version=legal,
        strategy=verification.strategy(
            dict(node, knowledge_type=pool.types.get(node["id"])), sources[0]["quote"]
        ),
        pages=list(dict.fromkeys(s["page_id"] for s in sources + checks)),
        sources=sources,
        checks=checks,
        bank_size=size,
        phase="check",
        skipped=[],
        attempts=0,
        truncated=truncated,
        seen_solution=False,
    )

    lesson["source_digest"] = _source_digest(db, course, node, lesson)
    return lesson


def _upgrade(db, course, session, lesson, turns):
    """Keep old progress, replacing arbitrary pre-6.3.1 blanks before display."""
    cid = session["concept_id"]
    if lesson.get("retest") and not db.execute(
        """SELECT 1 FROM verification_trials WHERE token=? AND course=? AND concept_id=?
           AND outcome IS NULL""", (lesson["retest"]["token"], course, cid)
    ).fetchone():
        lesson.pop("retest")
    if "source_digest" not in lesson:
        node = learn.topic(db, course, cid)
        lesson["source_digest"] = _source_digest(db, course, node, lesson)
        valid = iter(adaptive.local_checks(lesson["sources"], node["title"], 3))
        for i, item in enumerate(lesson["checks"], 1):
            if item["kind"] == "recall":
                item = next(valid, adaptive.reading(lesson["sources"][0]))
                if session["current_step"] == i:
                    lesson.update(attempts=0, seen_solution=False)
                    session["hint_tier"] = 0
            item["check_id"] = f"legacy-{session['id']}-{i}"
            item.update(concept_id=cid, step=i)
            lesson["checks"][i - 1] = item
    for src in lesson["sources"]:
        if "verified" not in src:
            src.update(source_refs.bind(db, course, src))
    for check in lesson["checks"]:
        ref = check.get("source")
        if ref and "match" not in ref:
            check["source"] = _exercise_locator(source_refs.bind(db, course, ref))
    for turn in turns:
        if "check_id" not in turn["meta"]:
            item = _current(lesson, turn["step"])
            if item.get("question_id") or turn["kind"] == "teach":
                turn["meta"]["check_id"] = item["check_id"]
            elif turn["kind"] in ("hint", "reveal", "student_reply"):
                # Preserve the monotonic cursor without exposing obsolete solutions.
                turn.update(content="", meta={"phase": "retired"})


def _context(db, course, session, lesson, args):
    from . import learning_path

    cid = session["concept_id"]
    if (lesson.get("study_mode", "deep") != study_settings.get(db, course)["study_mode"]
            or lesson.get("legal_version", "") != legal_freshness.fingerprint(db, course, cid)):
        raise LookupError("Lesson settings changed")
    node = learn.topic(db, course, cid)
    count = db.execute(
        """SELECT count(*) FROM concept_pages m JOIN active_pages p ON p.id=m.page_id
           WHERE p.course=? AND m.concept_id=? AND p.id IN (SELECT value FROM json_each(?))""",
        (course, cid, json.dumps(lesson["pages"])),
    ).fetchone()[0]
    if (
        count != len(lesson["pages"])
        or _source_digest(db, course, node, lesson) != lesson["source_digest"]
    ):
        raise LookupError("Lesson sources changed")
    for item in lesson["checks"]:
        if item.get("question_id"):
            _reference(db, course, cid, item)
    depth = learning_path.depth(db, course, cid, timezone=args.get("timezone"))
    return node, depth


def _current(lesson, step):
    return lesson["checks"][step - 1]


def _used_bank(lesson):
    return set(lesson.get("retired_question_ids", ())).union(
        c["question_id"] for c in lesson["checks"] if c.get("question_id")
    )


def _sections(lesson):
    return (scoring_card.SECTION,) if lesson.get("study_mode") == "cram" else SECTIONS


def public(db, course, session, lesson, turns, timezone=None, *, pool=None):
    _upgrade(db, course, session, lesson, turns)
    node, depth = _context(db, course, session, lesson, {"timezone": timezone})
    if any("body_evidence" not in src for src in lesson["sources"]):
        # Old sessions persisted the rendered offline handout. Rebuild it for
        # display without modifying the transcript or grading state.
        for turn in turns:
            if turn["kind"] == "teach" and turn["meta"].get("provider") == "offline":
                turn["content"] = _handout(node, lesson, turn["step"], "teach", "")
    state = learning_evidence.states(db, course).get(
        node["id"], learning_evidence.EMPTY_STATE
    )
    step = session["current_step"]
    check = _current(lesson, step)
    remaining = max(0, lesson["bank_size"] - len(_used_bank(lesson)))
    mode = db.execute(
        "SELECT coach_mode FROM courses WHERE name=?", (course,)
    ).fetchone()[0]
    recall = None
    if mistake_recall.at_boundary(lesson, turns):
        recall = mistake_recall.pending(db, course, node["id"], lesson, state)
    completed = lesson["phase"] == "complete"
    scope = study_cards.scope(db, course)
    citations = conversation.Citations(db, course, pool=pool)
    pages = citations.pages(lesson["sources"], handout=True)
    for turn in turns:
        if turn["role"] == "assistant":
            turn["meta"].setdefault("context_manifest", None)
            citations.turn(turn["meta"])
    latest = turns[-1]["meta"].get("context_manifest") if turns else None
    return dict(
        flow="live",
        scope_id=scope,
        conversation_id=f"{scope}:{node['id']}",
        progression=classroom.order(db, course, node["id"]),
        source_changes=_changes(db, course, lesson),
        context_manifest=latest,
        session=session,
        turns=turns,
        step_name=_sections(lesson)[step - 1],
        pages=lesson["pages"],
        truncated=lesson["truncated"],
        coach_mode=mode,
        practice_unlocked=mode == "free" or session["status"] == "completed",
        live=dict(
            strategy={
                k: v
                for k, v in (
                    lesson.get("strategy") or verification.strategy(node)
                ).items()
                if k != "probe"
            },
            **state,
            phase=lesson["phase"],
            depth=depth,
            study_mode=lesson.get("study_mode", "deep"),
            intake=study_settings.get(db, course)["intake"],
            feedback=study_settings.latest(db, course, node["id"]),
            sections=_sections(lesson)[: len(lesson["checks"])],
            skipped=lesson["skipped"],
            bank_size=lesson["bank_size"],
            bank_remaining=remaining,
            can_draw_bank=remaining > 0,
            sources=pages,
            citation_groups=conversation.citation_groups(pages),
            check=adaptive.public(check),
            attempt=lesson.get("attempt", 0),
            retest=lesson.get("retest"),
            practice_only=not lesson["bank_size"],
            can_generate=lesson["phase"] == "check",
            recall=None if completed else recall,
            **({"exit_recall": recall} if completed and recall else {}),
            pending_teach=bool(lesson.get("pending_teach")),
            can_reveal=lesson["phase"] == "check"
            and (mode == "free" or session["hint_tier"] >= 2)
            and check["kind"] != "reading"
            and not lesson["seen_solution"],
        ),
    )


def _reference(db, course, cid, check):
    if "question_id" not in check:
        return None, check.get("answer", "")
    q = db.execute(
        """SELECT q.*,p.filename,p.num,p.anchor FROM active_questions q
        JOIN active_pages p ON p.id=q.page_id JOIN concept_pages m ON m.page_id=p.id
        WHERE q.id=? AND q.course=? AND p.id=? AND m.concept_id=?
          AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)""",
        (check["question_id"], course, check["page_id"], cid),
    ).fetchone()
    if (
        not q
        or not question_quality.valid(q)
        or q["stem"] != check["stem"]
        or (q["options"] or "") != check["options"]
        or ("key_digest" in check and check["key_digest"] != _key_digest(q))
    ):
        raise LookupError("Question changed")
    return q, engine.reference(q)[0]


def _handout(node, lesson, step, intent, message):
    label = "Offline handout" if lesson.get("language") == "en" else "本地离线讲义"
    return f"**{label}**\n\n" + _local_text(node, lesson, step, intent, message)


def _local_text(node, lesson, step, intent, message):
    from . import content_hygiene as hygiene

    sources = lesson["sources"]
    english = lesson.get("language") == "en"
    if intent == "ask":
        if not sources or lesson.get("no_match"):
            return ("No verified passage was found. Please check the original."
                    if english else "没有找到可核对的原句。这一问暂时没有课内依据。")
        source = sources[0]
        label = ("Source passage" if english else "原文摘录") if source.get("match") == "exact" else (
            "Related passage, please verify" if english else "相关原文，仍需核对"
        )
        return f"**{label}** · {source['cite']}\n\n{source['quote']}"
    if lesson.get("study_mode") == "cram" and intent == "teach":
        return scoring_card.handout(node, sources, lang=lesson.get("language", "zh"))
    clean_sources = [
        dict(src, points=points)
        for src in sources
        if (points := hygiene.source_facts(src, node["title"]))
    ]
    if not clean_sources:
        return hygiene.source_note(sources, english=lesson.get("language") == "en")
    second = clean_sources[step % len(clean_sources)]
    source = clean_sources[(step - 1) % len(clean_sources)]
    parts = source["points"]
    rule = parts[0]
    lines = [f"**{node['title']}** · {source['cite']}"]
    if english:
        lines.extend(["**Source passage**", *parts[:5]])
        if any("=" in p for p in parts):
            lines.append("Check the variable definitions, units and conditions in the source before substituting.")
        return "\n\n".join(lines)
    if intent in ("simplify", "example") and second != source:
        lines.append(
            f"换一处资料来看这条规则。{second['points'][0]} {second['cite']}"
        )
    product = re.fullmatch(
        r"(.{1,24}?)\s*[=＝]\s*([a-zA-Z])\s*[×*·]\s*([a-zA-Z])", rule
    )
    if product and product[1].strip() == "S" and re.search(
        r"面积|矩形|方格|排数|单位格", node["title"] + " ".join(s["quote"] for s in sources)
    ):
        target, a, b = product.groups()
        n, m = (5, 2) if intent == "example" else (3, 5) if step == 2 else (2, 4)
        if intent == "simplify":
            n, m = 3, 2
            lines.append(
                f"想象桌上有 {n} 个托盘，每个放 {m} 颗糖。挨个数是 {m} + {m} + {m}，把每盘的糖排成一行，就是下面的方格。"
            )
        elif step == 3:
            n, m = 4, 5
            lines.append(
                f"比较两种算法。{a} + {b} 只数到了两条边。{a} × {b} 把每一排都算进来，覆盖了整个长方形。"
            )
        elif step == 2:
            lines.append(
                f"看到「每排」和「一共」，先问每排是否一样多。按排数分组，原式 {rule} 里的 {a} 表示组数，{b} 表示一组的数量。"
            )
        else:
            lines.append(
                f"把 {a} 当作排数，{b} 当作每排的格数。每排一样长，就能用乘法一次数完。原式是 {rule}。"
            )
        lines.append(
            f"🟡 **换个数字试算**　{n} 排，每排 {m} 格。先把每排的 {m} 加起来，"
            f"也就是 {target} = {n} × {m} = {n * m}。若每排格数不同，就不能直接套这个乘式。"
        )
    elif product:
        lines.append("**原文摘录**\n" + "\n".join(parts[:5]))
        lines.append("先找出乘法两边的量，再对照原页确认变量定义、单位和适用条件。")
    elif len(parts) >= 2:
        lines.append("**原页要点**\n" + "\n".join(f"- {p}" for p in parts[:5]))
        if step == 3 or intent == "simplify":
            lines.append(
                f"对照阅读时，把「{parts[0][:70]}」和「{parts[1][:70]}」分开标注，分别找出文中对应的条件。"
            )
    else:
        lines.append("**原文摘录**\n> " + rule)
    if second != source and intent not in ("simplify", "example"):
        lines.append(f"**关联原文**　{second['points'][0]} {second['cite']}")
    return "\n\n".join(lines)


def _hint(check, q, attempt, message):
    if hints := check.get("hints"):
        if len(hints) >= attempt and hints[attempt - 1]:
            return hints[attempt - 1]
        return adaptive.concept_clue(check, check.get("answer", ""), attempt, check.get("evidence", ""))
    if q is None:
        return adaptive.concept_clue(check, check.get("answer", ""), attempt)
    if calc := engine.arithmetic(q["stem"]):
        a, op, b = calc[0].groups()
        if op in ("×", "*"):
            if attempt > 1:
                return f"换个方向验算。把你得到的总数平均分成 {a} 排，看看每排能否刚好有 {b} 个。若有余数，重新检查连加的次数。"
            return f"把 {a} 看作排数，每排 {b} 个。试试把 {b} 连加 {a} 次，再核对总数。"
        if attempt == 1:
            return f"先读运算符「{op}」，再看 {a} 和 {b} 的先后次序。"
        inverse = {"+": "减去", "-": "加上", "−": "加上"}.get(op, "乘以")
        return f"试着用逆运算检验。把所得结果{inverse} {b}，应该还能得到 {a}。"
    if q["options"]:
        if attempt > 1:
            return f"先把选项代回题干，找一处与原文冲突的条件。特别留意范围词和否定词。{check['cite']}"
        return f"圈出题干「{q['stem'][:75]}」里的限定词，逐项排除不符合条件的选项。"
    return adaptive.concept_clue(check, engine.reference(q)[0], attempt, q["analysis"] or "")


def _student_context(db, node, args):
    course = node["course"]
    rating = memory.self_assessment(db, course, node["id"])
    tag = args.get("mistake_tag") or (rating or {}).get("mistake_tag")
    intake = study_settings.pacing(db, course, args.get("timezone"))
    if not _planning(args.get("message", "")):
        intake.pop("days_remaining", None)
        if args.get("intent") != "teach" or "scope_id" in args:
            intake.pop("exam", None)
    return dict(
        intake=intake,
        self_assessment=rating,
        mistake_tag=tag,
        remediation=study_settings.remediation(tag),
    )


def _planning(message):
    return bool(re.search(r"复习计划|安排|倒计时|考试时间|考期|剩几天|还有几天|schedule|exam date|study plan", message or "", re.I))


def _ground(db, course, lesson, message, args, anchor):
    """Only the evidence for this request changes. Keep the original check and rubric."""
    selected = anchor.get("selection", {})
    pinned = selected.get("page_id")
    page_id, file_id = args.get("page_id"), args.get("file_id")
    if pinned and ((page_id and pinned != page_id) or (file_id and selected["file_id"] != file_id)):
        raise ValueError("Conflicting selection and source scope")
    hits = source_refs.lookup(db, course, message, page_id=page_id, file_id=file_id)
    if pinned:
        hits = [selected, *hits]
    sources = []
    restricted = page_id is not None or file_id is not None
    for source in [*hits, *([] if restricted else lesson["sources"])]:
        if not any(s["page_id"] == source["page_id"] for s in sources):
            sources.append(source)
    cid = lesson["checks"][0]["concept_id"]
    sources = legal_freshness.teaching_sources(db, course, cid, sources)
    for source in sources:
        if source.get("legal_update"):
            source.update(span=None, verified=False, match="unverified", references=[])
    return lesson | dict(sources=sources, no_match=not hits, anchor=anchor)


def _citations(sources):
    # Persist the precise evidence sent, grouping only in the public projection.
    return list(retrieval.passages(sources))


def _material(db, node, depth, lesson, step, previous, intent, message, args):
    check = _current(lesson, step)
    parent = lesson.get("anchor", {}).get("parent_turn_id")
    material = dict(
        **_student_context(db, node, args),
        topic=node["title"],
        study_mode=lesson.get("study_mode", "deep"),
        depth=depth,
        sources=_citations(lesson["sources"]),
        memory=memory.context(db, node["course"], node["id"]),
        recent_mistakes=memory.recent_mistakes(db, node, lesson, followup=intent in FOLLOWUPS),
        **lesson.get("anchor", {}),
        check_page_id=check["page_id"],
        current_check=dict(
            check_id=check["check_id"],
            stem=check["stem"],
            options=check["options"],
        ),
        previous=[],
        student=message,
        on_check=args.get("on_check") is True,
        attempts=lesson["attempts"],
        language="English" if args.get("lang", lesson.get("language")) == "en" else "中文",
        request=intent,
    )
    for turn in previous:
        if not conversation.prompt_turn(turn, parent_turn_id=parent):
            continue
        if parent and turn["id"] == parent:
            material["parent_text"] = turn["content"]
            material["_parent_index"] = len(material["previous"])
        material["previous"].append(dict(role=turn["role"], text=turn["content"]))
    if intent == "ask" and (args.get("file_id") is not None or args.get("page_id") is not None):
        material.update(previous=[], recent_mistakes=[])
        for key in ("current_check", "check_page_id", "parent_text", "_parent_index"):
            material.pop(key, None)
    if intent in FOLLOWUPS:
        if lesson.get("no_match"):
            material["coverage"] = "no_matching_passage"
        return material

    method = {
        k: v
        for k, v in (lesson.get("strategy") or verification.strategy(node)).items()
        if k != "probe"
    }
    cram = lesson.get("study_mode") == "cram"
    if cram:
        method["teaching"] = scoring_card.OBJECTIVE
    return material | dict(
        chapter=node["chapter"],
        section=_sections(lesson)[step - 1],
        objective=scoring_card.OBJECTIVE if cram else GUIDES[step - 1],
        assessment=node["assessment"],
        strategy=method,
        error_profile=memory.error_profile(db, node["course"], node["id"]),
        related_questions=[
            c["stem"][:300]
            for c in lesson["checks"]
            if c.get("question_id") and c != check
        ],
    )


def _fit(material, limit):
    """Pack the active question, sources and mistakes before older discussion.

    Count encoded characters (including escaped LaTeX) without repeatedly
    serializing the entire conversation. Work only on this request's copies.
    """
    def size(obj):
        return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))

    history = material.pop("previous")
    parent_index = material.pop("_parent_index", None)
    related = material.get("related_questions", [])
    if related:
        material["related_questions"] = []
    material["previous"] = []
    sources = material["sources"]
    # Drop background pages before touching an exact, version-bound passage.
    excess = size(material) - limit
    if sources and "match" in sources[0]:
        while excess > 0 and len(sources) > 1:
            excess -= size(sources.pop()) + 1
    for src in sorted(sources, key=lambda item: len(item["quote"]), reverse=True):
        if excess <= 0:
            break
        if "match" in src:
            continue
        original = src["quote"]
        src["quote"] = original[:max(180, len(original) - excess)]
        excess -= size(original) - size(src["quote"])
    while excess > 0 and len(sources) > 1:
        index = next((i for i in range(len(sources) - 1, -1, -1)
                      if sources[i]["page_id"] != material.get("check_page_id")), -1)
        excess -= size(sources.pop(index)) + 1
    while excess > 0 and len(material["recent_mistakes"]) > 1:
        excess -= size(material["recent_mistakes"].pop()) + 1
    for category in ("recent", "weaknesses", "preferences"):
        entries = material.get("memory", {}).get(category, [])
        while entries and excess > 0:
            entries.pop()
            excess = size(material) - limit
    if excess > 0:
        return False
    room = -excess
    if parent_index is not None:
        # Preserve the normal conversation order whenever it fits. Only under
        # pressure let the protected parent_text replace its exact history row.
        remaining = room
        for row in reversed(history):
            remaining -= size(row) + 1
            if remaining < 0:
                history.pop(parent_index)
                break
        else:
            material["previous"] = history
            room = remaining
            history = []
    for row in reversed(history):
        cost = size(row) + 1
        if cost > room:
            # Keep the end of the latest long turn if the whole turn won't fit.
            width = min(len(row["text"]), room - size(dict(row, text="")) - 2)
            while width > 0:
                clipped = dict(row, text="…" + row["text"][-width:])
                if size(clipped) + 1 <= room:
                    material["previous"].append(clipped)
                    room = 0
                    break
                width //= 2
            break
        material["previous"].append(row)
        room -= cost
    if history:
        material["previous"].reverse()
    for question in related:
        cost = size(question) + 1
        if cost > room:
            break
        material["related_questions"].append(question)
        room -= cost
    return True


def _speak(db, data, course, timezone, material, mode, fallback, cancel, delta, answer, details):
    if not _fit(material, providers.context_budget(data, "tutor_live")):
        details["error_code"] = "context_length"
        return fallback, "offline", "字符预算不足以容纳题干和依据，本段使用本地讲义。"
    if mode in FOLLOWUPS:
        instructions = [FOLLOWUP_VOICE, INTENTS[mode],
                        "不要输出内部编号或检索代号。以选区和最新提问为准，未核对资料不作为答案。"]
    else:
        instructions = [VOICE, DEPTH[material["depth"]], INTENTS.get(mode, material["objective"])]
        if material["study_mode"] == "cram":
            instructions.append(scoring_card.VOICE)
    if mode == "hint":
        instructions.append("根据错因给出下一步的线索，保留关键步骤，不说出答案或选项字母。")
    if any(s.get("legal_update") for s in material["sources"]):
        instructions.append(legal_freshness.INSTRUCTION)

    emitted = []

    def send(chunk):
        # Validate a private hint as a whole, including keys split across deltas.
        if mode != "hint" and not cancel.is_set():
            emitted.append(chunk)
            if delta:
                delta(chunk)

    day = None
    if mode == "teach" and not cancel.is_set():
        day = study_settings.claim_intake(db, course, timezone)
    instructions.append(FIRST_INTAKE if day else NO_INTAKE)
    response = {}
    try:
        response = teacher_context.request(
            data, "tutor_live", material, cancel, instruction="\n".join(instructions), on_delta=send
        )
    finally:
        # A stream may already have shown the question, even on cancellation.
        if day and not emitted and (cancel.is_set() or response.get("provider", "offline") == "offline"):
            study_settings.release_intake(db, course, day)
    provider = response.get("provider", "offline")
    text = (response.get("text") or "").removeprefix("⚠️ ").strip() if provider != "offline" else ""
    streamed = "".join(emitted).strip()
    if streamed and not text.startswith(streamed):
        text = streamed
    if code := response.get("error_code"):
        details["error_code"] = code
    if diagnostic := response.get("diagnostic"):
        details["diagnostic"] = diagnostic
    if response.get("partial") or (provider == "offline" and streamed):
        if mode != "hint":
            details.update(partial=True, raw_output=providers.safe_output(text))
        return fallback, "offline", response.get("warning") or "回复中断，已保留收到的正文。"
    if text:
        from .cards import _CITE

        text = teacher_context.student_text(text, plan=_planning(material["student"]))
        allowed = {s["cite"] for s in material["sources"] if s.get("verified")}
        unknown = "(unverified source)" if material["language"] == "English" else "（来源待核）"
        text = _CITE.sub(lambda m: m[0] if m[0] in allowed else unknown, text)
    if mode == "hint":
        text = adaptive.safe_hint(text, material["current_check"], answer)
        if any(t["text"].strip() == text for t in material["previous"]):
            text = ""
    if not text:
        return fallback, "offline", response.get("warning", "")
    if delta and not emitted and not cancel.is_set():
        delta(text)
    if material["sources"] and not any(s["cite"] in text for s in material["sources"]):
        # A reference for manual comparison does not assert model entailment.
        label = "Source to check" if material["language"] == "English" else "可对照原页"
        if material.get("coverage") == "no_matching_passage":
            label = "Lesson background only" if material["language"] == "English" else "仅供了解本节背景"
        text += f"\n\n{label} · {material['sources'][0]['cite']}"
    if material.get("coverage") == "no_matching_passage":
        text += "\n\n" + ("No matching course passage. Please verify." if material["language"] == "English"
                          else "未检到对应原句，以上解释待核对。")
    return text, provider, response.get("warning", "")


# A newer selection may reuse an existing lesson without a database write.
# The revision check alone cannot detect that switch while _plan is running.
_selections = OrderedDict()
_selection_lock = Lock()


def _selection(data, args, revision, *, preview=False):
    tab, seq = args.get("selection_tab"), args.get("selection_seq")
    if (not isinstance(tab, str) or not 1 <= len(tab) <= 64
            or type(seq) is not int or not 0 < seq < 2**53 or not revision):
        raise ValueError("Invalid classroom selection")
    key = (data, tab)
    token = sha256(revision[0] + f"{args['id']}:{seq}".encode()).hexdigest()
    with _selection_lock:
        current = _selections.get(key)
        if preview:
            if current and seq <= current[0]:
                raise ValueError("Stale classroom selection")
            _selections[key] = (seq, token)
            _selections.move_to_end(key)
            if len(_selections) > 256:
                _selections.popitem(last=False)
        elif current != (seq, token) or token != args["open_token"]:
            raise ValueError("Stale classroom selection")
        elif args.get("withdraw_open") is True:
            # Leaving the classroom may not trigger another selection. Keep
            # the sequence high-water mark so a late preview cannot reopen it.
            _selections[key] = (seq, None)
    return token


def _open(db, data, course, args, cancel):
    for _ in range(3):
        if cancel.is_set():
            return dict(error="Cancelled")
        result = _open_snapshot(db, data, course, args, cancel)
        if result is not None:
            return result
    raise ValueError("Refresh stale lesson")


def _open_snapshot(db, data, course, args, cancel):
    from . import tutor

    cid = args.get("id")
    if type(cid) is not int:
        raise ValueError("Expected concept id")
    db.execute("BEGIN")
    sprint.guard(db, course, "tutor_live", args)
    if "scope_id" in args:
        study_cards.check_scope(db, course, args)
    version_sql = "SELECT token FROM course_revisions WHERE course=?"
    version = db.execute(version_sql, (course,)).fetchone()
    preview = args.get("preview") is True
    if preview or "open_token" in args:
        if args.get("offline") is not True or (preview and "open_token" in args):
            raise ValueError("Invalid classroom selection")
        if not preview:
            study_cards.check_scope(db, course, args)
        token = _selection(data, args, version, preview=preview)
        if not preview and args.get("withdraw_open") is True:
            return dict(withdrawn=True)
    mode = study_settings.get(db, course)["study_mode"]
    row = db.execute(
        """SELECT id FROM tutor_sessions WHERE course=? AND concept_id=? AND mode='interactive'
           AND json_extract(lesson_json,'$.flow')='live'
           AND coalesce(json_extract(lesson_json,'$.study_mode'),'deep')=?
           AND coalesce(json_extract(lesson_json,'$.legal_version'),'')=?
           ORDER BY id DESC LIMIT 1""",
        (course, cid, mode, legal_freshness.fingerprint(db, course, cid)),
    ).fetchone()
    if row:
        try:
            return tutor.public(db, course, row[0], timezone=args.get("timezone"))
        except LookupError:
            # The same concept may now refer to a new edition after a sync.
            pass
    if preview:
        return dict(open_token=token, scope_id=study_cards.scope(db, course))
    pool = verification.teaching_pool(db, course)
    lesson = _plan(db, data, course, args, pool=pool)
    if lesson is None:
        return {"read_only": True}
    node = learn.topic(db, course, cid)
    handout = _handout(node, lesson, 1, "teach", "")
    encoded = json.dumps(lesson, ensure_ascii=False)
    db.commit()
    if cancel.is_set():
        return dict(error="Cancelled")
    # Do not upgrade the read snapshot. Other courses may have committed
    # meanwhile. Recheck this course only, including reserved-question state.
    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "tutor_live", args)
    current = db.execute(version_sql, (course,)).fetchone()
    if "open_token" in args:
        study_cards.check_scope(db, course, args)
        _selection(data, args, current)
    if version != current:
        db.rollback()
        return None
    verification.expose(db, course, (c["stem"] for c in lesson["checks"]))
    sid = db.execute(
        """INSERT INTO tutor_sessions(course,concept_id,current_step,status,lesson_json)
           VALUES(?,?,1,'active',?)""",
        (course, cid, encoded),
    ).lastrowid
    _save_turn(
        db,
        sid,
        1,
        "teach",
        handout,
        dict(
            provider="offline",
            phase="handout",
            citations=_citations(lesson["sources"]),
            exercise=adaptive.public(lesson["checks"][0]),
            context_manifest=teacher_context.manifest(),
            collapsible=True,
            check_id=lesson["checks"][0]["check_id"],
        ),
    )
    # The reader opens its local handout automatically after publication.
    # Advance only the exact, still-current undo ticket. The exposure and
    # session stay in history on undo; any intervening edit blocks this CAS.
    if version:
        db.execute(
            """UPDATE outline_undo SET token=(SELECT token FROM course_revisions WHERE course=?)
               WHERE course=? AND token=?""",
            (course, course, version[0]),
        )
    # The version check above binds the read-phase bank. Never rescan the
    # bank while the new session is holding the writer reservation.
    return public(db, course, *tutor.load(db, course, sid), timezone=args.get("timezone"), pool=pool)


def _save_turn(db, sid, step, kind, content, meta):
    db.execute(
        """INSERT INTO tutor_turns(session_id,step,role,kind,content,meta_json)
           VALUES(?,?,?,?,?,?)""",
        (
            sid,
            step,
            "user" if kind == "student_reply" else "assistant",
            kind,
            content,
            json.dumps(meta, ensure_ascii=False),
        ),
    )


def _pass(lesson, session, step):
    if step in lesson["skipped"]:
        lesson["skipped"].remove(step)
    if lesson.get("revisiting") or step == len(lesson["checks"]):
        lesson["phase"] = "listened" if lesson["skipped"] else "complete"
        if lesson["phase"] == "complete":
            session["status"] = "completed"
    else:
        lesson["phase"] = "passed"


def _prepare_check(db, data, course, lesson, node, step, args, cancel, details):
    item = _current(lesson, step)
    replace = args.get("intent") == "generate"
    if lesson["phase"] != "check" or (
        not replace and (lesson["attempts"] or item["kind"] == "ai")
    ):
        return "", item.get("provider", "offline")
    method = verification.stage(lesson["strategy"], step)
    context = _student_context(db, node, args)
    try:
        candidate, warning, provider = adaptive.generate(
            data,
            lesson | context,
            node,
            step,
            scoring_card.OBJECTIVE if lesson.get("study_mode") == "cram"
            else GUIDES[step - 1] + method["probe"],
            args.get("lang"),
            cancel,
            feedback=details,
        )
    except Exception as exc:
        # This is an optional second request. Never expose an adapter's private
        # exception or invalidate a previously committed lecture and question.
        details["error_code"] = getattr(exc, "code", "timeout" if isinstance(exc, TimeoutError) else "transport")
        return "出题未完成，已保留讲解和原来的抽查。", "offline"
    if candidate and verification.fingerprint(candidate["stem"]) in verification.Pool(db, course).protected:
        candidate, warning = None, "这道题已保留用于独立核验。"
    if not candidate:
        return warning or "出题未完成，已保留原题。", provider
    candidate["source"] = _exercise_source(
        db, course, candidate["page_id"], candidate.get("evidence", "")
    )
    _replace(lesson, step, candidate)
    return "", provider


def _replace(lesson, step, candidate):
    current = _current(lesson, step)
    if current.get("question_id"):
        lesson.setdefault("retired_question_ids", []).append(current["question_id"])
    if current["stem"]:
        lesson["retired_stems"] = [*lesson.get("retired_stems", []), current["stem"]][-5:]
    lesson["checks"][step - 1] = candidate
    lesson.update(attempts=0, seen_solution=False, attempt=lesson.get("attempt", 0) + 1)


def dispatch(db, data, course, args, cancel, on_delta, local_only):
    expected = None if local_only or args.get("offline") else args.get("route_token")
    image = args.get("intent") == "image"
    if image and not (local_only or args.get("offline")) and not expected:
        raise providers.RouteChanged()
    with providers.confirmed_tutor_route(data, expected, vision=image), teacher_context.capture():
        result = _dispatch(db, data, course, args, cancel, on_delta, local_only)
        if result.get("error") == "Cancelled":
            db.rollback()
        if not result.get("error") and (result.get("keep_draft") or teacher_context.manifest()["sent"]):
            result["context_manifest"] = teacher_context.manifest()
        return result


def _dispatch(db, data, course, args, cancel, on_delta, local_only):
    """Plan on a snapshot, run inference without locks, then atomically commit."""
    from . import learning_path, tutor

    intent = args.get("intent", "open")
    if cancel.is_set():
        return dict(error="Cancelled")
    if intent == "test_me":
        db.execute("BEGIN IMMEDIATE")
        sprint.guard(db, course, "verification_start", args)
        result = verification.dispatch(db, course, "verification_start", args)
        if cancel.is_set():
            return dict(error="Cancelled")
        operations.begin_commit()
        db.commit()
        return result
    online = not local_only and not args.get("offline")
    if intent == "open":
        result = _open(db, data, course, args, cancel)
        if not online or not result.get("live") or result["live"].get("recall"):
            return result
        db.commit()
        intent = "teach"
        args = dict(
            args,
            intent=intent,
            session_id=result["session"]["id"],
            last_turn_id=result["turns"][-1]["id"],
            check_id=result["live"]["check"]["check_id"],
        )
    sid = args.get("session_id")
    db.execute("BEGIN")
    sprint.guard(db, course, "tutor_live", args)
    if "scope_id" in args:
        study_cards.check_scope(db, course, args)
    session, lesson, previous = tutor.load(db, course, sid)
    if (
        lesson.get("flow") != "live"
        or not previous
        or args.get("last_turn_id") != previous[-1]["id"]
    ):
        raise ValueError("Refresh stale lesson")
    # A deferred generation may replace the question without adding a turn.
    # Compare against the stored ID, before upgrading legacy checks in memory.
    stored_check_id = _current(lesson, session["current_step"]).get("check_id")
    _upgrade(db, course, session, lesson, previous)
    node, depth = _context(db, course, session, lesson, args)
    strict = tutor._mode(db, course) == "strict"
    cid, step = node["id"], session["current_step"]
    old_step = step
    phase, count = lesson["phase"], len(lesson["checks"])
    check = _current(lesson, step)
    # Legacy clients supply the unique last turn only. Current clients also
    # identify the exact check, including replacements within the same step.
    if args.get("check_id", check["check_id"]) != check["check_id"]:
        raise ValueError("Refresh stale check")
    q, answer = _reference(db, course, cid, check)
    message = (
        engine.required(args.get("message")) if intent in ("ask", "answer") else ""
    )
    pending, grade = [], None
    provider, warning, speak, fallback = "offline", "", "", ""
    turn_kind = "teach"
    details = {}
    anchor = classroom.selection(db, course, args, previous) if intent == "ask" else {}
    grounded = _ground(db, course, lesson, message, args, anchor) if intent == "ask" else lesson
    if lesson.get("retest") and intent not in ("retest", "retest_submit"):
        # Reserve independence before any streamed help can become visible.
        # A cancelled partial reply must not turn an assisted test back into a blind one.
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        sprint.guard(db, course, "tutor_live", args)
        if not db.execute(
            """UPDATE tutor_sessions SET lesson_json=json_set(lesson_json,'$.retest.assisted',json('true'))
               WHERE id=? AND course=? AND json_extract(lesson_json,'$.retest.token')=?
               AND (SELECT max(id) FROM tutor_turns WHERE session_id=?)=?""",
            (sid, course, lesson["retest"]["token"], sid, previous[-1]["id"]),
        ).rowcount:
            raise ValueError("Refresh stale retest")
        db.commit()
        db.execute("BEGIN")
        lesson["retest"]["assisted"] = True
    evaluation_hint = ""
    recall_action = intent in ("recall_answer", "recall_skip")
    if lesson.get("pending_teach") and not recall_action:
        if "check_id" in args and mistake_recall.pending(db, course, cid, lesson):
            raise ValueError("Finish or skip recall first")
        lesson.pop("pending_teach")
    if intent == "image":
        from . import vision

        db.commit()
        solution = vision.dispatch(
            db, data, course, "vision_solve",
            dict(args, concept_id=cid, question=args.get("message", "")),
            cancel=cancel, local_only=local_only,
        )
        if cancel.is_set():
            db.rollback()
            return dict(error="Cancelled")
        if "solution_id" not in solution:
            return solution | dict(keep_draft=True)
        # vision_solve acquired the write lock after inference. Keep its insert
        # in this same CAS transaction. Saving a card remains a separate action.
        provider = solution["provider"]
        details.update(solution_id=solution["solution_id"])
        warning = solution["warning"]
        pending.append((step, "student_reply", args.get("message") or solution["question"],
                        dict(media_id=args["media_id"], followup=True)))
        prose = "\n\n".join(filter(None, [solution.get("intuition"), solution.get("formula"),
                                        solution.get("diagnosis"), *solution["steps"], *solution["pitfalls"]]))
        pending.append((step, "followup", prose, dict(phase="image", provider=provider,
                        solution_id=solution["solution_id"], citations=solution["citations"])))
    elif intent in ("retest", "retest_submit"):
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        sprint.guard(db, course, "tutor_live", args)
        if intent == "retest":
            if lesson.get("retest"):
                raise ValueError("Finish or skip the current retest")
            trial = verification.dispatch(db, course, "verification_start", {"concept_id": cid})
            if not trial["available"]:
                return tutor.public(db, course, sid) | trial
            lesson["retest_attempt"] = lesson.get("retest_attempt", 0) + 1
            lesson["retest"] = dict(trial["check"], assisted=False, attempt=lesson["retest_attempt"])
            pending.append((step, "check_prompt", trial["check"]["stem"],
                            dict(phase="retest", options=trial["check"]["options"])))
        else:
            trial = lesson.pop("retest", None)
            if not trial or trial["token"] != args.get("token"):
                raise ValueError("Refresh stale retest")
            current = db.execute(
                """SELECT json_extract(lesson_json,'$.retest.assisted') FROM tutor_sessions
                   WHERE id=? AND course=? AND json_extract(lesson_json,'$.retest.token')=?""",
                (sid, course, trial["token"]),
            ).fetchone()
            if not current:
                raise ValueError("Refresh stale retest")
            submission = dict(args, used_hint=bool(current[0]) or args.get("used_hint", False),
                              closed_book=args.get("closed_book", False))
            try:
                result = verification.dispatch(db, course, "verification_submit", submission)
            except verification.StaleCheck:
                db.execute("""UPDATE verification_trials SET outcome='stale_check'
                              WHERE course=? AND token=? AND outcome IS NULL""", (course, trial["token"]))
                db.commit()
                raise
            details["verification"] = result
            if not args.get("skip"):
                pending.append((step, "student_reply", args["answer"], dict(phase="retest_submit")))
            text = "已独立通过核验。" if result["verified_mastery"] else "本次未通过独立核验。"
            pending.append((step, "followup", text, dict(phase="retest_submit",
                            outcome=result["outcome"], independent=result["verified_mastery"])))
    elif recall_action:
        if not mistake_recall.at_boundary(lesson, previous):
            raise ValueError("Refresh stale recall")
        mistake_recall.respond(db, course, cid, lesson, args)
        pending.append(
            (
                step,
                "followup",
                "",
                dict(phase="recall", skipped=intent == "recall_skip"),
            )
        )
        if lesson.pop("pending_teach", False):
            speak = "teach"
    elif intent in ("next", "skip", "retry", "defer_open", "replay"):
        if intent == "replay":
            if phase != "complete":
                raise ValueError("Finish this lesson first")
            step = 1
            lesson["revisiting"] = False
            session["status"] = "active"
            pending.append((step, "followup", "", dict(phase="before_teach")))
        elif intent == "retry":
            if phase != "listened" or not lesson["skipped"]:
                raise ValueError("Nothing to retry")
            step = lesson["skipped"][0]
        else:
            if intent in ("skip", "defer_open"):
                if intent == "defer_open" and (
                    online or check.get("format") != "short_answer"
                ):
                    raise ValueError("Only offline short answers may be deferred")
                if (strict and intent == "skip") or phase != "check":
                    raise ValueError("Answer first")
                if step not in lesson["skipped"]:
                    lesson["skipped"].append(step)
                pending.append(
                    (
                        step,
                        "followup",
                        "已跳过本段抽查，稍后可以补答。",
                        dict(phase="skip"),
                    )
                )
            elif phase != "passed":
                raise ValueError("Answer first")
            step = (
                step + 1
                if not lesson.get("revisiting")
                else (lesson["skipped"][0] if lesson["skipped"] else count + 1)
            )
        if step > count:
            step = count
            lesson["phase"] = "listened"
        else:
            lesson.update(
                phase="check",
                attempt=lesson.get("attempt", 0) + 1,
                attempts=0,
                seen_solution=False,
                revisiting=intent == "retry" or lesson.get("revisiting", False),
            )
            session.update(current_step=step, hint_tier=0)
            if mistake_recall.pending(
                db, course, cid, lesson, exclude_check=_current(lesson, step)["check_id"]
            ):
                lesson["pending_teach"] = True
                pending.append((step, "followup", "", dict(phase="before_teach")))
            else:
                speak = "teach"
    elif intent in ("generate", "bank"):
        if phase != "check" or (intent == "generate" and not online):
            raise ValueError("No new check needed")
        if intent == "bank":
            if lesson.get("legal_version"):
                bank, size = [], 0
                warning = "本节已按现行条文更新，原题请切换旧版考纲后使用。"
            else:
                bank, size = _bank(db, node, verification.teaching_pool(db, course), used=_used_bank(lesson))
            if not bank:
                result = tutor.public(db, course, sid, timezone=args.get("timezone"))
                result["live"].update(
                    bank_size=size, bank_remaining=0, can_draw_bank=False
                )
                return result | dict(
                    provider="offline", warning=warning, local_exhausted=True, pool_count=size
                )
            candidate = bank[0]
            _replace(lesson, step, adaptive.bind(candidate, cid, step))
            lesson["bank_size"] = size
            details.update(pool_count=size, local_exhausted=False)
            if candidate["page_id"] not in lesson["pages"]:
                lesson["pages"].append(candidate["page_id"])
                lesson["source_digest"] = _source_digest(db, course, node, lesson)
        else:
            db.commit()
            warning, provider = _prepare_check(db, data, course, lesson, node, step, args, cancel, details)
        if cancel.is_set():
            return dict(error="Cancelled")
        if warning:
            result = tutor.public(db, course, sid, timezone=args.get("timezone"))
            result["live"]["recall"] = None
            return result | dict(warning=warning, provider=provider) | details
        session["hint_tier"] = 0
        provider = _current(lesson, step).get("provider", "offline")
        handout = next((t for t in reversed(previous) if t["step"] == step and t["kind"] == "teach"), None)
        pending.append(
            (
                step,
                "teach",
                handout["content"] if handout else _handout(node, lesson, step, "teach", ""),
                dict(phase="handout", provider=handout["meta"].get("provider") if handout else "offline"),
            )
        )
    elif intent in ("teach", "ask", "simplify", "example", "expand"):
        speak = intent
        if intent == "ask":
            assisted = phase == "check" and args.get("on_check") is True
            pending.append((step, "student_reply", message, dict(followup=True, assisted=assisted,
                                                                 plan=_planning(message), **anchor)))
        turn_kind = "teach" if intent == "teach" else "followup"
    elif phase != "check":
        raise ValueError("No check pending")
    elif intent == "understood":
        if check["kind"] != "reading":
            raise ValueError("Answer first")
        _pass(lesson, session, step)
        pending.append((step, "followup", "", dict(phase="understood")))
    elif check["kind"] == "reading":
        raise ValueError("No graded question")
    elif intent == "hint":
        if lesson["seen_solution"] or session["hint_tier"] >= 2:
            raise ValueError("No more hints")
        session["hint_tier"] += 1
        speak = turn_kind = "hint"
        advice = study_settings.remediation(args.get("mistake_tag"))
        fallback = _hint(check, q, session["hint_tier"], "")
        if advice:
            fallback = advice + "\n\n" + fallback
    elif intent == "reveal":
        if (strict and session["hint_tier"] < 2) or lesson["seen_solution"]:
            raise ValueError("Read both hints first")
        lesson["seen_solution"] = True
        pending.append(
            (
                step,
                "reveal",
                f"参考答案 · {adaptive.solution(check, answer)}\n\n"
                f"{(q['analysis'] if q else check.get('explanation')) or ''} {check['cite']}\n\n请重新作答以完成本段。",
                dict(phase="solution"),
            )
        )
    elif intent == "answer":
        lesson["attempts"] += 1
        if q:
            grade = engine.mark_lines(q, message)
            correct = bool(grade["passed"])
        elif check["format"] == "short_answer":
            if not online:
                raise ValueError("请连接 AI 老师批改简答题，或先读下一段。")
            # Do not hold a reader transaction during inference. No malformed,
            # cancelled or offline grade can advance the lesson or record a miss.
            db.commit()
            correct, evaluation_hint, provider, warning = adaptive.grade(
                data, check, message, args.get("lang"), cancel, feedback=details
            )
            if cancel.is_set():
                return dict(error="Cancelled")
            if correct is None:
                result = tutor.public(db, course, sid, timezone=args.get("timezone"))
                result["live"]["recall"] = None
                return result | dict(
                    provider=provider, warning=warning, keep_draft=True
                ) | details
        else:
            correct = adaptive.matches(check, message)
        pending.append(
            (
                step,
                "student_reply",
                message,
                dict(
                    correct=correct,
                    assisted=True,
                    independent=False,
                    hint_count=session["hint_tier"],
                    revealed=lesson["seen_solution"],
                    phase="answer",
                    check_prompt=check["stem"]
                    + ("\n" + check["options"] if check["options"] else "")
                    if lesson["attempts"] == 1
                    else "",
                    question_id=check.get("question_id"),
                ),
            )
        )
        if correct:
            _pass(lesson, session, step)
            speak, turn_kind = "feedback", "reveal"
            explanation = (q["analysis"] if q else check.get("explanation")) or ""
            fallback = f"答对了。{adaptive.solution(check, answer)} {check['cite']}\n\n{explanation}"
        else:
            speak = turn_kind = "hint"
            session["hint_tier"] = min(
                2, max(session["hint_tier"] + 1, lesson["attempts"])
            )
            fallback = evaluation_hint or _hint(check, q, session["hint_tier"], message)
            if advice := study_settings.remediation(args.get("mistake_tag")):
                fallback = advice + "\n\n" + fallback
                if grade:
                    grade["mistake_tag"] = args["mistake_tag"]
    else:
        raise ValueError("Unknown classroom action")

    if intent not in ("image", "retest", "retest_submit"):
        db.commit()
    if speak:
        # Structured grading and generation are never streamed. In particular,
        # objective checks and their saved explanations work without a network.
        if cancel.is_set():
            return dict(error="Cancelled")
        content = fallback
        citations = _citations(grounded["sources"])
        if online and (speak not in ("hint", "feedback") or (q and speak == "hint")):
            material = _material(
                db, node, depth, grounded, step, previous, speak, message, args
            )
            if speak not in FOLLOWUPS:
                material["final_section"] = step == count
            if speak == "hint":
                material["hint_tier"] = session["hint_tier"]
            content, provider, notice = _speak(
                db, data, course, args.get("timezone"), material, speak, content,
                cancel, on_delta, answer, details
            )
            if cancel.is_set():
                return dict(error="Cancelled")
            warning = notice or warning
            if provider != "offline":
                citations = material["sources"]
            # A resolved recall can advance using the local handout even if
            # the next explanation was interrupted. Keep partial prose ephemeral.
            if details.get("partial") and not recall_action:
                result = tutor.public(db, course, sid, timezone=args.get("timezone"))
                return result | details | dict(provider=provider, warning=warning, keep_draft=True)
        # Avoid searching the whole lesson for a local handout on successful
        # online follow-ups. Compute it only if this turn needs the fallback.
        if not content:
            content = _handout(node, grounded, step, speak, message)
        if not cancel.is_set() and on_delta and provider == "offline" and not details.get("partial"):
            on_delta(content)
        pending.append(
            (
                step,
                turn_kind,
                content,
                dict(phase=speak, provider=provider, page_id=citations[0]["page_id"] if citations else None,
                     citations=citations, plan=_planning(message),
                     coverage="unknown" if grounded.get("no_match") else "course", **anchor),
            )
        )
    if cancel.is_set():
        return dict(error="Cancelled")
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "tutor_live", args)
    if strict != (tutor._mode(db, course) == "strict"):
        raise ValueError("Refresh mode")
    _context(db, course, session, lesson, args)
    if _reference(db, course, cid, check)[1] != answer:
        raise ValueError("Refresh source")
    if not db.execute(
        """UPDATE tutor_sessions SET status=?,current_step=?,hint_tier=?,updated_at=CURRENT_TIMESTAMP,
           lesson_json=? WHERE id=? AND course=? AND current_step=?
           AND (SELECT max(id) FROM tutor_turns WHERE session_id=?)=?
           AND json_extract(lesson_json, ?) IS ?""",
        (
            session["status"],
            step,
            session["hint_tier"],
            json.dumps(lesson, ensure_ascii=False),
            sid,
            course,
            old_step,
            sid,
            previous[-1]["id"],
            f"$.checks[{old_step - 1}].check_id",
            stored_check_id,
        ),
    ).rowcount:
        raise ValueError("Refresh stale lesson")
    for turn_step, kind, content, meta in pending:
        target = _current(lesson, turn_step)
        meta["attempt"] = lesson.get("retest_attempt" if intent in ("retest", "retest_submit") else "attempt", 0)
        if kind != "student_reply":
            meta.update(context_manifest=teacher_context.manifest(),
                        collapsible=kind in ("teach", "followup") and bool(content))
            meta.setdefault("provider", provider)
            if kind == "teach":
                meta["exercise"] = adaptive.public(target)
            if kind in ("reveal", "hint"):
                meta.update(assisted=True, independent=False)
            meta.setdefault("citations", _citations(lesson["sources"]))
            if meta.get("provider") != "offline":
                content = teacher_context.student_text(content, plan=meta.get("plan"))
        _save_turn(
            db, sid, turn_step, kind, content, dict(meta, check_id=target["check_id"])
        )
    if (speak == "teach" or intent in ("generate", "bank")) and _current(lesson, step)["stem"]:
        verification.expose(db, course, [_current(lesson, step)["stem"]])
    if intent in ("skip", "defer_open"):
        learning_evidence.record(db, course, cid, "skipped")
    if intent in ("reveal", "hint"):
        mistake_recall.record(
            db,
            course,
            cid,
            lesson,
            check,
            "",
            "hint_dependence",
            _hint(check, q, 1, ""),
            assisted=True,
        )
    if intent == "answer":
        # Listening and checking are open-book. Never report an independent
        # review, even when this learner got the first question right.
        aid = None
        if grade and lesson["attempts"] == 1:
            flags = dict(closed_book=False, timezone=args.get("timezone"))
            aid = engine.save_attempt(db, q, message, grade, flags=flags)
            mastery.record(
                db, course, q["id"], correct, flags, kind="grade", source_id=aid
            )
        if not correct:
            tag = learning_evidence.infer(
                args.get("mistake_tag")
                or (grade or {}).get("mistake_tag")
                or (
                    "choice"
                    if check["options"]
                    else "omission"
                    if check.get("format") == "short_answer"
                    else "prerequisite"
                ),
                message,
            )
            mistake_recall.record(
                db, course, cid, lesson, check, message, tag, fallback, attempt_id=aid
            )
            memory.trace(
                db, course, "live_miss", f"{check['stem'][:160]} · {message[:120]}", cid,
                occurred_at=lesson["mistakes"][-1]["occurred_at"]
            )
    if intent in ("hint", "reveal") or (intent == "answer" and not correct):
        db.execute(
            "UPDATE tutor_sessions SET lesson_json=? WHERE id=? AND course=?",
            (json.dumps(lesson, ensure_ascii=False), sid, course),
        )
    if intent in ("answer", "understood") and lesson["phase"] == "complete":
        source = lesson["sources"][0]
        card = dict(definition=source["quote"], page_id=source["page_id"])
        # Never schedule the student's wrong guess or a generated hint as truth.
        missed = {m["check_id"] for m in lesson.get("mistakes", [])}
        corrections = []
        for item in lesson["checks"]:
            if item["check_id"] not in missed:
                continue
            row, key = _reference(db, course, cid, item)
            reason = (row["analysis"] if row else item.get("explanation")) or ""
            corrections.append(
                f"{item['stem'][:150]}\n{adaptive.solution(item, key)[:160]} {reason[:140]} {item['cite']}"
            )
        if corrections:
            card["mistakes"] = "\n\n".join(corrections[-2:])
        learning_path.complete(
            db, course, cid, card=card, timezone=args.get("timezone")
        )
    result = tutor.public(db, course, sid, timezone=args.get("timezone"))
    if cancel.is_set():
        db.rollback()
        return dict(error="Cancelled")
    operations.begin_commit()
    db.commit()
    # Clients can defer generation until the student opens a check. For older
    # clients generate now, outside the completed turn's transaction. A failed
    # request, cancellation or intervening turn can never roll the lecture back.
    if (speak == "teach" and online and provider != "offline" and not args.get("defer_check")
            and not cancel.is_set()
            and not session["hint_tier"] and lesson["phase"] == "check" and not lesson["attempts"]
            and _current(lesson, step)["kind"] != "ai"):
        notice, _ = _prepare_check(db, data, course, lesson, node, step, args, cancel, details)
        if cancel.is_set():
            return dict(error="Cancelled")
        warning = notice or warning
        if not notice:
            db.execute("BEGIN IMMEDIATE")
            sprint.guard(db, course, "tutor_live", args)
            _context(db, course, session, lesson, args)
            last = result["turns"][-1]["id"]
            installed = db.execute(
                """UPDATE tutor_sessions SET lesson_json=? WHERE id=? AND course=?
                   AND current_step=? AND (SELECT max(id) FROM tutor_turns WHERE session_id=?)=?""",
                (json.dumps(lesson, ensure_ascii=False), sid, course, step, sid, last),
            ).rowcount
            if installed:
                current = _current(lesson, step)
                db.execute(
                    """UPDATE tutor_turns SET meta_json=json_set(meta_json,'$.check_id',?,
                       '$.exercise',json(?),'$.context_manifest',json(?),'$.attempt',?) WHERE id=?""",
                    (current["check_id"], json.dumps(adaptive.public(current)),
                     json.dumps(teacher_context.manifest()), lesson["attempt"], last),
                )
                verification.expose(db, course, [current["stem"]])
            result = tutor.public(db, course, sid, timezone=args.get("timezone"))
            result["live"]["recall"] = None
            if cancel.is_set():
                db.rollback()
                return dict(error="Cancelled")
            db.commit()
    return result | dict(provider=provider, warning=warning) | details
