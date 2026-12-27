"""Bounded transport adapters. Only assistant text and fixed diagnostics leave here."""

import json
import re


class Failed(Exception):
    """Only fixed, non-sensitive messages reach the UI."""


class StreamOptionRejected(Failed):
    """Argument parsing failed before generation began."""


_STREAM_OPTION = r"(?:--include-partial-messages|--output-format|--verbose|--json|stream-json)(?![\w-])"
_STREAM_REJECTED = re.compile(
    r"(?:unknown|unrecognized|unexpected|unsupported|invalid)\s+"
    r"(?:arguments?|flags?|options?|values?)[: \t'\"‘’]*"
    + _STREAM_OPTION
    + r"|(?:未知|非法|不支持|无法识别)(?:的)?(?:参数|选项|格式)?[:： \t'\"“”]*"
    + _STREAM_OPTION
    + r"|"
    + _STREAM_OPTION
    + r"[ \t'\"“”]*(?:参数非法|参数无效|不受支持)",
    re.I,
)


def check_arguments(stderr):
    if _STREAM_REJECTED.search(stderr[:4096]):
        raise StreamOptionRejected("CLI streaming unavailable")


_QUOTA = re.compile(
    r"insufficient[_ -](?:quota|balance|credits?)|(?:usage|spending|billing)[_ -](?:hard[_ -])?limit"
    r"|(?:quota|credits?|balance|budget).{0,36}(?:exceed|exhaust|deplet|reached|insufficient|limit|used up)"
    r"|(?:exceed|exhaust|out of|run out of).{0,30}(?:quota|credits?|balance)"
    r"|(?:配额|额度|余额|用量|点数|次数|权益).{0,15}(?:耗尽|用尽|不足|用完|超限|已达|上限|已满)"
    r"|(?:超出|超过|已达|用完|用尽|耗尽).{0,16}(?:额度|配额|余额|用量|点数|次数上限)",
    re.I,
)
_RATE = re.compile(
    r"\b429\b|rate[_ -]?limit|too many requests|throttl|限流|请求.{0,8}频繁|速率超限",
    re.I,
)
_BURST = re.compile(
    r"\b(?:rpm|tpm|qps)\b|per[_ -]?(?:second|minute)|每(?:秒|分钟)|单位时间内", re.I
)
_AUTH = re.compile(
    r"\b(?:401|403)\b|not (?:logged|signed) in|unauth|authenticat|invalid[_ -]api[_ -]key"
    r"|sign in|\blogin\b|未登录|请.{0,12}登录|登录(?:失效|过期)|认证失败|无访问权限",
    re.I,
)
_CONTEXT = re.compile(
    r"context[_ -](?:length|window).{0,32}(?:exceed|limit|too (?:long|large))"
    r"|maximum context length|prompt (?:is )?too long|上下文.{0,8}(?:超长|过长|超限)",
    re.I,
)


def failure(diagnostic, default="Invalid CLI response", *, cli=True):
    """Classify a private error. Quota exhaustion often arrives as a 429."""
    text = str(diagnostic)[:16384]
    if "\\u" in text:
        try:
            text = str(json.loads(text))
        except (ValueError, RecursionError):
            pass
    if _QUOTA.search(text):
        if _BURST.search(text):
            return Failed("CLI rate limited" if cli else "HTTP 429")
        return Failed("CLI quota exhausted" if cli else "Quota exhausted")
    if _CONTEXT.search(text):
        return Failed("Context length exceeded")
    if _AUTH.search(text):
        return Failed("CLI authentication required" if cli else "HTTP 401")
    if _RATE.search(text):
        return Failed("CLI rate limited" if cli else "HTTP 429")
    if re.search(r"timed?\s*out|超时", text, re.I):
        return Failed("CLI timeout" if cli else "Request timeout")
    if re.search(
        r"network error|econnreset|connection (?:reset|refused)|网络异常|网络错误",
        text,
        re.I,
    ):
        return Failed("CLI network error" if cli else "Network error")
    return Failed(default)


def check_text_error(text):
    """Some launchers signal errors in the answer channel despite exit code 0."""
    if len(text) > 16384:
        return
    value = text.strip()
    if value.startswith("{"):
        try:
            packet = json.loads(value)
        except (ValueError, RecursionError):
            return
        if isinstance(packet, dict) and (
            packet.get("is_error") is True
            or packet.get("type") == "error"
            or packet.get("status") == "ERROR"
        ):
            raise failure(packet)
    elif re.match(
        r"^(?:(?:API )?error|请求失败|模型调用失败|服务错误)[:：]", value, re.I
    ):
        problem = failure(value, "")
        if str(problem):
            raise problem


_INVALID = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b\u202a-\u202e\u2066-\u2069"
    r"\ud800-\udfff\ufeff\ufffd\ufffe\uffff]"
)


