"""Small, non-executable grammar for checkable answer keys and arithmetic."""

from dataclasses import dataclass
from fractions import Fraction
import re
import unicodedata


_DECIMAL = (
    r"[+-]?(?:[0-9]{1,100}(?:\.[0-9]{1,100})?|\.[0-9]{1,100})(?:[eE][+-]?[0-9]{1,3})?"
)
_QUANTITY = re.compile(
    rf"({_DECIMAL}(?:/[1-9][0-9]{{0,99}})?)\s*"
    r"(%|[A-Za-zμΩ°一-鿿]+(?:\^?-?[23])?(?:/[A-Za-zμΩ]+(?:\^?-?[23])?)?)?"
)
_BINARY = re.compile(rf"({_DECIMAL})\s*([+*/-])\s*({_DECIMAL})")
_STEM_LABEL = re.compile(r"^(?:答(?:案)?|结果|answer)\s*[:：]\s*", re.I)
_LETTERS = re.compile(r"[a-h](?:[ ,、]*[a-h]){0,7}", re.I | re.ASCII)
_BOOLEAN = re.compile(r"正确|错误|对|错|true|false", re.I)
_KEY_TRAILER = re.compile(
    r"(?m)^[ \t]*(?:原解析\s*[:：]|第\s*\d+\s*题\s*[｜|]\s*\S+题\s*$)"
)
_UNITS = frozenset(
    "m g s A K mol cd Hz N Pa J W C V F Ω S Wb T H lm lx Bq Gy Sv kat rad sr L".split()
)
_PREFIXES = {
    "q": -30,
    "r": -27,
    "y": -24,
    "z": -21,
    "a": -18,
    "f": -15,
    "p": -12,
    "n": -9,
    "μ": -6,
    "m": -3,
    "c": -2,
    "d": -1,
    "da": 1,
    "h": 2,
    "k": 3,
    "M": 6,
    "G": 9,
    "T": 12,
    "P": 15,
    "E": 18,
    "Z": 21,
    "Y": 24,
    "R": 27,
    "Q": 30,
}


def text(value):
    """Only discard sentence endings, never signs, decimal points or relations."""
    value = re.sub(r"[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+", lambda m: "^" + m[0], value)
    value = unicodedata.normalize("NFKC", value).translate(str.maketrans("×÷−", "*/-"))
    return _STEM_LABEL.sub("", value.strip()).rstrip(" 。.")


def answer_key(value):
    """Exclude the publisher's commentary and next-question heading from scoring."""
    marker = _KEY_TRAILER.search(value)
    return value[:marker.start()].rstrip() if marker else value.strip()


def choice(value):
    value = text(value)
    if _LETTERS.fullmatch(value):
        return "".join(sorted(re.findall("[A-H]", value.upper())))
    if _BOOLEAN.fullmatch(value):
        return value.lower()
    return None


@dataclass(frozen=True)
class Quantity:
    value: Fraction
    unit: str
    verified: bool


def _fraction(value):
    number, _, denominator = value.partition("/")
    return Fraction(number) / int(denominator or 1)


def quantity(value):
    """Bind a single number to its case-sensitive suffix before any text matching."""
    match = _QUANTITY.fullmatch(text(value))
    if not match:
        return None
    size = _fraction(match[1])
    unit = match[2] or ""
    if unit in _UNITS or unit in ("", "%", "°C"):
        return Quantity(size, unit, True)
    for prefix, power in _PREFIXES.items():
        if unit.startswith(prefix) and unit[len(prefix) :] in _UNITS:
            return Quantity(size * Fraction(10) ** power, unit[len(prefix) :], True)
    # Unrecognized suffixes can match literally for practice only.
    return Quantity(size, unit, False)


def _term(value):
    match = _BINARY.fullmatch(value)
    if not match:
        return quantity(value)
    a, b = Fraction(match[1]), Fraction(match[3])
    if match[2] == "/" and not b:
        return None
    result = {"+": a + b, "-": a - b, "*": a * b, "/": a / b if b else None}
    return Quantity(result[match[2]], "", True)


def _same_problem(term, problem):
    a, op, b = term.groups()
    x, symbol, y = problem.groups()
    if symbol != op:
        return False
    operands = Fraction(a), Fraction(b)
    given = Fraction(x), Fraction(y)
    return operands == given or (op in "+*" and operands == given[::-1])


def calculation_text(line):
    # Strip a prose caption, never an operand, a sign, or another equation.
    value = re.sub(r"(?<=\d)\s+[xX]\s+(?=\d)", "*", text(line))
    caption = re.fullmatch(r"([\u4e00-\u9fff ]{2,40}):\s*(.+)", value)
    if caption and not re.search(r"[不非错否无未]", caption[1]):
        return caption[2]
    return value


def states_givens(line, stem):
    """A rectangular array states the two factors, in either order."""
    problem = _BINARY.fullmatch(text(stem).rstrip(" =?"))
    counts = re.fullmatch(
        r"每([排行列组])有?\s*(\d{1,9})\s*个?[\u4e00-\u9fff]{0,8},\s*共\s*(\d{1,9})\s*\1",
        text(line),
    )
    if not counts:
        return False
    if not problem:
        return counts[0].replace(" ", "") in text(stem).replace(" ", "")
    return problem[2] == "*" and sorted([Fraction(problem[1]), Fraction(problem[3])]) == sorted(
        [int(counts[2]), int(counts[3])]
    )


def numeric_result(response, expected, *, anchor="", stem=""):
    """Return (key matched, pending, conflict) and check every equality.

    An unknown derivation cannot certify a correct-looking final result.
    Non-mathematical OCR annotations are retained for review.
    """
    from .rubric import math_key

    rows = [calculation_text(line) for line in response.splitlines() if line.strip()]
    if not rows:
        return False, False, False
    pending = not expected.verified
    previous = None
    problem = _BINARY.fullmatch(text(stem).rstrip(" =?"))
    known_formula = math_key(anchor) if anchor and "=" in anchor else None
    for index, row in enumerate(rows):
        last = index == len(rows) - 1
        if not last and states_givens(row, stem):
            previous = None
            continue
        if re.search(r"[<>≤≥≠≈!≡]|==", row):
            return False, False, True
        if (
            not last
            and known_formula
            and not re.search(r"\d", known_formula)
            and math_key(row) == known_formula
        ):
            previous = None
            continue
        terms = [part.strip() for part in row.split("=")]
        if not terms[0] and previous is not None:
            values = [previous]
            terms.pop(0)
        else:
            values = []
            if len(terms) > 1 and re.fullmatch(r"[a-zA-ZΑ-ω]\w{0,12}", terms[0]):
                # Labels are not operands. Require a known quantity for certification.
                label = terms.pop(0)
                pending |= label not in anchor and label not in stem
        if problem and not values and (operation := _BINARY.fullmatch(terms[0])):
            pending |= not _same_problem(operation, problem)
        for term in terms:
            value = _term(term)
            if value is None:
                if "=" in row:
                    return False, True, True
                pending = True
                previous = None
                break
            if values and value != values[-1]:
                # A calculation expressed as "3*4 = 12 平方米" may attach
                # the unit to the result. Never drop or replace a stated unit.
                if not (
                    value == expected
                    and not values[-1].unit
                    and _BINARY.fullmatch(terms[0])
                    and len(values) == 1
                    and (measure := _QUANTITY.fullmatch(term))
                    and _fraction(measure[1]) == values[-1].value
                ):
                    return False, False, True
            pending |= not value.verified
            values.append(value)
        else:
            previous = values[-1]
            if previous != expected:
                return False, False, True
    return previous == expected, pending, False
