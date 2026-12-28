"""Source-grounded micro-lessons. Tutor storage is shared with the problem lab.

Only teacher prose crosses the streaming boundary. The local state machine owns
the checkpoint, private reference, validated rubric and progress transaction.
"""

import json
import re
from hashlib import sha256
from itertools import chain

from . import (
    adaptive_checks as adaptive,
    engine,
    learn,
    learning_evidence,
    legal_freshness,
    mastery,
    material_tier,
    memory,
    mistake_recall,
    providers,
    question_quality,
    retrieval,
    scoring_card,
    sprint,
    study_settings,
    verification,
)

SECTIONS = ("直觉与定义", "推理与例题", "辨析与迁移")
GUIDES = (
    "辨明核心概念、必要条件和例外，选择适合本学科的切入点。",
    "按学生的基础展示推理或应用，必要时示范一道不同于抽查的例题。",
    "辨析常见混淆，帮助学生判断何时、怎样迁移。",
)
VOICE = """你是这位学生的私人老师。以学生当前的问题为先，衔接已有讨论，直接回应，不必重讲整节。
intake 包含考试日期、剩余天数、可用总小时数、每天时间、学科、基础、目标和关注点。
根据最新时间和学生的临时要求调整优先级、详略、举例和讲解结构。
参考 error_profile、recent_mistakes 和 remediation，针对性补足卡点。学生能独立完成时，逐步撤去提示。可在讲解中穿插理解确认，
允许学生随时改变方向。正式抽查和独立核验另行进行，不替学生提交、泄露待答题的答案或判分。
原文事实旁逐字复制 sources 中的 cite。用 🟡 标出模型推断、自拟例子和课外补充。
区分现行法条更新和本地教材。资料未覆盖时说明缺口，不编造出处。公式用 $...$，按 language 回复。"""
FOLLOWUPS = {"ask", "simplify", "example"}
FOLLOWUP_VOICE = """结合最近对话和已有 intake，只回应这次追问，讲清即止。按 language 回复。
不替学生完成待答抽查，不透露答案。引用原文逐字保留 cite，自拟例子或补充标 🟡，缺少依据时说明。"""
FIRST_INTAKE = "先直接讲解。如确有必要，结尾可用一句话询问尚缺的基础或时间安排，不要求学生回答。"
NO_INTAKE = "不要主动询问学习基础、目标或时间安排，缺失信息按现有材料处理。"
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
        """SELECT p.id,p.filename,p.file_id,p.num,p.title,p.anchor,substr(p.body,1,6000) body,
          coalesce(t.tier,'T1') tier,
          row_number() OVER (PARTITION BY p.file_id ORDER BY m.position,p.id) AS within_file,
          EXISTS(SELECT 1 FROM active_questions q WHERE q.page_id=p.id AND q.label='' AND q.parent IS NULL) AS has_items
        FROM concept_pages m CROSS JOIN active_pages p ON p.id=m.page_id
        LEFT JOIN file_tiers t ON t.file_id=p.file_id
        WHERE m.concept_id=? AND p.course=? AND length(trim(p.body))>0
        ORDER BY within_file,has_items,tier,m.position,p.id LIMIT 40""",
        (node["id"], node["course"]),
    )
    terms = retrieval._terms(node["title"])
    candidates = []
    for row in rows:
        body = row["body"]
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
                6000,
                budget,
                max(180, budget // max(1, min(len(candidates), 4) - len(sources))),
            )
            quote = retrieval.window(text, terms, width).strip()[:width]
            clipped |= len(quote) < len(text)
            sources.append(
                dict(
                    page_id=row["id"],
                    cite=engine.citation(row),
                    tier=row["tier"],
                    quote=quote,
                    body_evidence=body_evidence,
                )
            )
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
                page_id=row["page_id"],
                cite=engine.citation(row),
            )
        )
    return checks, len(seen)


def _key_digest(row):
    return sha256(
        json.dumps([engine.reference(row)[0], row["analysis"]]).encode()
    ).hexdigest()


