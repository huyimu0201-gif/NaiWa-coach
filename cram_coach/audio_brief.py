"""Read-only commute scripts assembled from a course or its current FSRS queue."""

from datetime import UTC, datetime
from math import ceil
import re

from collections import Counter

from . import content_hygiene as hygiene
from . import engine, mastery, srs, study_cards
from .speech_text import spoken


# A script does not start lessons, materialize new cards, reveal sealed papers,
# submit reviews or invoke a model. Every turn retains its own evidence key.
_PUBLIC_PAGES = """SELECT p.id,p.filename,p.num,p.title,p.anchor,substr(p.body,1,2000) body
    FROM active_pages p WHERE p.course=?
    AND NOT EXISTS (SELECT 1 FROM paper_sealed x WHERE x.page_id=p.id)"""
_QUESTIONS = """SELECT q.id,q.page_id,q.stem,q.options,q.answer,q.analysis,q.label,
    p.filename,p.num,p.anchor FROM active_questions q
    JOIN active_pages p ON p.course=q.course AND p.id=q.page_id
    WHERE q.course=? AND NOT EXISTS (SELECT 1 FROM paper_sealed x WHERE x.page_id=q.page_id)"""
_LIMIT = 80
_TIPS = {
    "misread": (
        "小心读反了。再想一想，题目究竟让你求什么？",
        "Check exactly what the question asks for.",
    ),
    "calc_error": (
        "把最后一步反过来验算，特别留意符号和单位。",
        "Check your last step in reverse. Watch signs and units.",
    ),
    "forgot_formula": (
        "别只背公式。还要说清每个符号的意思。",
        "Name each quantity before applying the formula.",
    ),
    "wrong_method": (
        "换个解法以前，先检查它需要哪些条件。",
        "Check the assumptions before choosing a method.",
    ),
    "guessed": (
        "猜对也要再想一步，试着说出支持答案的理由。",
        "If you guessed, try to explain why the answer works.",
    ),
}


def _line(text, zh, question=False):
    if text.endswith(("?", "？", "!", "！", ".", "。")):
        return text
    if question and not re.search("[?？]", text):
        return text + ("？" if zh else "?")
    return text + ("。" if zh else ".")


def _tip(raw, tag, zh):
    if tag in _TIPS:
        return _TIPS[tag][0 if zh else 1]
    if re.search(r"用方格|核验.+面积", raw):
        return (
            "记得先统一每个小格的大小。大小不一，格数就不能直接拿来比较。"
            if zh
            else "Make sure all the squares represent the same area before counting."
        )
    if re.search(r"沿边|周长|半圈", raw):
        return (
            "注意区分长度和面积，最后用单位再检查一遍。"
            if zh
            else "Check whether the units describe length or area."
        )
    if re.search(r"每排|每行|方格|单位格", raw):
        return (
            "别只数完一排就停下来。每排有几个，一共有几排，这两个数都要用到。"
            if zh
            else "Don't stop at the first row. Count the rows and the number in each row."
        )
    if re.search(r"先.+再|顺序|步骤|两步|第一|第二", raw):
        return (
            "别把先后顺序弄反了。回想一下，中间有没有漏掉一步？"
            if zh
            else "Check the order of the steps. Did you skip one?"
        )
    if re.search(r"[=＝÷×+^]|\\frac|\\sqrt", raw):
        return (
            "别急着代数值，先确认符号的含义和公式的适用条件。"
            if zh
            else "Check the meaning of each symbol and when the formula applies."
        )
    if re.search(r"若|当|除非|如果|只有|条件|\bif\b", raw, re.I):
        return (
            "留意条件的方向。调换前提和结论，原文还支持吗？"
            if zh
            else "Watch the direction of the argument. Can you really reverse it?"
        )
    return (
        "别只记住关键词，试着用自己的话把依据也说清楚。"
        if zh
        else "Go beyond the keyword. Can you explain your reason in your own words?"
    )


def _follow_up(question, key, why, zh):
    """One reasoning or continuation check, only if the evidence supports it."""
    if why:
        return (
            question + ("你是怎么得出结果的？" if zh else " How did you get there?"),
            ("再听一遍依据。" if zh else "Here is the reasoning. ") + _line(why, zh),
        )
    parts = re.split(r"。|[.!]\s+(?=[A-Z])", key, maxsplit=1)
    if len(parts) == 2 and min(map(len, parts)) >= 8:
        start, rest = parts
        return (
            f"刚才听到，{start}。原文紧接着还说了什么？"
            if zh
            else f"We heard that {start}. What came next?",
            ("接下来是，" if zh else "The next point was ") + _line(rest, zh),
        )


