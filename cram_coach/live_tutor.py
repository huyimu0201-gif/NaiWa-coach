"""Source-grounded micro-lessons. Tutor storage is shared with the problem lab.

Only teacher prose crosses the streaming boundary. Checkpoints, answer keys,
grading and release of the next section belong to the local state machine.
"""

import json
import re
from itertools import chain

from . import (
    engine,
    learn,
    learning_evidence,
    mastery,
    material_tier,
    memory,
    providers,
    retrieval,
    sprint,
    verification,
)

SECTIONS = ("直觉与定义", "推理与例题", "辨析与迁移")
GUIDES = (
    "用熟悉的生活情境做类比，明确类比的边界。随后逐字对照资料讲清精确定义、关键术语、条件与例外。",
    "拆解因果链或逐行推导。自拟一道和抽查不同的完整例题，示范看到关键词如何选方法，写全中间过程、结论与回验。",
    "给一个容易混淆的反例，再换一个情境示范迁移。指出常见错因和考场上如何辨别，必要时用对比表。",
)
VOICE = """你是陪一位学生上课的私人老师。只讲本段，直接对学生说话，耐心解释每一步为什么成立。
充分展开推理，用有具体人物和条件的例子，避免提纲式复述和空泛鼓励。理工题给每个符号的意义、单位、适用条件和代入过程，
用 $...$ 写公式。法学与人文按主体、条件、后果对照，用简短表格或因果链，原文没给条号时绝不编造。
结论旁逐字复制提供的 cite，区分原文、类比与自拟例题。若材料不足，直说缺什么。
只输出本次授课的 Markdown 正文。抽查由系统单独展示，严禁代答、预告答案或私自判分。"""
DEPTH = {
    "deep": "从零开始，不省略中间推导，解释术语，给正例和反例。",
    "standard": "串起已知与结论，完整示范一次应用。",
    "brief": "学生已有基础，集中解释关键差别及易错处，保留完整例题的关键推理。",
}
INTENTS = {
    "ask": "停在本段，直接解答学生刚刚的困惑，引用资料指出是哪一步，别替他完成抽查。",
    "simplify": "换一个之前没用过的生活场景，一句只讲一个关系，先用大白话走一遍，再把术语对应回来。不要重复上一段。",
    "example": "重新设计一道和先前例子不同、也不同于抽查的例题。换数字或条件，完整演示关键词、思路和检验。",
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
    rows = db.execute(
        """SELECT p.id,p.filename,p.file_id,p.num,p.title,p.anchor,substr(p.body,1,6000) body,
          coalesce(t.tier,'T1') tier,
          row_number() OVER (PARTITION BY p.file_id ORDER BY m.position,p.id) AS within_file,
          EXISTS(SELECT 1 FROM active_questions q WHERE q.page_id=p.id AND q.label='' AND q.parent IS NULL) AS has_items
        FROM concept_pages m JOIN active_pages p ON p.id=m.page_id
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
            first = next(items)
            stem = first["stem"]
            body = body.partition(stem)[0] if stem and stem in body else ""
            body = re.sub(
                r"(?:Q(?:uestion)?\s*[:：]|\d+[.、])\s*$", "", body, flags=re.I
            )
            for item in chain((first,), items):
                if item["id"] in pool.held:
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
            anchor and row["id"] not in pool.pages
            and anchor != row["title"]
            and (not row["has_items"] or anchor in body or anchor == node["title"])
            and not _PRIVATE.search(anchor)
            and anchor not in facts
        ):
            facts.insert(0, anchor)
        facts.extend(prompts)
        if not facts:
            continue
        text = "\n".join(facts)
        candidates.append((row, text))
    # A long slide deck must not consume the budget before a statute or note.
    seen, sources, files = set(), [], set()
    for pass_no in (0, 1):
        for row, text in candidates:
            if not pass_no and row["file_id"] in files:
                continue
            if len(sources) == 8 or budget <= 0 or text in seen:
                continue
            files.add(row["file_id"])
            seen.add(text)
            width = min(
                1000,
                budget,
                max(180, budget // max(1, min(len(candidates), 4) - len(sources))),
            )
            quote = retrieval.window(text, terms, width).strip()[:width]
            sources.append(
                dict(
                    page_id=row["id"],
                    cite=engine.citation(row),
                    tier=row["tier"],
                    quote=quote,
                )
            )
            budget -= len(quote)
    return sources, len(sources) < len(candidates) or any(
        len(t) > 1000 for _, t in candidates
    )


def _bank(db, node, pool):
    from .ingest import OCR_LABEL
    rows = db.execute(
        """SELECT q.*,p.filename,p.num,p.anchor,pi.number,
          EXISTS(SELECT 1 FROM attempts a WHERE a.course=q.course AND a.qid=q.id AND a.score<100) missed
        FROM concept_pages m JOIN active_pages p ON p.id=m.page_id
        JOIN active_questions q ON q.page_id=p.id AND q.course=p.course
        LEFT JOIN paper_items pi ON pi.question_id=q.id
        WHERE m.concept_id=? AND p.course=? AND q.parent IS NULL
          AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
          AND length(trim(q.stem))>0 AND q.label NOT IN (?,?)
        ORDER BY missed DESC,(pi.number IS NOT NULL) DESC,(q.label='') DESC,q.frequency DESC,q.id""",
        (node["id"], node["course"], engine.GENERATED, engine.ADAPTED),
    )
    checks, seen = [], set()
    for row in rows:
        if row["id"] in pool.held or row["label"] == OCR_LABEL:
            continue
        key = engine.norm(row["stem"] + row["options"])
        if key in seen:
            continue
        seen.add(key)
        if len(checks) == 3 or not engine.reference(row)[0].strip():
            continue
        checks.append(
            dict(
                question_id=row["id"],
                stem=row["stem"],
                options=row["options"],
                kind="paper" if row["number"] is not None else "bank",
                page_id=row["page_id"],
                cite=engine.citation(row),
            )
        )
    return checks, len(seen)


def _recall(sources, count):
    """When the book lacks tests, ask for an exact, checkable term in context."""
    result, seen = [], set()
    for src in sources:
        for fact in re.split(r"[\n。！]", src["quote"]):
            fact = fact.strip(" -•")
            if len(fact) < 3 or len(fact) > 260 or re.search(r"[?？]", fact):
                continue
            eq = re.fullmatch(r"([^=＝]{1,45})[=＝](.{1,75})", fact)
            parts = [eq[2].strip(), eq[1].strip()] if eq else []
            parts.extend(re.findall(r"[一-鿿]{2,6}|[A-Za-z]{3,}|\d+(?:\.\d+)?", fact))
            for term in parts:
                if not term or term in seen or term == fact or len(term) > 80:
                    continue
                seen.add(term)
                result.append(
                    dict(
                        kind="recall",
                        stem="按原页补全空缺处，仅填缺失的内容。\n"
                        + fact.replace(term, "____"),
                        answer=term,
                        options="",
                        page_id=src["page_id"],
                        cite=src["cite"],
                    )
                )
                if len(result) >= count:
                    return result
                break
    return result


def _plan(db, data, course, args):
    node = learn.topic(db, course, args["id"])
    # Changing the remote context budget must never shorten the local lesson.
    pool = verification.Pool(db, course)
    sources, truncated = _excerpts(db, node, 8000, pool)
    checks, size = _bank(db, node, pool)
    if not sources and checks:
        c = checks[0]
        sources.append(
            dict(page_id=c["page_id"], cite=c["cite"], tier="T1", quote=c["stem"][:600])
        )
    if not sources:
        # The desktop reader can show the existing, sanitized concept preview
        # even for a scan or a question with no usable teaching text.
        if args.get("allow_read_only") is True:
            return None
        raise LookupError("No source text")
    verification.expose(db, course, (c["stem"] for c in checks))
    if len(checks) < 3:
        checks.extend(_recall(sources, 3 - len(checks)))
    if not checks:
        src = sources[0]
        checks.append(
            dict(
                kind="recall",
                stem=f"写出「{node['title']}」在这页的原文短句。",
                answer=src["quote"],
                options="",
                page_id=src["page_id"],
                cite=src["cite"],
            )
        )
    return dict(
        flow="live",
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


def _context(db, course, session, lesson, args):
    from . import learning_path

    cid = session["concept_id"]
    node = learn.topic(db, course, cid)
    count = db.execute(
        """SELECT count(*) FROM concept_pages m JOIN active_pages p ON p.id=m.page_id
           WHERE p.course=? AND m.concept_id=? AND p.id IN (SELECT value FROM json_each(?))""",
        (course, cid, json.dumps(lesson["pages"])),
    ).fetchone()[0]
    if count != len(lesson["pages"]):
        raise LookupError("Lesson sources changed")
    for item in lesson["checks"]:
        if item.get("question_id"):
            _reference(db, course, cid, item)
    depth = learning_path.depth(db, course, cid, timezone=args.get("timezone"))
    return node, depth


def _current(lesson, step):
    return lesson["checks"][step - 1]


def public(db, course, session, lesson, turns, timezone=None):
    node, depth = _context(db, course, session, lesson, {"timezone": timezone})
    state = learning_evidence.states(db, course).get(node["id"], learning_evidence.EMPTY_STATE)
    step = session["current_step"]
    check = _current(lesson, step)
    mode = db.execute(
        "SELECT coach_mode FROM courses WHERE name=?", (course,)
    ).fetchone()[0]
    return dict(
        flow="live",
        session=session,
        turns=turns,
        step_name=SECTIONS[step - 1],
        pages=lesson["pages"],
        truncated=lesson["truncated"],
        coach_mode=mode,
        practice_unlocked=mode == "free" or session["status"] == "completed",
        live=dict(
            strategy=verification.stage(lesson.get("strategy") or verification.strategy(node), step),
            **state,
            phase=lesson["phase"],
            depth=depth,
            sections=SECTIONS[: len(lesson["checks"])],
            skipped=lesson["skipped"],
            bank_size=lesson["bank_size"],
            sources=[{**src, "quote": src["quote"][:360]} for src in lesson["sources"]],
            check={k: v for k, v in check.items() if k != "answer"},
            can_reveal=lesson["phase"] == "check"
            and lesson["attempts"] >= 2
            and not lesson["seen_solution"],
        ),
    )


def _reference(db, course, cid, check):
    if "question_id" not in check:
        return None, check["answer"]
    q = db.execute(
        """SELECT q.*,p.filename,p.num,p.anchor FROM active_questions q
        JOIN active_pages p ON p.id=q.page_id JOIN concept_pages m ON m.page_id=p.id
        WHERE q.id=? AND q.course=? AND p.id=? AND m.concept_id=?
          AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)""",
        (check["question_id"], course, check["page_id"], cid),
    ).fetchone()
    if not q or q["stem"] != check["stem"] or q["options"] != check["options"]:
        raise LookupError("Question changed")
    return q, engine.reference(q)[0]


def _handout(node, lesson, step, intent, message):
    sources = lesson["sources"]
    second = sources[step % len(sources)]
    source = sources[(step - 1) % len(sources)]
    if intent == "ask":
        source = max(
            sources,
            key=lambda s: len(
                set(retrieval._terms(s["quote"])).intersection(
                    retrieval._terms(message)
                )
            ),
        )
    text = source["quote"]
    parts = [p.strip() for p in re.split(r"[；;。→\n]", text) if p.strip()]
    rule = parts[0] if parts else text
    lines = [f"**{node['title']}** · {source['cite']}"]
    if intent == "ask":
        lines.append("本机只能定位相关原文，以下是与提问最接近的资料。")
    if intent in ("simplify", "example") and second != source:
        lines.append(
            f"换一处资料来看这条规则。{second['quote'][:300]} {second['cite']}"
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
        lines.append("**原文摘录**\n> " + text)
    if second != source and intent not in ("simplify", "example"):
        lines.append(f"**关联原文**　{second['quote'][:280]} {second['cite']}")
    if method := lesson.get("strategy"):
        lines.append("**随堂追问**　" + verification.stage(method, step)["probe"])
    return "\n\n".join(lines)


def _hint(check, q, attempt, message):
    if check["kind"] == "recall":
        term = check["answer"]
        return f"再看空缺前后的关系。这一格需要 {len(term)} 个字符。" + (
            f"原文以「{term[0]}」开头。" if len(term) > 2 and attempt > 1 else ""
        )
    if calc := engine.arithmetic(q["stem"]):
        a, op, b = calc[0].groups()
        if op in ("×", "*"):
            if attempt > 1:
                return f"换个方向验算。把你得到的总数平均分成 {a} 排，看看每排能否刚好有 {b} 个。若有余数，重新检查连加的次数。"
            return f"把 {a} 看作排数，每排 {b} 个。试试把 {b} 连加 {a} 次，跟你写的「{message[:40]}」对照。"
        return (
            f"原式里的运算符是「{op}」。从 {a} 开始，按这个符号处理 {b}，然后反向验算。"
        )
    if q["options"]:
        if attempt > 1:
            return f"先把「{message[:40]}」代回题干，找一处与原文冲突的条件。特别留意范围词和否定词。{check['cite']}"
        return f"你选了「{message[:40]}」。圈出题干「{q['stem'][:75]}」里的限定词，逐项排除不符合条件的选项。"
    return f"回看题干「{q['stem'][:70]}」。这道题有 {len(engine.points(q['answer']))} 个参考要点，先补上漏掉的条件。"


def _material(db, node, depth, lesson, step, previous, intent, message, args):
    misses = [
        dict(row)
        for row in db.execute(
            """SELECT substr(q.stem,1,300) stem,a.mistake_tag,substr(a.response,1,180) response
           FROM concept_pages m JOIN active_questions q ON q.page_id=m.page_id
           JOIN attempts a ON a.qid=q.id AND a.course=q.course
           WHERE m.concept_id=? AND q.course=? AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
             AND a.score<100 ORDER BY a.id DESC LIMIT 3""",
            (node["id"], node["course"]),
        )
    ]
    check = _current(lesson, step)
    method = verification.stage(lesson.get("strategy") or verification.strategy(node), step)
    return dict(
        chapter=node["chapter"],
        topic=node["title"],
        section=SECTIONS[step - 1],
        objective=GUIDES[step - 1] if method["knowledge_type"] == "concept" else (
            "建立提取线索并确认必要条件。", "用例子示范，逐步让学生补全。", "撤除辅助，换情境检验迁移。"
        )[step - 1],
        depth=depth,
        assessment=node["assessment"],
        strategy=method,
        error_profile=learning_evidence.context(db, node["course"], node["id"]),
        sources=[s.copy() for s in lesson["sources"]],
        recent_mistakes=misses,
        current_check=dict(stem=check["stem"][:1400], options=check["options"][:800]),
        related_questions=[
            c["stem"][:300]
            for c in lesson["checks"]
            if c.get("question_id") and c != check
        ],
        previous=[dict(role=t["role"], text=t["content"][:600]) for t in previous[-6:]],
        student=message[:2000],
        attempts=lesson["attempts"],
        language="English" if args.get("lang") == "en" else "中文",
        request=intent,
    )


def _fit(material, limit):
    """Trim model input without mutating the saved handout or leaking other topics."""

    def size():
        return len(json.dumps(material, ensure_ascii=False))

    for key in ("previous", "related_questions", "recent_mistakes", "sources"):
        keep = int(key in ("previous", "recent_mistakes", "sources"))
        while len(material[key]) > keep and size() > limit:
            material[key].pop(0 if key == "previous" else -1)
    for key in ("previous", "recent_mistakes"):
        if size() > limit:
            material[key].clear()
    src = material["sources"][0]
    if (over := size() - limit) > 0:
        src["quote"] = src["quote"][: max(100, len(src["quote"]) - over)]
    return size() <= limit


def _speak(data, material, mode, fallback, cancel, delta, answer):
    if not _fit(material, providers.settings(data)["context_limit"]):
        return fallback, "offline", "字符预算不足以容纳题干和依据，本段使用本地讲义。"
    instruction = (
        VOICE
        + "\n"
        + DEPTH[material["depth"]]
        + "\n"
        + INTENTS.get(mode, material["objective"])
        + "\n" + material["strategy"]["teaching"]
        + "结合 error_profile 的纠正建议安排练习。随堂追问用这个方向，不要代答："
        + material["strategy"]["probe"]
    )
    if mode == "teach" and material.get("final_section"):
        instruction += " 本段要收束整节课，补足完整例题、反例和考场易错点。"
    emitted = False
    # Buffer individual sentences for hints so split tokens cannot leak a key.
    pending = ""

    def safe(sentence):
        if not answer or mode != "hint":
            return True
        if re.fullmatch(r"[\w.+-]{1,8}", answer, re.ASCII):
            return not re.search(
                r"(?<![A-Za-z0-9])" + re.escape(answer) + r"(?![A-Za-z0-9])",
                sentence,
                re.I,
            )
        return not any(
            engine.norm(p) in engine.norm(sentence)
            for p in engine.points(answer)
            if engine.norm(p)
        )

    def send(chunk):
        nonlocal emitted, pending
        if cancel.is_set() or not delta:
            return
        if mode != "hint":
            delta(chunk)
            emitted = True
            return
        pending += chunk
        while match := re.search(r"[。！？\n]", pending):
            piece, pending = pending[: match.end()], pending[match.end() :]
            if safe(piece):
                delta(piece)
                emitted = True

    response = providers.run(
        data, "tutor_live", material, cancel, instruction=instruction, on_delta=send
    )
    text = response.get("text", "").removeprefix("⚠️ ").strip()
    if response.get("provider") == "offline" or not text or not safe(text):
        return fallback, "offline", response.get("warning", "")
    if pending and delta and not cancel.is_set():
        delta(pending)
        emitted = True
    if not emitted and delta and not cancel.is_set():
        delta(text)
    if not any(s["cite"] in text for s in material["sources"]):
        text += "\n\n" + material["sources"][0]["cite"]
    return text, response["provider"], response.get("warning", "")


def _open(db, data, course, args):
    from . import tutor

    cid = args.get("id")
    if type(cid) is not int:
        raise ValueError("Expected concept id")
    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "tutor_live", args)
    row = db.execute(
        """SELECT id FROM tutor_sessions WHERE course=? AND concept_id=? AND mode='interactive'
           AND json_extract(lesson_json,'$.flow')='live' ORDER BY id DESC LIMIT 1""",
        (course, cid),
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
        dict(provider="offline", phase="handout"),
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
    if intent == "open":
        return _open(db, data, course, args)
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
    node, depth = _context(db, course, session, lesson, args)
    strict = tutor._mode(db, course) == "strict"
    cid, step = node["id"], session["current_step"]
    old_step = step
    phase, count = lesson["phase"], len(lesson["checks"])
    check = _current(lesson, step)
    q, answer = _reference(db, course, cid, check)
    message = (
        engine.required(args.get("message")) if intent in ("ask", "answer") else ""
    )
    pending, grade = [], None
    provider, warning, speak, fallback = "offline", "", "", ""
    turn_kind = "teach"
    if intent in ("next", "skip", "retry"):
        if intent == "retry":
            if phase != "listened" or not lesson["skipped"]:
                raise ValueError("Nothing to retry")
            step = lesson["skipped"][0]
        else:
            if intent == "skip":
                if strict or phase != "check":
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
            speak = "teach"
    elif intent in ("teach", "ask", "simplify", "example"):
        speak = intent
        if intent == "ask":
            pending.append((step, "student_reply", message, dict(followup=True)))
        turn_kind = "teach" if intent == "teach" else "followup"
    elif phase != "check":
        raise ValueError("No check pending")
    elif intent == "reveal":
        if lesson["attempts"] < 2 or lesson["seen_solution"]:
            raise ValueError("Try twice first")
        lesson["seen_solution"] = True
        pending.append(
            (
                step,
                "reveal",
                f"参考答案 · {answer}\n{q['analysis'] if q else ''} {check['cite']}\n请重新作答以完成本段。",
                dict(phase="solution"),
            )
        )
    elif intent == "answer":
        lesson["attempts"] += 1
        if q:
            grade = engine.mark_lines(q, message)
            correct = bool(grade["passed"])
        else:
            correct = engine.matches(message, answer)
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
            if step in lesson["skipped"]:
                lesson["skipped"].remove(step)
            if lesson.get("revisiting") or step == count:
                if lesson["skipped"]:
                    lesson["phase"] = "listened"
                else:
                    lesson["phase"] = "complete"
                    session["status"] = "completed"
            else:
                lesson["phase"] = "passed"
            speak, turn_kind = "feedback", "reveal"
            explanation = (
                q["analysis"]
                if q and q["analysis"]
                else lesson["sources"][0]["quote"][:250]
            )
            fallback = f"答对了。{answer} {check['cite']}\n\n{explanation}"
        else:
            speak, turn_kind = "hint", "hint"
            session["hint_tier"] = min(2, lesson["attempts"])
            fallback = _hint(check, q, lesson["attempts"], message)
    else:
        raise ValueError("Unknown classroom action")

    if speak:
        if not fallback:
            fallback = _handout(node, lesson, step, speak, message)
        material = _material(
            db, node, depth, lesson, step, previous, speak, message, args
        )
        material["final_section"] = step == count
    db.commit()
    if speak:
        content = fallback
        if not local_only and not args.get("offline"):
            content, provider, warning = _speak(
                data, material, speak, fallback, cancel, on_delta, answer
            )
        if not cancel.is_set() and on_delta and provider == "offline":
            on_delta(content)
        pending.append(
            (
                step,
                turn_kind,
                content,
                dict(
                    phase=speak,
                    provider=provider,
                    page_id=_current(lesson, step)["page_id"],
                ),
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
           AND (SELECT max(id) FROM tutor_turns WHERE session_id=?)=?""",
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
        ),
    ).rowcount:
        raise ValueError("Refresh stale lesson")
    for turn in pending:
        _save_turn(db, sid, *turn)
    if intent == "skip":
        learning_evidence.record(db, course, cid, "skipped")
    if intent == "reveal":
        learning_evidence.record(db, course, cid, "assisted", tag="hint_dependence")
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
            tag = learning_evidence.infer((grade or {}).get("mistake_tag"), message)
            learning_evidence.record(db, course, cid, "miss", tag=tag, attempt_id=aid)
            memory.trace(
                db, course, "live_miss", f"{check['stem'][:160]} · {message[:120]}", cid
            )
        elif lesson["phase"] == "complete":
            source = lesson["sources"][0]
            card = dict(definition=source["quote"], page_id=source["page_id"])
            # A hint can quote a student's wrong guess. Only put verified
            # corrections on a review card, even after an AI-led lesson.
            missed = {t["step"] for t in previous if t["kind"] == "hint"}
            corrections = []
            for step_no in sorted(missed)[-2:]:
                item = _current(lesson, step_no)
                row, key = _reference(db, course, cid, item)
                reason = row["analysis"] if row and row["analysis"] else ""
                corrections.append(
                    f"{item['stem'][:150]}\n{key[:160]} {reason[:140]} {item['cite']}"
                )
            if corrections:
                card["mistakes"] = "\n\n".join(corrections)
            learning_path.complete(
                db, course, cid, card=card, timezone=args.get("timezone")
            )
    result = tutor.public(db, course, sid, timezone=args.get("timezone"))
    if cancel.is_set():
        db.rollback()
        return dict(error="Cancelled")
    db.commit()
    return result | dict(provider=provider, warning=warning)
