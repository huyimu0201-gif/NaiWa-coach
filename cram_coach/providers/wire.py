"""Bounded transport adapters. Only assistant text and fixed diagnostics leave here."""

import json
import re

from .. import operations
from .capabilities import MODEL_ID_RE
from .privacy import safe_output


def safe_model_id(value):
    """Return a bare model ID, rejecting reflected paths, URLs and credentials."""
    if (
        isinstance(value, str)
        and MODEL_ID_RE.fullmatch(value)
        and "://" not in value
        and not re.search(r"(?:^|/)(?:sk-|sess-|rk-|AIza|gsk_|ghp_)", value)
        and safe_output(value) == value
    ):
        return value
    return ""


_ERROR_CODES = {
    "Cancelled": "cancelled",
    "API key missing": "auth",
    "CLI authentication required": "auth",
    "HTTP 401": "auth",
    "HTTP 403": "auth",
    "CLI rate limited": "rate_limit",
    "HTTP 429": "rate_limit",
    "CLI quota exhausted": "quota",
    "Quota exhausted": "quota",
    "HTTP 402": "quota",
    "CLI timeout": "timeout",
    "CLI queue timeout": "queue_timeout",
    "Request timeout": "timeout",
    "HTTP 408": "timeout",
    "HTTP 504": "timeout",
    "Context length exceeded": "context_length",
    "Model not found": "model_not_found",
    "Vision disabled": "vision_unsupported",
    "Vision unsupported": "vision_unsupported",
    "CLI vision unavailable": "vision_unsupported",
    "CLI executable unavailable": "not_installed",
    "Node executable unavailable": "not_installed",
    "Invalid CLI response": "cli_protocol",
    "CLI streaming unavailable": "cli_protocol",
    "CLI response too large": "cli_protocol",
    "Invalid response": "schema_parse",
    "Invalid JSON": "schema_parse",
    "Invalid draft settings": "invalid",
    "Invalid CLI filename": "invalid",
    "Invalid CLI path": "invalid",
    "CLI status unavailable": "cli_protocol",
    "CLI network error": "transport",
    "Network error": "transport",
    "Response truncated": "transport",
    "Response too large": "transport",
    "Streaming error": "transport",
    "Empty response": "transport",
    "HTTP 413": "context_length",
}


def error_code(message):
    """Classify only fixed, safe transport messages. Never parse student text."""
    return _ERROR_CODES.get(str(message), "transport")