def _turn(prompt, answer, zh, *, page=None, qid=None, cid=None, analysis="", tag=""):
    prompt, answer, analysis = (hygiene.clean(text) for text in (prompt, answer, analysis))
    if hygiene.missing_page_text(answer):
        return "empty_page"
    if any(hygiene.empty_page(text) or not hygiene.balanced(text) for text in (prompt, answer)):
        return "unanswerable"
    if len(prompt) > 4096 or len(answer) > 4096:
        return "too_long"
    question = spoken(prompt, zh)
    key = spoken(answer, zh)
    why = (
        spoken(analysis, zh)
        if len(analysis) <= 4096 and not hygiene.empty_page(analysis) and hygiene.balanced(analysis)
        else ""
    )
    if not question or not key or not re.search(r"[^\W_]", key):
        return "unanswerable"
    # Never splice two half-statements or truncate a formula to fit the budget.
    if _seconds(question + " " + key) > 63:
        return "too_long"
    if why == key or _seconds(why) > 25:
        why = ""
    reminder = _tip(prompt + " " + answer + " " + why, tag, zh)
    result = _line(key, zh)
    formula = hygiene.without_citations(hygiene.clean(page["anchor"])) if qid else ""
    if (
        formula
        and len(formula) < 80
        and hygiene.symbolic_formula(formula)
        and hygiene.balanced(formula)
        and formula not in prompt
        and formula not in answer
    ):
        result += ("原页上的公式是，" if zh else " The source formula is ") + _line(
            spoken(formula, zh), zh
        )
    if why:
        result += (" " if not zh else "") + _line(why, zh)
    if page is not None:
        source = engine.citation(page)[1:-1]
        source = re.sub(r"[\x00-\x1f<>[\]\x60*#|]", "", source)
    else:
        source = ("本地卡片 " if zh else "Local card ") + str(cid)
    question = _line(question, zh, question=True)
    return dict(
        question=question,
        answer=result,
        follow_up=_follow_up(question, key, why, zh),
        reminder=reminder,
        source=source,
        quote=hygiene.clean(page["stem"]) if qid else answer if page is not None else "",
        page_id=page["page_id" if qid else "id"] if page is not None else None,
        card_id=cid,
        question_id=qid,
    )


def _question(q, zh, *, cid=None, tag=""):
    if not q:
        return
    answer, _ = engine.reference(q)
    if hygiene.missing_page_text(hygiene.clean(answer)):
        return "empty_page"
    if not answer:
        return
    stem = hygiene.clean(q["stem"])
    prompt = stem.replace("写出两步", "说出两步") if zh else stem
    if q["options"]:
        choices = dict(re.findall(r"(?m)^([A-H])[.、．)）:：\s]\s*(.+)$", hygiene.clean(q["options"])))
        keys = re.sub(r"[\s,、，]", "", hygiene.clean(answer).upper())
        if choices and keys and all(k in choices for k in keys) and not any(
            hygiene.empty_page(text) for text in choices.values()
        ):
            answer = ("，" if zh else ", ").join(choices[k] for k in keys)
        else:
            return  # A standalone answer letter is useless without the choices.
        options = list(choices.values())
        if len(options) > 1:
            if zh:
                prompt += (
                    "是 " + "，".join(options[:-1]) + "，还是 " + options[-1] + "？"
                )
            else:
                prompt += (
                    " Is it " + ", ".join(options[:-1]) + " or " + options[-1] + "?"
                )
        unit = re.search(r"多少(平方米|厘米|毫米|千米|米|天|克|秒)", prompt)
        if zh and unit and re.fullmatch(r"\d+(\.\d+)?", answer):
            answer += " " + unit[1]
    return _turn(
        prompt,
        answer,
        zh,
        page=q,
        qid=q["id"],
        cid=cid,
        analysis=q["analysis"] or "",
        tag=tag,
    )


def _page(page, zh, cid=None):
    # Lecture-only courses still have usable material. Ask for an actual passage
    # and leave unsupported or empty pages out rather than inventing an answer.
    body = hygiene.clean(page["body"])
    passage = " ".join(list(hygiene.facts(page["body"], titles=(page["title"],), stop_at_question=True))[:3])
    if not passage:
        return "empty_page" if hygiene.empty_page(body) else "unanswerable"
    cue = re.split(r"[,，;；。]", hygiene.without_citations(hygiene.clean(page["anchor"] or page["title"])))[0]
    if cue == passage.strip("。.!") or len(cue) > 60:
        cue = hygiene.clean(page["title"])
    if hygiene.empty_page(cue) or len(cue) > 120:
        return
    prompt = (
        f"说到{cue}，原文提醒我们注意什么"
        if zh
        else f"What does the source say about {cue}"
    )
    return _turn(prompt, passage, zh, page=page, cid=cid)


