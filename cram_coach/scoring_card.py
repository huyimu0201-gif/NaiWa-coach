"""Single-section finals handouts, with a compact grounded offline fallback."""

import re

from . import adaptive_checks

SECTION = "考场得分卡"
OBJECTIVE = "根据剩余时间和薄弱处，优先解释最能帮助学生得分的条件或步骤。"
VOICE = """当前是期末冲刺。按学生的时间和目标取舍，开头先讲眼下最值得做的事。
可组织成得分卡、例题或答疑，按学科和学生要求决定。指出哪些步骤可以稍后再看。
用给出的资料支持考点，不编造考频和分值。"""


def handout(node, sources, lang="zh"):
    en = lang == "en"
    title = node["title"][:26]
    facts = []
    for src in sources:
        for line in src["quote"].splitlines():
            if adaptive_checks._BOILERPLATE.search(line.strip()) or re.search(
                r"[?？]|____", line
            ):
                continue
            for fact in re.split(r"[。；;]|(?<=\.)\s+", line):
                fact = fact.strip(" \t#•-")
                if (
                    fact
                    and (fact != title or re.search(r"[=＝]", fact))
                    and len(fact) <= 72
                ):
                    facts.append((fact, src["cite"]))
    # Prefer an intact formula or proposition over a page heading. Keep the
    # citation with the fact and never turn a partial quotation into a rule.
    rule, cite = next(
        (f for f in facts if re.search(r"=|＝|是|指|应|须|为|包括|，|\bis\b", f[0])),
        facts[0] if facts else ("", sources[0]["cite"]),
    )
    if match := re.fullmatch(r"(.{1,20}?)\s*[=＝]\s*(.{1,30})", rule):
        lhs, rhs = (part.strip() for part in match.groups())
        points = [f"确定所求量 {lhs}", f"列式 {rule}", "统一单位后代入并回验"]
        trap = (
            "先确认运算顺序，别把乘法写成加法。"
            if re.search(r"[×*·]", rhs)
            else "代入前检查单位和括号。"
        )
        wording = f"根据题设，{lhs} = {rhs}。"
        test = f"由已知量求出 {lhs}。"
        if en:
            test = f"Find {lhs} from the given quantities."
            points = [
                f"Identify {lhs}",
                f"Set up {rule}",
                "Match the units and check by substitution",
            ]
            wording = f"Using the given quantities, {lhs} = {rhs}."
            trap = "Check the units and order of operations before substituting."
    else:
        parts = [p for p in re.split(r"[,，、]", rule) if 2 <= len(p) <= 27]
        points = list(dict.fromkeys(parts))[:3]
        prompts = (
            (
                "Identify the subject",
                "Check each condition",
                "Use the source terminology",
            )
            if en
            else ("辨明适用对象", "逐项核对成立条件", "用原文术语写出结论")
        )
        for prompt in prompts:
            if len(points) >= 3:
                break
            points.append(prompt)
        test = f"识别「{title}」的适用条件与结论。"
        wording = (
            rule.rstrip(".") + "。" if rule else "本页缺少完整表述，请核对原页后作答。"
        )
        qualifier = re.search(
            r"仅当|只有|不得|除非|不包括|至少|至多|应当|可以|必须|不得", rule
        )
        trap = (
            f"不要漏写「{qualifier[0]}」这一限定。"
            if qualifier
            else "不要把必要条件当成充分条件。"
        )
        if en:
            test = f"Identify when {title} applies."
            wording = (
                rule.rstrip(".") + "."
                if rule
                else "Check the original page for the full statement."
            )
            trap = "A necessary condition alone may be insufficient."
    bullets = "\n".join(f"- **{p}**" for p in points)
    if en:
        return (
            f"**What is tested** {test}\n\n**Scoring points**\n{bullets}"
            f"\n\n**Exam wording** {wording}\n\n**Exam trap** {trap}\n\n{cite}"
        )
    return (
        f"**一句话考什么**　{test}\n\n**踩分关键词 / 步骤分清单**\n{bullets}"
        f"\n\n**考场得分原话**　{wording}\n\n**高频踩坑**　{trap}\n\n{cite}"
    )
