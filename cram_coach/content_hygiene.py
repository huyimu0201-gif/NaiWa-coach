"""Filter imported display text and extract whole, source-bound evidence."""

from html import unescape
import re
from unicodedata import normalize


EMPTY_PAGE = "原页无可提取文字"
LOW_CONFIDENCE = "暂未提炼到可靠要点"
OCR_LABEL = "⚠️ 图片转写（待核对）"
_NO_PAGE_TEXT = re.compile(
    r"(?:本页|原页|此页)?(?:无可提取的?文字|没有可提取的?文字|无可用(?:的)?文字)"
    r"|no (?:extractable|readable) text",
    re.I,
)
_NO_ANSWER = re.compile(
    r"no (?:available |reference )?answer|待补录|暂无(?:参考)?答案|无法作答", re.I
)
_HIDDEN_HTML = re.compile(r"<!--.*?-->|<(script|style)\b[^>]*>.*?</\1\s*>", re.I | re.S)
_HTML = re.compile(
    r"<(/?)(div|span|p|table|tbody|thead|tfoot|tr|td|th|br|hr|ul|ol|li|"
    r"b|i|u|em|strong|small|sup|sub|a|img|pre|code|section|article|html|head|body|"
    r"caption|font|figure|figcaption|blockquote|mark|math|mrow|mi|mo|mn|h[1-6])\b"
    r"""(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*?)?\s*/?>""",
    re.I,
)
_FIELD = re.compile(
    r"""(?<![\w])["']?(?:record[ _-]?id|page_id|question_id|attempt_id|card_id|"""
    r"""concept_id|source_id|file_id|scope_id|mistake_tag|qid|rowid)["']?\s*[:：=#]\s*"""
    r"""(?:"[^"]*"|'[^']*'|[\w.-]+)\s*[,，;；]?|"""
    r"\b(?:no_idea|forgot_formula|wrong_method|calc_error|misread|guessed|too_slow)\b"
    r"|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b",
    re.I,
)
_NOISE = re.compile(r"[\ufffd\u0080-\u009f\ue000-\uf8ff\U000f0000-\U0010fffd]|(?:Ã.|Â.|â..){2,}")
_MATH_MARK = re.compile(r"\\.|\${1,2}")
_PRICE = re.compile(r"\d+(?:[.,]\d+)*(?=\s|[。！？，、]|$)")
_CODE = re.compile(
    r"^\s*[>#]?\s*(?:select|insert|update|delete|where|from|join|create|alter|"
    r"def|class|import|return|if|elif|else|while|for)\b", re.I
)
_FENCE = re.compile(r"^\s*(~{3,}|\x60{3,})")
_ENTITY = re.compile(r"&(?:#(?:\d+|[xX][a-fA-F\d]+)|[a-zA-Z][a-zA-Z\d]+);")
_FILENAME = re.compile(
    r"(?<![\w.])[\w.-]+\.(?:pdf|docx?|pptx?|xlsx?|md|txt|png|jpe?g|webp)\b",
    re.I,
)
_CITE = re.compile(r"[(（\[][^\n()（）\[\]]+?\s+p\.\s*\d+\s*[)）\]]", re.I)
_BOILERPLATE = re.compile(
    r"^(?:各有关|各单位|附件\b|目录|免责声明|版权|特此通知|发布单位|印发单位|报送单位|"
    r"文件编号|发文机关|抄送|版权所有|第\s*[一二三四五六七八九十\d]+\s*[页章节]|"
    r"page\s+\d|copyright|notice\b|table of contents|(?:https?://|www\.)|"
    r"(?:title|course|category|source|type|pages|ocr|filename)\s*[:：]|---$)",
    re.I,
)
_FILLER = re.compile(
    r"^(?:今天[，,\s]|今天(?:我们|召开|请)|大家好|各位(?:好|同志|领导|来宾)|同志们|"
    r"朋友们|女士们|先生们|很高兴|欢迎|感谢|首先(?:我|向|对)|刚才[，,]|说[，,：:]|"
    r"good (?:morning|afternoon|evening)\b|hello\b|welcome\b|thank you\b)"
    r"|(?:我们|在这里|代表).{0,16}(?:召开|举行).{0,55}(?:会议|座谈|大会)|表示.{0,8}感谢",
    re.I,
)
_STEM = re.compile(
    r"[?？]|_{3,}|^(?:题干|问题|练习|例题|试题|Q(?:uestion)?\s*\d*|"
    r"[A-H]|答案|参考答案|解析|解答|Answer|Analysis|Solution)\s*[:：.、)）]"
    r"|^(?:\d+\s*[.、)）]\s*)?(?:请(?:问|说明|简述|计算|选择|判断|写出|回答)|"
    r"试(?:述|求|分析|计算)|简述|论述|写出|指出|根据题意|下列|以下哪|关于.{1,50}(?:正确|错误)的是|"
    r"which\b|what\b|calculate\b|choose\b|explain\b|describe\b|find\b)"
    r"|(?:求(?:出)?.{0,18}(?:多少|大小|数值|长度|面积|概率)|(?:正确|错误|不正确)的是|"
    r"(?:计算|求出|证明)[下上]列|是多少|多少[米元个天分]|[应可]选何项)\s*[。.!！]?$",
    re.I,
)
_PREDICATE = re.compile(
    r"等于|是|指|为|在于|包括|分为|采用|适用|表示|由.{1,35}组成|通过|根据|"
    r"需要|必须|应当|不得|禁止|至少|至多|有助于|才能|导致|表明|称为|具有|决定|"
    r"须|可用于|保持|发生|提供|确认|完成|用于|"
    r"\b(?:is|are|means?|has|have|applies?|includes?|requires?|must|can|equals?|provides?)\b",
    re.I,
)
_DANGLING = re.compile(
    r"(?:[，,、；;:：…/\\=＝×÷+\-]|(?:例如|以及|或者|以及其|如下|包括|根据|取决于)|"
    r"\b(?:and|or|the|of|because|when|with|in|as|to))\s*$",
    re.I,
)
_CONDITION_PREFIX = re.compile(
    r"^(?:适用条件|适用范围|前提|条件|假设|assumptions?|conditions?)\s*[:：]", re.I
)
_ANCHOR_PREFIX = re.compile(r"^(?:公式|锚点|anchor|formula)\s*[:：]\s*", re.I)
_FORMULA = re.compile(r"[^=＝≈∝]{1,40}\s*[=＝≈∝]\s*[^=＝≈∝]+(?:[=＝≈∝][^=＝≈∝]+)*")
_TERMS = re.compile(r"[a-z][a-z0-9-]{2,}|[\u3400-\u9fff]+")
_STOP_TERMS = {
    "与",
    "以及",
    "关于",
    "相关",
    "理论",
    "知识",
    "解析",
    "基本",
    "依据",
    "概述",
    "一个",
    "the",
    "and",
    "for",
    "with",
}
_BRACKETS = dict(zip("([{（【《〈「『“‘\"'", ")]}）】》〉」』”’\"'"))