def _card(db, course, row, zh, pool):
    cid = row["id"]
    latest = db.execute(
        "SELECT mistake_tag FROM review_logs WHERE card_id=? ORDER BY review_time_ms DESC,event_order DESC,id DESC LIMIT 1",
        (cid,),
    ).fetchone()
    tag = latest[0] if latest else ""
    if row["question_id"]:
        if row["question_id"] in pool.rejected or row["question_id"] in pool.held:
            return
        q = db.execute(
            _QUESTIONS + " AND q.id=?", (course, row["question_id"])
        ).fetchone()
        return _question(q, zh, cid=cid, tag=tag)
    front, back, kind = row["front"], row["back"], row["card_type"]
    page = None
    if kind in study_cards.KINDS:
        try:
            anchor = study_cards.get_anchor(db, course, cid)
        except LookupError:
            return
        if not anchor:
            return
        if anchor["page_id"] is not None:
            pid = anchor["page_id"]
            if pid in pool.pages:
                return
            page = db.execute(_PUBLIC_PAGES + " AND p.id=?", (course, pid)).fetchone()
            if (
                not page
                or anchor["page_version"] != study_cards._source(db, course, pid)[0]
            ):
                return
        if kind == "occlusion":
            index = anchor["target"]
            back = anchor["masks"][index]["label"]
            if not back:
                return
            front = re.sub(r" · \d+/\d+$", "", front)
            front = (
                f"回想图中第 {index + 1} 处，" if zh else f"Recall area {index + 1}. "
            ) + front
    elif row["concept_id"]:
        page = db.execute(
            _PUBLIC_PAGES
            + """ AND EXISTS (
                SELECT 1 FROM concept_pages cp JOIN concepts c ON c.id=cp.concept_id
                WHERE c.active AND c.course=p.course AND cp.page_id=p.id AND c.id=?
            ) AND '('||p.filename||' p.'||p.num||')'=? ORDER BY p.id LIMIT 1""",
            (course, row["concept_id"], row["source_ref"]),
        ).fetchone()
        if not page or page["id"] in pool.pages or page["id"] in pool.invalid_pages:
            return
        if kind in ("reasoning", "transfer"):
            # Recover the actual exercise behind a generated reasoning prompt.
            # Do not read template instructions or offer the key as a hint.
            for q in db.execute(
                _QUESTIONS + " AND q.page_id=? LIMIT 24", (course, page["id"])
            ):
                if q["stem"] and q["stem"] in front:
                    return _question(q, zh, cid=cid, tag=tag)
            return _page(page, zh, cid)
    else:
        return
    return _turn(front, back, zh, page=page, cid=cid, tag=tag)


def _candidates(db, course, today, zh, timezone, concept_id=None):
    from .verification import Pool

    pool = Pool(db, course)
    if today:
        for card in srs.due_cards(
            db, course, datetime.now(UTC), _LIMIT, timezone=timezone
        ):
            yield _card(db, course, card, zh, pool)
        return
    scope = (course, concept_id, concept_id, _LIMIT)
    for q in db.execute(
        _QUESTIONS
        + """ AND q.parent IS NULL AND q.label=''
            AND (? IS NULL OR q.concept_id=? OR (q.concept_id IS NULL AND
                q.page_id IN (SELECT page_id FROM concept_pages WHERE concept_id=?)))
            ORDER BY q.frequency DESC,q.id LIMIT ?""",
        (course, concept_id, concept_id, concept_id, _LIMIT),
    ):
        if q["id"] not in pool.held:
            yield None if q["id"] in pool.rejected else _question(q, zh)
    for card in db.execute(
        """SELECT * FROM available_cards WHERE course=? AND question_id IS NULL
           AND (? IS NULL OR concept_id=?)
           ORDER BY due_at,id LIMIT ?""",
        scope,
    ):
        yield _card(db, course, card, zh, pool)
    for page in db.execute(
        _PUBLIC_PAGES
        + """ AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.page_id=p.id)
            AND (? IS NULL OR p.id IN (SELECT page_id FROM concept_pages WHERE concept_id=?))
            ORDER BY p.id LIMIT ?""",
        scope,
    ):
        yield _page(page, zh)


def _seconds(text):
    # 220 CJK characters or 140 words per minute. The player times the silent
    # gap explicitly. Actual speaking speed depends on the installed voice.
    cjk = len(re.findall(r"[\u3400-\u9fff]", text))
    words = len(re.findall(r"[A-Za-z0-9]+", text))
    return (cjk / 220 + words / 140) * 60


