"""Bounded, local rendering of study prose for a plain-text speech engine."""

import html
import re


# No evaluation or general TeX interpreter. Unsupported layout commands and
# nonverbal blocks (code, diagrams, matrices) don't belong on the speech track.
_SYMBOLS = {
    "times": "×",
    "cdot": "×",
    "div": "÷",
    "pm": "±",
    "le": "≤",
    "leq": "≤",
    "ge": "≥",
    "geq": "≥",
    "ne": "≠",
    "neq": "≠",
    "approx": "≈",
    "to": "→",
    "rightarrow": "→",
    "Rightarrow": "⇒",
    "infty": "∞",
    "pi": "π",
    "alpha": "α",
    "beta": "β",
    "gamma": "γ",
    "theta": "θ",
    "delta": "δ",
    "lambda": "λ",
    "Delta": "Δ",
    "mu": "μ",
    "omega": "ω",
    "sigma": "σ",
    "epsilon": "ε",
    "varepsilon": "ε",
    "phi": "φ",
    "varphi": "φ",
    "rho": "ρ",
    "eta": "η",
    "nu": "ν",
    "tau": "τ",
    "partial": "∂",
    "in": "∈",
    "notin": "∉",
    "sum": "∑",
    "int": "∫",
    "lim": "lim",
    "sin": "sin",
    "cos": "cos",
    "tan": "tan",
    "ln": "ln",
    "log": "log",
}
_WORDS = {
    "×": ("乘以", "times"),
    "÷": ("除以", "divided by"),
    "+": ("加", "plus"),
    "-": ("减", "minus"),
    "±": ("加减", "plus or minus"),
    "=": ("等于", "equals"),
    "≤": ("小于等于", "is at most"),
    "≥": ("大于等于", "is at least"),
    "≠": ("不等于", "does not equal"),
    "≈": ("约等于", "is about"),
    ">": ("大于", "is greater than"),
    "<": ("小于", "is less than"),
    "→": ("趋向", "approaches"),
    "⇒": ("推出", "implies"),
    "∞": ("无穷", "infinity"),
    "π": ("派", "pi"),
    "α": ("阿尔法", "alpha"),
    "β": ("贝塔", "beta"),
    "γ": ("伽马", "gamma"),
    "θ": ("西塔", "theta"),
    "δ": ("德尔塔", "delta"),
    "λ": ("兰姆达", "lambda"),
    "Δ": ("德尔塔", "delta"),
    "μ": ("缪", "mu"),
    "ω": ("欧米伽", "omega"),
    "σ": ("西格玛", "sigma"),
    "φ": ("斐", "phi"),
    "ρ": ("柔", "rho"),
    "ε": ("艾普西隆", "epsilon"),
    "η": ("伊塔", "eta"),
    "ν": ("纽", "nu"),
    "τ": ("陶", "tau"),
    "∂": ("偏导", "partial"),
    "∈": ("属于", "belongs to"),
    "∉": ("不属于", "does not belong to"),
    "∑": ("求和", "sum"),
    "∫": ("积分", "integral"),
    "lim": ("极限", "limit"),
    "sin": ("正弦", "sine"),
    "cos": ("余弦", "cosine"),
    "tan": ("正切", "tangent"),
    "ln": ("自然对数", "natural log"),
    "log": ("对数", "log"),
}
_SIGNS = re.compile(
    "["
    + re.escape("".join(k for k in _WORDS if len(k) == 1))
    + r"]|\b(?:sin|cos|tan|ln|log|lim)\b"
)
_GROUP = r"\{([^{}]+)\}"
_BOUND = r"(?:\{([^{}]+)\}|([A-Za-z0-9∞π]))"


def _limits(m, zh):
    name = _WORDS[m[1]][0 if zh else 1]
    lo, hi = m[2] or m[3], m[4] or m[5]
    return f" 从 {lo} 到 {hi} {name}，" if zh else f" {name} from {lo} to {hi}, "


