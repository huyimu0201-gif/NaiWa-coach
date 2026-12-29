"""Receipts for teaching requests. Never persist prompts, answers or image bytes here."""

from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import json
import re

_calls = ContextVar("teaching_requests", default=None)
_transport = ContextVar("teaching_transport", default=None)


@contextmanager
def capture(*, reuse=False):
    if reuse and _calls.get() is not None:
        yield
        return
    token = _calls.set([])
    try:
        yield
    finally:
        _calls.reset(token)


def collecting():
    return _transport.get() is not None


def dispatched(route):
    """Called at transport dispatch, after validation and cache lookup."""
    seen = _transport.get()
    if seen is not None:
        seen.update(provider=route["provider"], model=route["model"],
                    destination=route["destination"])


def _summary(material, task, route, image):
    encoded = json.dumps(material, ensure_ascii=False, separators=(",", ":"))
    memory = material.get("memory") or {}
    sources = material.get("sources", material.get("pages", []))
    refs = []
    for source in [*sources, *material.get("formulas", [])]:
        if not isinstance(source, dict):
            continue
        fields = ("file_id", "source_revision", "span", "cite", "verified", "match", "partial")
        ref = {k: source[k] for k in fields if k in source}
        ref["page_id"] = source.get("page_id", source.get("id"))
        quote = source.get("quote", source.get("body", source.get("anchor", ""))) or ""
        refs.append(dict(ref, characters=len(quote)))
    return dict(
        **route, task=task, request=material.get("request", task),
        material_sha256=sha256(encoded.encode()).hexdigest(), characters=len(encoded),
        fields=sorted(material), sources=refs,
        selection=bool(material.get("selection")),
        images=len(image) if isinstance(image, list) else int(image is not None),
        history_count=len(material.get("previous", material.get("history", ()))),
        mistake_count=len(material.get("recent_mistakes", material.get("mistakes", ()))),
        memory={k: [entry.get("id") for entry in entries if isinstance(entry, dict)]
                for k, entries in memory.items() if isinstance(entries, list)},
        intake_fields=sorted(material.get("intake") or {}),
    )


def request(data, task, material, cancel, **options):
    from . import providers

    calls = _calls.get()
    if calls is None:
        return providers.run(data, task, material, cancel, **options)
    route = {}
    token = _transport.set(route)
    response = {}
    try:
        response = providers.run(data, task, material, cancel, **options)
        return response
    finally:
        _transport.reset(token)
        # Alternate adapters may report only a provider, with no destination.
        if not route and response.get("provider", "offline") != "offline" and not response.get("cache_hit"):
            route.update(provider=response["provider"], model=response.get("model", ""), destination=None)
        if route:
            calls.append(_summary(material, task, route, options.get("image")))


def manifest():
    calls = list(_calls.get() or ())
    return dict(sent=bool(calls), requests=calls,
                shared_preferences=any(r["memory"].get("preferences") for r in calls))


def student_text(text, *, plan=False):
    """Remove diagnostic labels from generated prose, never from the source document."""
    text = re.sub(r"(?<![A-Za-z0-9_])H[12]\s*(?:主证|辅证|补充|先修)?\s*T[012]\s*[pq]#\d+", "课程资料", text)
    text = re.sub(r"(?<![A-Za-z0-9_])[pq]#\d+\b", "相关资料", text)
    text = re.sub(r"\b(?:page_id|question_id)\s*[:=#]\s*\d+", "相关资料", text)
    text = re.sub(r"(?<![A-Za-z0-9_])(?:L1/L2/L3|[HLT][0123])(?=\s*(?:主证|辅证|补充|先修|记忆|弱点|错因|偏好|轨迹|资料))", "", text)
    # Strip only standalone diagnostic output and unsolicited countdown phrases.
    # A student's SQL, lesson source, formula or a date explicitly requested in a plan is data.
    text = re.sub(
        r'(?im)^[ \t]*(?:[{\[]\s*"(?:type|event)"\s*:\s*"(?:thread\.started|turn\.started|'
        r'item\.(?:started|completed)|response\.[\w.]+)"[^\n]*|(?:CLI probe|probe stdout|'
        r'provider diagnostics?)\s*[:：][^\n]*)$', "", text,
    )
    if not plan:
        text = re.sub(
            r"(?im)(?:^|(?<=[。！？\n]))[ \t]*(?:(?:距(?:离)?(?:本次)?考试|考试倒计时)"
            r"\s*(?:还有|只剩|剩余|仅剩|还剩|仅有|剩|[:：])?\s*\d+\s*天|"
            r"\d+\s+days?\s+(?:left\s+)?(?:until|before)\s+(?:your |the )?exam)"
            r"\s*(?:[。，,！!：:.]\s*|$)", "", text,
        )
    return text.strip()