def _script(intro, turns, outro, zh):
    speech = [intro]
    notes = [intro]
    sources = []
    for number, turn in enumerate(turns, 1):
        gap = turn["pause_seconds"]
        silence = f"留白 {gap} 秒" if zh else f"Pause for {gap} seconds"
        speech.extend([turn["question"] + "\n", turn["answer"], turn["reminder"]])
        notes.extend(
            [
                f"{number:02d} · {turn['question']}",
                silence,
                turn["answer"],
                turn["reminder"],
            ]
        )
        sources.append(f"{number:02d} · {turn['source']}")
    heading = "出处索引（不朗读）" if zh else "Sources (not spoken)"
    return "\n\n".join(speech + [outro]), "\n\n".join(
        notes + [outro, heading] + sources
    ) + "\n"


def generate(db, course, args):
    """Caller holds the read snapshot and closed-exam guard."""
    source, lang = args.get("source", "course"), args.get("lang", "zh")
    if source not in ("course", "today") or lang not in ("zh", "en"):
        raise ValueError("Invalid brief options")
    if "scope_id" in args:
        study_cards.check_scope(db, course, args)
    concept_id = args.get("concept_id")
    if concept_id is not None:
        if source != "course" or type(concept_id) is not int or not 0 < concept_id < 2**63:
            raise ValueError("Invalid topic brief")
        if not db.execute(
            "SELECT 1 FROM concepts WHERE course=? AND active AND id=?", (course, concept_id)
        ).fetchone():
            raise LookupError("Unknown topic")
    timezone = mastery.user_zone(args.get("timezone")).key
    zh = lang == "zh"
    intro = (
        "我们来做一轮听题回忆。每道题后面会留一段安静的时间。先在心里说出答案，再和原文对一对。"
        if zh
        else "Let's practise recall. After each question, use the silence to answer in your own words. Then check the answer and what to watch for."
    )
    outro = (
        "听到这里，哪道题让你犹豫了？记住那一题。回到书桌前，先不看答案，独立做一遍。"
        if zh
        else "Which question made you hesitate? When you get back to your desk, start with that one and solve it on your own."
    )
    seen, originals, turns = set(), [], []
    skipped = Counter()
    length = _seconds(intro + outro)

    def add(item, repeat):
        nonlocal length
        position = len(turns)
        if repeat:
            question, answer = item["follow_up"]
            if position == len(originals):
                question = (
                    "接下来，再回想几个细节。"
                    if zh
                    else "Now try to recall the details. "
                ) + question
            if position % 2:
                tip = (
                    "如果还有一点迟疑，记得回去核对这一步。"
                    if zh
                    else "If you hesitated, revisit this step later."
                )
            else:
                tip = (
                    "刚才说的内容，和原文一致吗？"
                    if zh
                    else "Did your answer match the source?"
                )
        else:
            ask = ("先听这道题，" if zh else "First, ") if not position else ""
            question = ask + item["question"]
            tip = item["reminder"]
            answer = ("答案是 " if zh else "The answer is ") + item["answer"]
        gap = 12 if repeat else 8
        duration = _seconds(" ".join((question, answer, tip))) + gap
        if length + duration > 295:
            return False
        turn = dict(
            item,
            question=question,
            answer=answer,
            reminder=tip,
            pause_seconds=gap,
            repeat=repeat,
        )
        del turn["follow_up"]
        turns.append(turn)
        length += duration
        return True

    for item in _candidates(db, course, source == "today", zh, timezone, concept_id):
        if not isinstance(item, dict):
            skipped[item or "unanswerable"] += 1
            continue
        if item["question"] in seen:
            skipped["duplicate"] += 1
            continue
        seen.add(item["question"])
        if length < 230 and add(item, False):
            originals.append(item)
        else:
            skipped["time_budget"] += 1
    # A short set gets one delayed retrieval round, at most.
    # Never claim a full-length session when there is too little evidence.
    if length < 180 and len(originals) >= 2:
        for item in originals:
            if (
                not item["follow_up"]
                or item["question"] == originals[-1]["question"]
                and len(turns) == len(originals)
            ):
                continue  # Don't loop the same fact just to pad the runtime.
            add(item, True)
            if length >= 220:
                break
    if not turns:
        intro = outro = ""
        text = markdown = ""
        length = 0
    else:
        text, markdown = _script(intro, turns, outro, zh)
    return dict(
        source=source,
        lang=lang,
        intro=intro,
        outro=outro,
        items=turns,
        estimated_seconds=ceil(length),
        count=len(originals),
        playable_count=len(turns),
        skipped_count=sum(skipped.values()),
        skipped_reasons=dict(skipped),
        text=text,
        markdown=markdown,
    )