class TextFilter:
    """Strip terminal escapes across read boundaries, preserving Markdown and emoji."""

    def __init__(self):
        self.state = ""

    def feed(self, text):
        if self.state or "\x1b" in text:
            visible = []
            for char in text:
                if self.state == "esc":
                    self.state = {"[": "csi", "]": "osc"}.get(char, "")
                elif self.state == "csi":
                    if "@" <= char <= "~":
                        self.state = ""
                elif self.state == "osc":
                    if char == "\x07":
                        self.state = ""
                    elif char == "\x1b":
                        self.state = "end"
                elif self.state == "end":
                    self.state = "" if char == "\\" else "osc"
                elif char == "\x1b":
                    self.state = "esc"
                else:
                    visible.append(char)
            text = "".join(visible)
        return _INVALID.sub("", text)


def _text(value):
    """Never serialize a tool invocation, private thought, or an entire event."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(_text(v) for v in value if isinstance(v, dict))
    if not isinstance(value, dict):
        return ""
    if value.get("role") not in (None, "model", "assistant"):
        return ""
    if value.get("type") not in (
        None,
        "text",
        "text_delta",
        "output_text",
        "assistant",
        "message",
        "agent_message",
    ):
        return ""
    return _text(value.get("text") or value.get("content") or value.get("response"))


class AnswerStream:
    """Decode CLI JSONL. Ignore all frames outside the assistant-text allowlist."""

    def __init__(self, name, emit):
        self.name = name
        self.emit = emit
        self.terminal = TextFilter()
        self.content = TextFilter()
        self.partial = []
        self.pieces = []
        self.final = False
        self.seen = False
        self.complete_item = False

    def feed(self, data):
        lines = self.terminal.feed(data).split("\n")
        for line in lines[:-1]:
            self.partial.append(line)
            self._frame("".join(self.partial))
            self.partial.clear()
        self.partial.append(lines[-1])

    def _append(self, text, snapshot=False):
        if not text:
            return
        if snapshot and self.pieces:
            # Many CLIs repeat all deltas in an assistant item and a final result.
            current = "".join(self.pieces)
            text = TextFilter().feed(text)
            if text.strip() == current.strip() or current.startswith(text):
                return
            if not text.startswith(current):
                return
            text = text[len(current) :]
        visible = self.content.feed(text)
        if visible:
            self.pieces.append(visible)
            self.emit(visible)

    def _frame(self, line):
        # Runtime banners, malformed records and session headers are never prose.
        if not line.lstrip().startswith("{"):
            return
        try:
            packet = json.loads(line)
        except (ValueError, RecursionError):
            return
        if not isinstance(packet, dict):
            return
        self.seen = True
        if packet.get("type") == "stream_event":
            packet = packet.get("event")
            if not isinstance(packet, dict):
                return
        kind = packet.get("type") or packet.get("event")
        if packet.get("is_error") or kind in (
            "error",
            "turn.failed",
            "response.failed",
        ):
            raise failure(packet)
        if self.final or packet.get("role") not in (None, "assistant", "model"):
            return
        if kind == "result":
            result = packet.get("result")
            if isinstance(result, dict) and (
                result.get("is_error")
                or result.get("status", "SUCCESS") not in ("SUCCESS", "success", "ok")
            ):
                raise failure(result)
            if self.name == "agy" and (
                not isinstance(result, dict)
                or result.get("status") != "SUCCESS"
                or not isinstance(result.get("response"), str)
            ):
                raise Failed("Invalid CLI response")
            self._append(_text(result), snapshot=True)
            self.final = True
        elif kind == "step_update" and self.name == "agy":
            step = packet.get("step_update")
            if isinstance(step, dict) and step.get("step_type") == "agent_response":
                self._append(_text(step.get("text_delta")))
        elif kind in ("item.updated", "item.completed"):
            item = packet.get("item")
            if (
                isinstance(item, dict)
                and item.get("type") == "agent_message"
                and item.get("phase") in (None, "final_answer")
            ):
                self._append(_text(item), snapshot=True)
                self.complete_item = kind == "item.completed"
        elif kind in (
            "content_block_delta",
            "response.output_text.delta",
            "agent_message_delta",
            "message_delta",
            "assistant_delta",
            "text_delta",
            "delta",
            "text",
        ):
            self._append(
                _text(
                    packet.get("delta") or packet.get("text") or packet.get("content")
                )
            )
        elif kind in ("assistant", "message"):
            message = packet.get("message") or packet.get("content")
            if kind == "message" and not (
                packet.get("role") in ("assistant", "model")
                or isinstance(message, dict)
                and message.get("role") in ("assistant", "model")
            ):
                return
            self._append(_text(message), snapshot=not packet.get("delta"))
            self.complete_item = not packet.get("delta")

    def finish(self):
        if self.partial:
            self._frame("".join(self.partial))
            self.partial.clear()
        if not self.pieces or self.name == "agy" and not self.final:
            raise Failed("Invalid CLI response")
        if not self.final and not self.complete_item:
            raise Failed("Response truncated")
        return "".join(self.pieces)