def _math(text, zh):
    text = re.sub(r"\\([A-Za-z]+)", lambda m: _SYMBOLS.get(m[1], m[0]), text)
    text = re.sub(r"\\(?:left|right|[,;!]|[()[\]])", "", text)
    text = text.replace("²", "^2").replace("³", "^3").replace("−", "-")
    text = (
        text.replace(">=", "≥").replace("<=", "≤").replace("!=", "≠").replace("＝", "=")
    )
    text = re.sub(r"(?<=[A-Za-z0-9)])\s*[*⋅]\s*(?=[A-Za-z0-9(])", " × ", text)
    text = re.sub(r"(?<=\d)\s*(?=\()", " × ", text)
    text = re.sub(r"(?<=[A-Za-z0-9)])\s*/\s*(?=[A-Za-z0-9(])", " ÷ ", text)
    text = re.sub(r"(\d+(?:\.\d+)?)\s*\\?%", r"百分之\1" if zh else r"\1 percent", text)
    text = re.sub(
        r"([∫∑])\s*_\s*" + _BOUND + r"\s*\^\s*" + _BOUND, lambda m: _limits(m, zh), text
    )
    text = re.sub(
        r"lim\s*_\s*" + _GROUP,
        r" 当 \1 时的极限 " if zh else r" the limit as \1, ",
        text,
    )
    text = re.sub(
        r"\\sqrt\[3\]\s*" + _GROUP,
        r" (\1) 的立方根 " if zh else r" cube root of (\1) ",
        text,
    )
    text = re.sub(r"\\[dt]?frac\s*([0-9A-Za-z])([0-9A-Za-z])", r"\\frac{\1}{\2}", text)
    for _ in range(6):
        before = text
        text = re.sub(
            r"\\(?:text|mathrm|mathbf|mathit|operatorname)\s*" + _GROUP, r" \1 ", text
        )
        text = re.sub(
            r"\\[dt]?frac\s*" + _GROUP + r"\s*" + _GROUP,
            r" (\2) 分之 (\1) " if zh else r" (\1) over (\2) ",
            text,
        )
        text = re.sub(
            r"\\sqrt\s*" + _GROUP,
            r" 根号 (\1) " if zh else r" square root of (\1) ",
            text,
        )
        text = re.sub(
            r"\^\s*(?:\{2\}|2(?!\d))", " 的平方 " if zh else " squared ", text
        )
        text = re.sub(r"\^\s*(?:\{3\}|3(?!\d))", " 的立方 " if zh else " cubed ", text)
        text = re.sub(
            r"([_^])\s*(?:\{([^{}]+)\}|([A-Za-z]|[+-]?\d+))",
            lambda m: _index(m[1], m[2] or m[3], zh),
            text,
        )
        if text == before:
            break
    text = re.sub(r"\\[A-Za-z]+", " ", text)
    # Keep grouping audible in common equations such as P = 2(a+b).
    text = re.sub(
        r"[(（]([^()（）]+?)\+([^()（）]+?)[)）]",
        r" \1 与 \2 的和 " if zh else r" the sum of \1 and \2 ",
        text,
    )
    text = re.sub(
        r"[(（]([^()（）]+?)-([^()（）]+?)[)）]",
        r" \1 与 \2 的差 " if zh else r" the difference between \1 and \2 ",
        text,
    )
    text = re.sub(r"=\s*[?？]", "等于多少？" if zh else " equals what?", text)
    text = re.sub(r"(?<=[a-zA-Z])-(?=[a-zA-Z]{2,}\b)", " ", text)
    text = re.sub(r"(?<![A-Za-z0-9)])-(?=\d)", "负" if zh else "negative ", text)
    return _SIGNS.sub(lambda m: " " + _WORDS[m[0]][0 if zh else 1] + " ", text)


def _index(mark, value, zh):
    if mark == "_":
        return f" 下标 {value} " if zh else f" sub {value} "
    return f" 的 {value} 次方 " if zh else f" to the power of {value} "


def spoken(raw, zh=True):
    """Strip formatting, citations and addresses before estimating duration."""
    text = html.unescape((raw or "")[:4096])
    text = re.sub(r"(?s)(?:\x60{3}|~~~).*?(?:\x60{3}|~~~|\Z)", " ", text)
    text = re.sub(
        r"(?is)<(style|script|svg)\b[^>]*>.*?</\1>|</?[a-zA-Z][a-zA-Z0-9]*(?:\s+[^>\n]{0,200})?/?>",
        " ",
        text,
    )
    text = re.sub(r"(?s)\\begin\{([a-zA-Z*]+)\}.*?\\end\{\1\}", " ", text)
    text = re.sub(r"(?i)[(\[][^\n\])]{1,180}\bp\.\s*\d+[)\]]", " ", text)
    text = re.sub(r"!?\[([^\]\n]*)\]\([^)\n]*\)", r" \1 ", text)
    text = re.sub(
        r"(?:https?://|www\.|[a-zA-Z]:[\\/]|/(?:home|Users|tmp)/)\S+", " ", text
    )
    text = re.sub(
        r"(?im)^\s*(?:[#>]+|[-*+] |(?:anchor|analysis|answer|原页依据)[:：])", "", text
    )
    text = re.sub(r"(?m)^[|:\- ]+$", " ", text)
    text = re.sub(r"(?<![\w)])(\*{1,2}|_{1,2})([^\n*_]+?)\1(?!\w)", r"\2", text)
    text = _math(text, zh)
    text = re.sub(r"\s*[\n|；;]+\s*", "，" if zh else ", ", text)
    text = re.sub(r"[^\w\s，。、！？：,.!?:'’]+|_+", " ", text)
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"([。！？，.!?,])[,，]+|\s+([。！？，.!?,])", r"\1\2", text)
    if zh:
        text = re.sub(r"(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])", "", text)
    return text.strip(" ,，.。:：")