def key(text):
    # Compatibility folding conflates x² with x2, and case matters for SI units.
    return re.sub(r"\s+", "", normalize("NFC", text))


def empty_page(text):
    return not text or missing_page_text(text) or bool(_NO_ANSWER.search(text))


def missing_page_text(text):
    return bool(_NO_PAGE_TEXT.search(text))


def page_state(text, *, ocr=False, sealed=False, pending=False):
    """Classify the public layer without inventing substitute page content."""
    if sealed:
        return "restricted"
    text = text or ""
    if pending or OCR_LABEL in text:
        return "pending_review"
    if ocr:
        return "scan"
    if not text.strip() or (
        missing_page_text(text)
        and not _NO_PAGE_TEXT.sub("", clean(text)).strip(" \t\n。.!！()（）[]【】")
    ):
        return "empty"
    return "low_density" if len("".join(text.split())) < 40 else "text"


def _html_separator(tag, closing, mark_headings):
    if tag in ("sup", "sub"):
        return "}" if closing else "^{" if tag == "sup" else "_{"
    if re.fullmatch(r"h[1-6]", tag):
        return "\n# " if mark_headings and not closing else "\n"
    if tag in {
        "div",
        "p",
        "tr",
        "br",
        "li",
        "section",
        "hr",
        "pre",
        "article",
        "blockquote",
    }:
        return "\n"
    return " " if closing and tag in {"td", "th"} else ""


