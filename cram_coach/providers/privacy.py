"""Redact reflected credentials and host paths without modifying math escapes."""

import re


# A drive prefix and the start of a function's type (f:\mathbb{R}) are
# indistinguishable until the first TeX argument. JSON can double the slash.
_ROOT = (
    r"(?:file:/+|(?<![a-z0-9_])[a-z]:(?:/|\\(?!\\?[a-z]+[{\[(]))"
    r"|\\\\[\w.-]+\\(?![\\{])|/(?:Users|home|private|var|tmp|mnt|Volumes|root|opt)/)"
)
_COMPONENT = r"""[^\s"'<>，。；、？！）】」]+"""
_PRIVATE = re.compile(
    r"(?i)(?:\b(?:(?:sk|sess|rk)-|gsk_|ghp_)[\w-]{8,}|\bAIza[\w-]{20,}"
    r"|\bbearer[ \t]+[^\s,;\"']+"
    r"|(?:api[_-]?key|access[_-]?token|password)[\"']?\s*[:=]\s*[\"']?[^\s,;\"']+"
    + "|"
    + _ROOT
    + _COMPONENT
    + r"(?:(?:[ \t]+[\w()-]+){1,8}(?=[./\\])"
    + _COMPONENT
    + r")*)"
)
_PATH_TAIL = re.compile(_ROOT + r"""[^\r\n"'<>，。；、？！）】」]{0,512}\Z""", re.I)


def safe_output(text):
    """Only pass model-authored content here, never request bodies or stderr."""
    return _PRIVATE.sub("[redacted]", text) if isinstance(text, str) else ""


# Only buffer a possible credential value or an incomplete path. Keep a short
# lookbehind for labels such as "api_key" that span many individual events.
_OPEN = re.compile(
    r"(?i)(?:\b(?:(?:sk|sess|rk)-|gsk_|ghp_)[\w-]{0,7}|\bAIza[\w-]{0,19}"
    r"|\bbearer[ \t]+"
    r"|(?:api[_-]?key|access[_-]?token|password)[\"']?\s*[:=]\s*[\"']?"
    r"|file:/+|(?<![a-z0-9_])[a-z]:[\\/]?|\\\\[\w.-]*\\?"
    r"|/(?:Users|home|private|var|tmp|mnt|Volumes|root|opt)/)\Z"
)
_CONTINUATION = re.compile(r"""[^\s,;"'<>，。；、？！）】」]+""")


class StreamPrivacy:
    """Mask tokens even when the model splits a path or key between deltas."""

    def __init__(self):
        self.history = self.pending = ""
        self.masking = False

    def feed(self, chunk, *, final=False):
        if self.masking:
            if rest := _CONTINUATION.match(chunk):
                chunk = chunk[rest.end() :]
            if not chunk:
                return ""
            self.masking = False

        text = self.history + self.pending + chunk
        start = len(self.history)
        output = []
        # A space inside a folder name is not a safe point to resume streaming.
        # Delay only the ambiguous path, bounded to the last part of one line.
        tail = None if final else _PATH_TAIL.search(text, max(0, len(text) - 560))
        suffix = ""
        if tail:
            end = max(start, tail.start())
            suffix, text = text[end:], text[:end]
        for match in _PRIVATE.finditer(text):
            if match.end() <= start:
                continue
            output.extend((text[start : match.start()], "[redacted]"))
            start = match.end()
            self.masking = start == len(text)

        if output:
            text, start = text[start:], 0
        pending = None if final else _OPEN.search(text)
        end = max(start, pending.start()) if pending else len(text)
        self.history = text[:end][-48:]
        self.pending = text[end:] + suffix
        output.append(text[start:end])
        return "".join(output)

    def finish(self):
        return self.feed("", final=True) if self.pending else ""
