"""Bounded repairs for model replies. Callers still validate domain semantics."""

import json
import re

from . import cards, providers


# Several LaTeX commands start with a *valid* JSON escape. Waiting for a
# JSONDecodeError would silently turn e.g. \frac into a form feed + 'rac'.
_TEX = re.compile(
    r"\\(?:frac|forall|flat|floor|frown|bar|begin|beta|binom|big[gGlr]*|bmod|"
    r"boldsymbol|boxed|bullet|because|bot|backslash|bf|braket|"
    r"nabla|neg|neq?|not(?:in)?|nu|nmid|nsubseteq|newline|"
    r"right(?:arrow|leftharpoons|arrowtail|squigarrow)?|rho|rangle|rceil|"
    r"rfloor|rm|rule|radic|"
    r"tanh?|text(?:bf|it|normal|rm|sf|tt)?|theta|times|to|top|tau|"
    r"tfrac|tilde|triangle|tag|therefore|thinspace)(?![a-zA-Z])"
)
_TOKENS = re.compile(r'\\(?:u[\da-fA-F]{4}|.)|"|[\x00-\x1f]|,(?=\s*[\]}])', re.S)


def _repair(raw):
    """One lexical pass, never guessing quotes, missing fields or closing braces."""
    quoted = False

    def replace(match):
        nonlocal quoted
        token = match[0]
        if token == '"':
            quoted = not quoted
        elif not quoted:
            if token == ",":
                return ""
        elif token.startswith("\\"):
            if token[1] not in '"\\/bfnrt' and len(token) != 6:
                return "\\" + token
            if _TEX.match(raw, match.start()):
                return "\\" + token
        elif ord(token) < 32:
            return json.dumps(token)[1:-1]
        return token

    return _TOKENS.sub(replace, raw)


def parse(text, *, list_key=None):
    """Accept an intact object, or a bare list where the task has one array."""
    if not isinstance(text, str) or len(text) > providers.MAX_RESPONSE:
        raise ValueError("Expected a model response")
    raw = _repair(text.strip().lstrip("\ufeff"))
    if list_key:
        plain = re.sub(r"^⚠\ufe0f?\s*", "", raw.strip())
        if plain.startswith("```") and plain.endswith("```"):
            plain = re.sub(r"^```(?:json)?\s*", "", plain[:-3], flags=re.I)
        if plain.startswith("["):
            raw = '{"' + list_key + '":' + plain + "}"
    return cards.parse_json(raw)


def integer(value):
    """Allow decimal IDs as strings. Never coerce floats or booleans."""
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,19}", value.strip()):
        return int(value)
    if type(value) is not int:
        raise ValueError("Expected integer")
    return value


def clean_field(value, citations=None):
    """Require actual text and validate every explicit source, without truncation."""
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise ValueError("Missing model field")
    value = value.strip()
    value.encode("utf8")
    if value == "[redacted]" or providers.safe_output(value) != value:
        raise ValueError("Private model field")
    if citations is not None and set(cards._CITE.findall(value)) - citations:
        raise ValueError("Unknown source page")
    return value


def page_ids(body, references):
    """Resolve explicit IDs or infer unambiguous, verbatim references only."""
    values = body.get("page_ids", [])
    if isinstance(values, (str, int)):
        values = [values]
    if not isinstance(values, list):
        raise ValueError("Invalid source list")
    ids = list(dict.fromkeys(integer(i) for i in values))
    if any(i not in references for i in ids):
        raise ValueError("Unknown source")
    if not ids:
        # Work from the decoded strings: JSON often escapes non-ASCII filenames.
        rendered = json.dumps(body, ensure_ascii=False)
        seen = dict.fromkeys(cards._CITE.findall(rendered))
        for cite in seen:
            candidates = [pid for pid, ref in references.items() if ref == cite]
            if len(candidates) == 1:
                ids.extend(candidates)
    return ids


def raw_reply(text):
    """Keep model output separate from diagnostics, prompts and durable records."""
    if not isinstance(text, str):
        return ""
    text = text.removeprefix("⚠️ ").strip().encode("utf8", "replace").decode("utf8")
    if "<<<MATERIAL" in text or re.search(r"MATERIAL \w+>>>", text):
        return ""
    return providers.safe_output(text)