def _blocks(text):
    prose = []
    fence = ""
    for line in text.splitlines():
        marker = _FENCE.match(line)
        if fence or marker or _CODE.match(line) or line.count("\x60") >= 2:
            if prose:
                yield False, "\n".join(prose)
                prose.clear()
            if marker and not fence:
                fence = marker[1]
            elif fence and line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                fence = ""
            yield True, line
        else:
            prose.append(line)
    if prose:
        yield False, "\n".join(prose)


def clean(text, *, mark_headings=False):
    """Filter display prose only. Literal source examples are never HTML."""
    lines = []
    for literal, block in _blocks(text or ""):
        if literal:
            lines.append(block)
        else:
            lines.extend(_clean_prose(block, mark_headings))
    return "\n".join(lines)


def _math_balanced(text):
    if "$" not in text:
        return True
    opening = None
    for mark in _MATH_MARK.finditer(text):
        if mark[0].startswith("\\"):
            continue
        if opening is None:
            opening = mark
        elif opening[0] == mark[0]:
            opening = None
        else:
            return False
    return opening is None or (opening[0] == "$" and bool(_PRICE.match(text, opening.end())))


def page_warnings(text):
    """Identify damaged prose without rewriting any page or citation offsets."""
    if "$" not in text and not _NOISE.search(text):
        return
    prose = "\n".join(block for literal, block in _blocks(text) if not literal)
    if _NOISE.search(prose):
        yield "garbled_text"
    if not _math_balanced(prose):
        yield "unpaired_math"


def _clean_prose(text, mark_headings):
    # Decode entities after parsing actual markup. A literal a&lt;b&gt;c is a
    # comparison, and a bare <b> is ambiguous without a matching close tag.
    text = _HIDDEN_HTML.sub("", text)
    markup = {"br", "hr", "img"} | {
        match[2].lower() for match in _HTML.finditer(text) if match[1]
    }
    text = _HTML.sub(
        lambda m: _html_separator(m[2].lower(), bool(m[1]), mark_headings)
        if m[2].lower() in markup else m[0], text
    )
    for line in text.splitlines():
        line = _ENTITY.sub(lambda m: unescape(m[0]), line)
        line = _FIELD.sub("", line)
        line = re.sub(r"[\x00-\x08\x0b-\x1f\x7f\u200b\ufeff]", "", line)
        line = line.strip()
        if (
            line
            and not _NOISE.search(line)
            and not re.fullmatch(r"[|·#_=-]{3,}", line)
        ):
            yield line


_SHEET_LINK = re.compile(r"!?\[([^\]\n]*)\]\s*\((?:https?://|www\.)[^\n)]*\)?", re.I)
_SHEET_URL = re.compile(
    r"(?:https?://|www\.)[^\s<>\[\]（）。，；！？]+|"
    r"(?:[?&]|&amp;)(?:wfr|from|utm_\w+|spm|source|ref|share_token)=[^\s<>\[\]（）。，；！？]+",
    re.I,
)


def sheet_text(value, *, keep_filename=False):
    """Plain text for print only. Never edit source evidence or literal code views."""
    text = _SHEET_LINK.sub(r"\1", unescape(value or ""))
    text = _SHEET_URL.sub("", text)
    text = re.sub(r"(?m)^[ \t]*(?:#{1,6}|•+)[ \t]*", "", text)
    # A leading minus, an inequality and an exponent carry mathematical meaning.
    text = re.sub(r"^[-*>]\s+(?=[\u3400-\u9fff])", "", text)
    text = re.sub(r"(?<=[a-zA-Z0-9)])\*\*(?=[+-]?[a-zA-Z0-9(])", "^", text)
    text = re.sub(r"\*{2,}|_{2,}|~{2,}|\x60+|!\[", "", text)
    text = _ENTITY.sub("", clean(text))
    if not keep_filename:
        text = without_citations(text)
    text = " ".join(text.split()).strip(" *#|·")
    if not balanced(text):
        text = text.strip(" []")
    return text if balanced(text) and not empty_page(text) else ""


