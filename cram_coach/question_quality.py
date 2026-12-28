"""Fail closed on partial question extractions without modifying source pages."""

import re
from unicodedata import normalize

from . import engine


_TRUNCATED = re.compile(r"(?:\.{2,}|…|⋯)\s*[\s?!。:)\]】]*$")
_NOISE = re.compile(
    r"^(?:目录|附件|通知|各有关|版权|姓名|学号|第\s*[\d一二三四五六七八九十]+\s*[页章节]|"
    r"page\s*\d|copyright\b|table of contents|notice\b|(?:单项?|多项?)?选择题\s*[（(]?\s*共)"
    r"|(?:印发|报送|免责声明|版权所有|下载地址|https?://|关于.+的通知|"
    r"参考答案\s*[:：]|(?:^|\n)(?:答案|解析|Answer|Analysis)\s*[:：])",
    re.I,
)
_TASK = re.compile(
    r"[?？]|_{2,}|\(\s*\)|\[\s*\]|(?:请|试)?(?:简述|阐述|说明|解释|计算|写出|列举|列出|"
    r"比较|分析|判断|证明|求解|推导|给出|指出|辨析|描述|论述|选出|概括|复述|画出|"
    r"何为|为何|怎么|怎样|什么|哪个|哪一|哪些|多少|如何|是否)|(?:^|[，。,\s])求.{2,}|"
    r"\b(?:what|why|which|when|how|where|who|explain|state|describe|name|calculate|"
    r"compute|determine|solve|compare|define|list|identify|choose|select|pick|prove|show|find|recall)\b",
    re.I,
)
_CHOICE = re.compile(
    r"选择题|单选|多选|下列(?!材料|代码|汇总|文本|案例|数据|条件|图)|以下哪|哪[一几]项|选项|which (?:one|of)|choose|select|pick|multiple choice",
    re.I,
)
_OPTION = re.compile(r"^\s*([A-H])\s*[.、):]\s*(.+)$")
_HEADING = re.compile(
    r"^(?:[一二三四五六七八九十\d]+[.、]\s*)?"
    r"(?:(?:单项?|多项?)?选择题|填空题|判断题|简答题|计算题|使用说明|答题说明|"
    r"multiple choice(?: questions?)?|questions?|instructions?)\s*[:.]?$",
    re.I,
)


def valid(row):
    """Accept sqlite3.Row or dict. Type hints cannot override missing content."""
    fields = set(row.keys())
    stem = normalize("NFKC", row["stem"] or "").strip() if "stem" in fields else ""
    options = (row["options"] or "") if "options" in fields else ""
    answer = (row["answer"] or "").strip() if "answer" in fields else ""
    if (
        not stem
        or _TRUNCATED.search(stem)
        or _NOISE.search(stem)
        or _HEADING.fullmatch(stem)
    ):
        return False
    if len(re.sub(r"[\W_]", "", stem)) < 2:
        return False
    kind = next(
        (row[k] for k in ("format", "question_type", "type", "kind") if k in fields),
        "",
    )
    if kind in (
        "fill",
        "fill_blank",
        "fill_in_the_blank",
        "term",
        "blank",
        "cloze",
    ) or re.search(r"填空|fill (?:in )?the blank", stem, re.I):
        if not re.search(r"_{2,}|\(\s*\)|\[\s*\]", stem):
            return False
    if options:
        if not isinstance(options, str):
            return False
        lines = [
            _OPTION.fullmatch(s)
            for s in normalize("NFKC", options).splitlines()
            if s.strip()
        ]
        if not 2 <= len(lines) <= 8 or not all(lines):
            return False
        labels = "".join(m[1] for m in lines)
        values = {m[2].strip().casefold() for m in lines}
        if (
            labels != "ABCDEFGH"[: len(lines)]
            or len(values) != len(lines)
            or any(not s or _TRUNCATED.search(s) or _NOISE.search(s) for s in values)
        ):
            return False
        letters = re.sub(r"[\s,、，]", "", answer.upper())
        if re.fullmatch("[A-H]+", letters) and not set(letters) <= set(labels):
            return False
        return bool(_TASK.search(stem) or _CHOICE.search(stem) or kind == "true_false")
    if (
        kind in ("choice", "mcq", "single_choice", "multi_choice", "multiple_choice")
        or _CHOICE.search(stem)
        or re.fullmatch("[A-H](?:[,、 ]?[A-H])*", answer)
    ):
        return False
    return bool(engine.arithmetic(stem) or _TASK.search(stem))