def _source_digest(db, course, node, lesson):
    # Replacing a page in place must invalidate the associated rubric too.
    rows = db.execute(
        """SELECT filename,num,title,anchor,substr(body,1,6000) FROM active_pages
           WHERE course=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id""",
        (course, json.dumps(lesson["pages"])),
    )
    return sha256(json.dumps([node["title"], *map(tuple, rows)]).encode()).hexdigest()


def _plan(db, data, course, args):
    node = learn.topic(db, course, args["id"])
    mode = study_settings.get(db, course)["study_mode"]
    count = 1 if mode == "cram" else len(SECTIONS)
    # Changing the remote context budget must never shorten the local lesson.
    pool = verification.Pool(db, course)
    source_budget = max(8_000, providers.context_budget(data, "tutor_live") * 2 // 3)
    sources, truncated = _excerpts(db, node, source_budget, pool)
    legal = legal_freshness.fingerprint(db, course, node["id"])
    sources = legal_freshness.teaching_sources(db, course, node["id"], sources)
    checks, size = ([], 0) if legal else _bank(db, node, pool)
    checks = checks[:count]
    if not sources and checks:
        c = checks[0]
        sources.append(
            dict(page_id=c["page_id"], cite=c["cite"], tier="T1", quote=c["stem"][:600], body_evidence=[])
        )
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
    checks = [adaptive.bind(item, node["id"], i) for i, item in enumerate(checks, 1)]
    verification.expose(db, course, (c["stem"] for c in checks))
    lesson = dict(
        flow="live",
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


def public(db, course, session, lesson, turns, timezone=None):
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
    return dict(
        flow="live",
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
            sources=[
                {k: v if k != "quote" else v[:360] for k, v in src.items() if k != "body_evidence"}
                for src in lesson["sources"]
            ],
            check=adaptive.public(check),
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
    if intent == "ask":
        source = max(
            clean_sources,
            key=lambda s: len(
                set(retrieval._terms(" ".join(s["points"]))).intersection(
                    retrieval._terms(message)
                )
            ),
        )
    parts = source["points"]
    rule = parts[0]
    lines = [f"**{node['title']}** · {source['cite']}"]
    if intent == "ask":
        lines.append("本机只能定位相关原文，以下是与提问最接近的资料。")
    if intent in ("simplify", "example") and second != source:
        lines.append(
            f"换一处资料来看这条规则。{second['points'][0]} {second['cite']}"
        )
    product = re.fullmatch(
        r"(.{1,24}?)\s*[=＝]\s*([a-zA-Z])\s*[×*·]\s*([a-zA-Z])", rule
    )
    if product:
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
    rating = study_settings.latest(db, course, node["id"])
    tag = args.get("mistake_tag") or (rating or {}).get("mistake_tag")
    return dict(
        intake=study_settings.pacing(db, course, args.get("timezone")),
        self_assessment=rating,
        mistake_tag=tag,
        remediation=study_settings.remediation(tag),
    )


def _recent_mistakes(db, node, lesson, intent):
    if intent in FOLLOWUPS:
        # The active lesson already contains the student's wrong answers.
        for miss in reversed(lesson.get("mistakes", [])):
            if miss.get("response"):
                return [dict(stem=miss["point"], mistake_tag=miss["tag"], response=miss["response"])]
        return []
    return [
        dict(row)
        for row in db.execute(
            """SELECT substr(q.stem,1,300) stem,a.mistake_tag,substr(a.response,1,180) response
           FROM concept_pages m CROSS JOIN questions q ON q.page_id=m.page_id
           CROSS JOIN attempts a ON a.qid=q.id AND a.course=q.course
           WHERE m.concept_id=? AND q.course=? AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
             AND EXISTS(SELECT 1 FROM active_questions v WHERE v.id=q.id AND v.course=q.course)
             AND a.score<100 ORDER BY a.id DESC LIMIT 3""",
            (node["id"], node["course"]),
        )
    ]


def _material(db, node, depth, lesson, step, previous, intent, message, args):
    check = _current(lesson, step)
    material = dict(
        **_student_context(db, node, args),
        topic=node["title"],
        study_mode=lesson.get("study_mode", "deep"),
        depth=depth,
        sources=[dict(page_id=s["page_id"], cite=s["cite"], quote=s["quote"],
                      tier=s["tier"], legal_update=bool(s.get("legal_update")))
                 for s in lesson["sources"]],
        recent_mistakes=_recent_mistakes(db, node, lesson, intent),
        check_page_id=check["page_id"],
        current_check=dict(
            check_id=check["check_id"],
            stem=check["stem"],
            options=check["options"],
        ),
        previous=[
            dict(role=t["role"], text=t["content"])
            for t in previous
            if t["content"] and t["meta"].get("phase") not in ("recall", "retired", "skip")
            and (t["meta"].get("check_id") == check["check_id"] or
                 t["kind"] in ("teach", "followup") or t["meta"].get("followup"))
        ],
        student=message,
        on_check=args.get("on_check") is True,
        attempts=lesson["attempts"],
        language="English" if args.get("lang") == "en" else "中文",
        request=intent,
    )
    if intent in FOLLOWUPS:
        # Select excerpts around the student's question, leaving it intact.
        terms = retrieval._terms(message or node["title"])

        def relevance(source):
            text = source["quote"].casefold()
            matches = sum(term in text for term in terms)
            return source["legal_update"], matches, source["page_id"] == check["page_id"]

        sources = sorted(material["sources"], key=relevance, reverse=True)[:2]
        for source in sources:
            source["quote"] = retrieval.window(source["quote"], terms, 1200)
        history = material["previous"][-4:]
        for turn in history:
            turn["text"] = retrieval.window(turn["text"], terms, 1200, offset=len(turn["text"]))
        return material | dict(sources=sources, previous=history)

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
        error_profile=learning_evidence.context(db, node["course"], node["id"]),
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
    related = material.get("related_questions", [])
    if related:
        material["related_questions"] = []
    material["previous"] = []
    sources = material["sources"]
    # If evidence alone overflows, trim long excerpts before dropping pages.
    excess = size(material) - limit
    for src in sorted(sources, key=lambda item: len(item["quote"]), reverse=True):
        if excess <= 0:
            break
        original = src["quote"]
        src["quote"] = original[:max(180, len(original) - excess)]
        excess -= size(original) - size(src["quote"])
    while excess > 0 and len(sources) > 1:
        index = next((i for i in range(len(sources) - 1, -1, -1)
                      if sources[i]["page_id"] != material["check_page_id"]), -1)
        excess -= size(sources.pop(index)) + 1
    while excess > 0 and len(material["recent_mistakes"]) > 1:
        excess -= size(material["recent_mistakes"].pop()) + 1
    if excess > 0:
        return False
    room = -excess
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
        instructions = [FOLLOWUP_VOICE, INTENTS[mode]]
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
        response = providers.run(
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
    if response.get("partial") or (provider == "offline" and streamed):
        if mode != "hint":
            details.update(partial=True, raw_output=providers.safe_output(text))
        return fallback, "offline", response.get("warning") or "回复中断，已保留收到的正文。"
    if mode == "hint":
        text = adaptive.safe_hint(text, material["current_check"], answer)
        if any(t["text"].strip() == text for t in material["previous"]):
            text = ""
    if not text:
        return fallback, "offline", response.get("warning", "")
    if delta and not emitted and not cancel.is_set():
        delta(text)
    if not any(s["cite"] in text for s in material["sources"]):
        # A reference for manual comparison does not assert model entailment.
        label = "Source to check" if material["language"] == "English" else "可对照原页"
        text += f"\n\n{label} · {material['sources'][0]['cite']}"
    return text, provider, response.get("warning", "")


def _open(db, data, course, args):
    from . import tutor

    cid = args.get("id")
    if type(cid) is not int:
        raise ValueError("Expected concept id")
    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "tutor_live", args)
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
    lesson = _plan(db, data, course, args)
    if lesson is None:
        return {"read_only": True}
    node = learn.topic(db, course, cid)
    sid = db.execute(
        """INSERT INTO tutor_sessions(course,concept_id,current_step,status,lesson_json)
           VALUES(?,?,1,'active',?)""",
        (course, cid, json.dumps(lesson, ensure_ascii=False)),
    ).lastrowid
    _save_turn(
        db,
        sid,
        1,
        "teach",
        _handout(node, lesson, 1, "teach", ""),
        dict(
            provider="offline",
            phase="handout",
            check_id=lesson["checks"][0]["check_id"],
        ),
    )
    return tutor.public(db, course, sid, timezone=args.get("timezone"))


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
    _replace(lesson, step, candidate)
    return "", provider


def _replace(lesson, step, candidate):
    current = _current(lesson, step)
    if current.get("question_id"):
        lesson.setdefault("retired_question_ids", []).append(current["question_id"])
    if current["stem"]:
        lesson["retired_stems"] = [*lesson.get("retired_stems", []), current["stem"]][-5:]
    lesson["checks"][step - 1] = candidate
    lesson.update(attempts=0, seen_solution=False)


def dispatch(db, data, course, args, cancel, on_delta, local_only):
    """Plan on a snapshot, run inference without locks, then atomically commit."""
    from . import learning_path, tutor

    intent = args.get("intent", "open")
    if cancel.is_set():
        return dict(error="Cancelled")
    if intent == "test_me":
        db.execute("BEGIN IMMEDIATE")
        sprint.guard(db, course, "verification_start", args)
        return verification.dispatch(db, course, "verification_start", args)
    online = not local_only and not args.get("offline")
    if intent == "open":
        result = _open(db, data, course, args)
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
    evaluation_hint = ""
    recall_action = intent in ("recall_answer", "recall_skip")
    if lesson.get("pending_teach") and not recall_action:
        if "check_id" in args and mistake_recall.pending(db, course, cid, lesson):
            raise ValueError("Finish or skip recall first")
        lesson.pop("pending_teach")
    if recall_action:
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
                bank, size = _bank(db, node, verification.Pool(db, course), used=_used_bank(lesson))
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
            pending.append((step, "student_reply", message, dict(followup=True, assisted=assisted)))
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

    db.commit()
    if speak:
        # Structured grading and generation are never streamed. In particular,
        # objective checks and their saved explanations work without a network.
        if cancel.is_set():
            return dict(error="Cancelled")
        target = _current(lesson, step)
        content = fallback
        if online and (speak not in ("hint", "feedback") or (q and speak == "hint")):
            material = _material(
                db, node, depth, lesson, step, previous, speak, message, args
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
            # A resolved recall can advance using the local handout even if
            # the next explanation was interrupted. Keep partial prose ephemeral.
            if details.get("partial") and not recall_action:
                result = tutor.public(db, course, sid, timezone=args.get("timezone"))
                return result | details | dict(provider=provider, warning=warning, keep_draft=True)
        # Avoid searching the whole lesson for a local handout on successful
        # online follow-ups. Compute it only if this turn needs the fallback.
        if not content:
            content = _handout(node, lesson, step, speak, message)
        if not cancel.is_set() and on_delta and provider == "offline" and not details.get("partial"):
            on_delta(content)
        pending.append(
            (
                step,
                turn_kind,
                content,
                dict(phase=speak, provider=provider, page_id=target["page_id"]),
            )
        )
    if cancel.is_set():
        return dict(error="Cancelled")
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
                db, course, "live_miss", f"{check['stem'][:160]} · {message[:120]}", cid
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
                    "UPDATE tutor_turns SET meta_json=json_set(meta_json,'$.check_id',?) WHERE id=?",
                    (current["check_id"], last),
                )
                verification.expose(db, course, [current["stem"]])
            result = tutor.public(db, course, sid, timezone=args.get("timezone"))
            result["live"]["recall"] = None
            if cancel.is_set():
                db.rollback()
                return dict(error="Cancelled")
            db.commit()
    return result | dict(provider=provider, warning=warning) | details