class Failed(Exception):
    """Only fixed, non-sensitive messages reach the UI."""

    def __init__(self, message, *, code=None):
        super().__init__(message)
        self.code = code or error_code(message)
        self.details = ""

    def diagnostic(self):
        message = str(self)
        if message in _ERROR_CODES or re.fullmatch(r"HTTP \d{3}|CLI failed \(exit -?\d+\)", message):
            return message
        return "Provider unavailable"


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
_VISION_UNSUPPORTED = re.compile(
    r"(?:does not support|doesn't support|unsupported|cannot (?:accept|process))"
    r"[_ -](?:input[_ -])?(?:images?|vision|multimodal|image_url)"
    r"|(?:image[_ -]?(?:input|url)|vision|multimodal).{0,40}(?:unsupported|not supported|unavailable)"
    r"|不支持.{0,10}(?:图片|图像|视觉|多模态)",
    re.I,
)
_SCHEMA_ERROR = re.compile(
    r"(?:invalid|malformed|failed to (?:parse|decode))[_ -](?:model[_ -])?(?:json|schema|response)"
    r"|json[_ -]?(?:decode|parse|syntax)[_ -]?error|JSON.{0,10}解析失败"
    r"|(?:parse|decode|deserialize|解析).{0,24}(?:json|model output|模型回复)",
    re.I,
)
_UNKNOWN_MODEL = re.compile(
    r"model[_ -](?:not[_ -]found|does[_ -]not[_ -]exist|not[_ -]available)"
    r"|(?:unknown|invalid|unrecognized|unsupported)[_ -]model"
    r"|model\s+(?:\S{1,160}\s+)?(?:not found|does not exist|is not available|is unavailable)"
    r"|模型\s*(?:[a-z0-9_.:/-]{1,160}\s*)?(?:不存在|不可用|无效|未找到)|未找到模型",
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
    if _VISION_UNSUPPORTED.search(text):
        return Failed("Vision unsupported")
    if _SCHEMA_ERROR.search(text):
        return Failed("Invalid JSON")
    if _UNKNOWN_MODEL.search(text):
        return Failed("Model not found")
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
            (packet.get("error") and not set(packet).difference({"error", "code", "status", "message"}))
            or packet.get("is_error") is True
            or packet.get("type") == "error"
            or str(packet.get("status", "")).casefold() in ("error", "failed")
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


def _check_status(record):
    """Reject diagnostics even when a launcher also supplies an answer field."""
    if isinstance(record, dict) and (
        record.get("error")
        or record.get("is_error")
        or str(record.get("status", "")).strip().casefold()
        in ("error", "failed", "cancelled", "canceled", "aborted", "incomplete")
        or str(record.get("subtype", "")).lower().startswith(("error", "failed"))
    ):
        raise failure(record)


def _complete_snapshot(value):
    """Accept a standalone message, but never an explicitly streaming fragment."""
    if isinstance(value, list):
        return all(_complete_snapshot(item) for item in value)
    if not isinstance(value, dict):
        return True
    return (
        value.get("type") != "text_delta"
        and not value.get("delta")
        and value.get("final") is not False
        and value.get("is_final") is not False
        and str(value.get("status", "")).strip().casefold() in ("", "success", "ok", "completed")
        and _complete_snapshot(value.get("content"))
        and _complete_snapshot(value.get("response"))
    )


class AnswerStream:
    """Decode CLI JSONL. Ignore all frames outside the assistant-text allowlist."""

    def __init__(self, name, emit, *, connection_probe=False):
        self.name = name
        self.emit = emit
        self.connection_probe = connection_probe
        self.confirmed = False
        # A delta establishes reachability only, even when it happens to spell OK.
        self.complete_reply = None
        self.terminal = TextFilter()
        self.content = TextFilter()
        self.partial = []
        self._codex_tail_tries = 0
        self.pieces = []
        self.final = False
        self.seen = False
        self.input_seen = False
        self.answer_seen = False
        self.model = ""
        # Item updates are replaceable snapshots. Text deltas remain live.
        self.items = {}
        self.completed = set()
        self.sent = set()
        self.unclaimed = []

    def _flush_items(self, final=False):
        for key, text in self.items.items():
            if key in self.sent:
                continue
            if not final and key not in self.completed:
                break
            # Some runners emit unkeyed text deltas before a keyed snapshot.
            # Only reconcile against those deltas, never against other items.
            prior = "".join(self.unclaimed)
            self.unclaimed.clear()
            if prior and text.startswith(prior):
                text = text[len(prior):]
            elif prior.startswith(text):
                text = ""
            self._append(text)
            self.sent.add(key)

    def feed(self, data):
        lines = self.terminal.feed(data).split("\n")
        for line in lines[:-1]:
            self.partial.append(line)
            self._frame("".join(self.partial))
            self.partial.clear()
            if self.confirmed and self.name != "agy":
                return
        self.partial.append(lines[-1])
        # A print runner can flush a complete object before its newline, and
        # sometimes keeps the pipe open after the final object. Never wait for
        # process exit to deliver a complete frame, or parse an incomplete one.
        if self.name == "agy" and lines[-1].rstrip().endswith("}"):
            if self._frame("".join(self.partial)):
                self.partial.clear()
        elif self.name == "codex":
            if len(lines) > 1:
                self._codex_tail_tries = 0
            # A pipe read can stop at the inner item's closing brace. Allow
            # one more try for the envelope, then wait for JSONL or EOF to
            # avoid repeatedly decoding a growing string containing braces.
            if self._codex_tail_tries < 2 and lines[-1].rstrip().endswith("}"):
                if self._frame("".join(self.partial), codex_tail=True):
                    self.partial.clear()
                    self._codex_tail_tries = 0
                else:
                    self._codex_tail_tries += 1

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
        if not self.answer_seen and visible.strip():
            check_text_error(visible)
            self.answer_seen = True
            operations.trace("first_answer_frame", size=len(visible))
        if self.connection_probe:
            if not visible.strip():
                return
            problem = failure(visible, "")
            if str(problem):
                raise problem
            if re.match(
                r"(?i)^\s*(?:(?:api )?error\b|请求失败|模型调用失败|服务错误)", visible
            ):
                raise Failed("Invalid CLI response")
            self.confirmed = True
        if visible:
            self.pieces.append(visible)
            self.emit(visible)

    def _frame(self, line, *, codex_tail=False):
        # Runtime banners, malformed records and session headers are never prose.
        if not line.lstrip().startswith("{"):
            return
        try:
            packet = json.loads(line)
        except (ValueError, RecursionError):
            return
        if not isinstance(packet, dict):
            return
        if codex_tail and packet.get("type") not in (
            "turn.started", "item.completed", "response.output_text.delta", "agent_message_delta"
        ):
            return
        if not self.seen:
            operations.trace("first_cli_frame")
            if self.name == "agy":
                operations.lesson_stage("waiting_response")
        self.seen = True
        self._packet(packet)
        return True

    def _packet(self, packet):
        _check_status(packet)
        if packet.get("role") not in (None, "assistant", "model"):
            return
        if packet.get("type") == "stream_event":
            packet = packet.get("event")
            if not isinstance(packet, dict):
                return
            _check_status(packet)
        kind = packet.get("type") or packet.get("event")
        if packet.get("is_error") or kind in (
            "error",
            "turn.failed",
            "response.failed",
        ):
            raise failure(packet)
        if self.final or packet.get("role") not in (None, "assistant", "model"):
            return
        if kind in ("init", "system", "session", "result", "assistant"):
            info = packet.get(kind) or packet.get("message")
            model = (
                info.get("model") if isinstance(info, dict) else None
            ) or packet.get("model")
            if resolved := safe_model_id(model):
                self.model = resolved
        if self.name == "agy" and kind != "result":
            # AGY print mode emits a separate step_update for each fragment,
            # including a possible last newline alongside duration/usage.
            # The same field also occurs on tool and reasoning steps.
            step = packet.get("step_update") or packet.get("stepUpdate")
            if kind in ("step_update", "stepUpdate") and isinstance(step, dict):
                step_type = step.get("step_type") or step.get("stepType")
                if step_type == "user_input" and not self.input_seen and not self.answer_seen:
                    self.input_seen = True
                    operations.lesson_stage("cli_input_seen")
                if step_type == "agent_response" and step.get("role") in (None, "assistant", "model"):
                    _check_status(step)
                    self._append(_text(step.get("text_delta") or step.get("textDelta")))
                return
            # Some wrappers emit assistant messages or typed text frames.
            # Generic text, progress, tools and reasoning are never answers.
            if kind not in ("assistant", "message", "assistant_delta") and not (
                kind in ("text", "text_delta", "delta")
                and packet.get("role") in ("assistant", "model")
            ):
                return
        for key in ("message", "result", "delta"):
            _check_status(packet.get(key))
        if self.name == "codex" and kind == "turn.started":
            if not self.input_seen and not self.answer_seen:
                self.input_seen = True
                operations.lesson_stage("cli_input_seen")
            return
        if self.connection_probe:
            # A generic progress delta has no guaranteed author. Require an
            # assistant role or a typed text block to treat it as an answer.
            if kind in ("message_delta", "delta", "text", "content_block_delta"):
                delta = packet.get("delta")
                if not (
                    packet.get("role") in ("assistant", "model")
                    or isinstance(delta, dict)
                    and delta.get("type") in ("text", "text_delta", "output_text")
                ):
                    return
        if kind == "result":
            self._flush_items(final=True)
            result = packet.get("result")
            if isinstance(result, dict) and str(
                result.get("status", "success")
            ).strip().casefold() not in ("success", "ok", "completed"):
                raise failure(result)
            if self.name == "agy":
                # Only the response field can contain an AGY assistant answer.
                text = (
                    _text(result.get("response"))
                    if isinstance(result, dict) and result.get("role") in (None, "assistant", "model")
                    else ""
                )
                if text.strip() and _complete_snapshot(packet) and _complete_snapshot(result):
                    self.complete_reply = text
            else:
                text = _text(result)
            self._append(text, snapshot=True)
            self.final = True
        elif kind in ("item.updated", "item.completed"):
            item = packet.get("item")
            if (
                isinstance(item, dict)
                and item.get("type") == "agent_message"
                and item.get("phase") in (None, "final_answer")
            ):
                _check_status(item)
                key = item.get("id")
                if isinstance(key, (str, int)) and key != "" and not self.connection_probe:
                    if key not in self.sent:
                        self.items[key] = _text(item) or self.items.get(key, "")
                        if kind == "item.completed":
                            self.completed.add(key)
                            self._flush_items()
                else:
                    self._append(_text(item), snapshot=True)
                    self.unclaimed.clear()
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
            payload = packet.get("delta") or packet.get("text") or packet.get("content")
            if self.name == "codex" and (
                packet.get("phase") not in (None, "final_answer")
                or isinstance(payload, dict) and payload.get("phase") not in (None, "final_answer")
            ):
                return
            delta = _text(payload)
            self.unclaimed.append(delta)
            self._append(delta)
        elif kind in ("assistant", "message"):
            message = packet.get("message") or packet.get("content")
            if kind == "message" and not (
                packet.get("role") in ("assistant", "model")
                or isinstance(message, dict)
                and message.get("role") in ("assistant", "model")
            ):
                return
            text = _text(message)
            if self.name == "agy" and text.strip() and _complete_snapshot(packet) and _complete_snapshot(message):
                self.complete_reply = text
            self._append(text, snapshot=not packet.get("delta"))

    def finish(self):
        """Called after a clean process exit or an explicitly confirmed probe.

        Several launchers omit the summary envelope. A snapshot can extend
        assistant deltas, but an empty or stale one must never erase them.
        """
        if self.partial:
            self._frame("".join(self.partial))
            self.partial.clear()
        if self.confirmed:
            if self.name == "agy":
                return self.complete_reply or "".join(self.pieces)
            return self.pieces[0]
        self._flush_items(final=True)
        answer = "".join(self.pieces)
        if not answer.strip():
            raise Failed("Invalid CLI response")
        check_text_error(answer)
        return answer