def without_citations(text, filename=""):
    text = _CITE.sub("", text)
    if filename:
        text = re.sub(re.escape(filename), "", text, flags=re.I)
    return _FILENAME.sub("", text).strip(" \t|·")


def balanced(text):
    stack = []
    for i, char in enumerate(text):
        if (
            char in "'’"
            and 0 < i < len(text) - 1
            and re.fullmatch(r"[A-Za-z]['’][A-Za-z(]", text[i - 1 : i + 2])
        ):
            continue
        if stack and char == stack[-1]:
            stack.pop()
        elif char in _BRACKETS:
            stack.append(_BRACKETS[char])
        elif char in _BRACKETS.values():
            return False
    return not stack and _math_balanced(text)


def kind(text, *, titles=()):
    if empty_page(text) or _BOILERPLATE.search(text):
        return "boilerplate"
    if _FILLER.search(text):
        return "filler"
    if text.startswith("|") or _STEM.search(text):
        return "question"
    if text.startswith("#") or (
        any(key(text.rstrip("。.!")) == key(t) for t in titles if t)
        and not formula(text)
    ):
        return "heading"
    return "body"


def formula(text):
    expression = text.strip("$ ").rstrip("。.")
    return bool(_FORMULA.fullmatch(expression) and not _DANGLING.search(expression))


def facts(text, *, titles=(), filename="", limit=240, stop_at_question=False):
    """Yield intact prose or equations, preserving the order on the source page."""
    for line in clean(text, mark_headings=True).splitlines():
        line = without_citations(line, filename).lstrip("• ").strip()
        category = kind(line, titles=titles)
        if category == "question" and stop_at_question:
            break
        if category != "body":
            continue
        line = _ANCHOR_PREFIX.sub("", line)
        for sentence in re.split(r"(?<=[。！？])\s*|(?<=[.!?])\s+", line):
            sentence = sentence.strip()
            core = sentence.rstrip("。.!！")
            if (
                not 4 <= len(sentence) <= limit
                or kind(sentence, titles=titles) != "body"
                or not balanced(sentence)
                or _DANGLING.search(core)
            ):
                continue
            if formula(sentence):
                yield sentence
            elif len(core) >= 8 and (
                _PREDICATE.search(core)
                or _CONDITION_PREFIX.search(core)
                and sentence != core
                or not re.search(r"[\u3400-\u9fff]", core)
                and sentence != core
                and len(core.split()) >= 4
            ):
                yield sentence


def matches_topic(text, title):
    """Require a named term, or two overlapping Han bigrams for longer labels."""
    title, text = title.casefold(), text.casefold()
    if key(title) and key(title) in key(text):
        return True
    fragments = [term for term in _TERMS.findall(title) if term not in _STOP_TERMS]
    for term in fragments:
        if len(term) >= 2 and re.search(r"[\u3400-\u9fff]", term):
            if term in text:
                return True
            pairs = {term[i : i + 2] for i in range(len(term) - 1)} - _STOP_TERMS
            if sum(pair in text for pair in pairs) >= 2:
                return True
        elif re.search(r"\b" + re.escape(term) + r"\b", text):
            return True
    return False


def topic_facts(text, title, **options):
    for fact in facts(text, titles=(title,), **options):
        if matches_topic(fact, title) or symbolic_formula(fact):
            yield fact


def symbolic_formula(text):
    expression = re.sub(r"\\(?:mathrm|text)\{[a-zA-Z]{1,8}\}|\\[A-Za-z]+", "", text)
    return formula(text) and not re.search(r"[\u3400-\u9fff]|[A-Za-z]{3,}", expression)


def source_facts(source, title):
    if "body_evidence" in source and not source.get("legal_update"):
        return source["body_evidence"]
    return list(topic_facts(source["quote"], title))


def source_note(sources, *, english=False):
    message = "No reliable points extracted" if english else LOW_CONFIDENCE
    citations = list(dict.fromkeys(src["cite"] for src in sources if src.get("cite")))
    return "\n\n".join([message, *citations])
