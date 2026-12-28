"""Offline onboarding for the existing OpenAI-compatible transport."""

import re

# A known prefix is a routing hint, never a reason to probe multiple hosts.
_SERVICES = {
    "openai": ("OpenAI", "https://api.openai.com/v1", "gpt-4.1-mini"),
    "deepseek": ("DeepSeek", "https://api.deepseek.com", "deepseek-flash"),
    "anthropic": ("Claude", "https://api.anthropic.com/v1", "claude-sonnet-4-6"),
    "doubao": (
        "豆包 · 火山方舟",
        "https://ark.cn-beijing.volces.com/api/v3",
        "doubao-seed-2-2-turbo-261215",
    ),
    "qwen": (
        "通义千问 · 北京",
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "qwen-plus",
    ),
    "gemini": (
        "Gemini",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "gemini-helium",
    ),
    "openrouter": ("OpenRouter", "https://openrouter.ai/api/v1", "openai/gpt-4.1-mini"),
    "groq": ("Groq", "https://api.groq.com/openai/v1", "openai/gpt-oss-120b"),
}
_PREFIXES = {
    "sk-or-v1-": "openrouter",
    "sk-proj-": "openai",
    "sk-svcacct-": "openai",
    "sk-ant-api": "anthropic",
    "AIza": "gemini",
    "gsk_": "groq",
}


def identify(api_key="", *, preset=None):
    if not isinstance(api_key, str) or not re.fullmatch(r"[!-~]{0,4096}", api_key):
        raise ValueError("Invalid API key")
    choices = {
        key: dict(id=key, name=name, base_url=url, model=model)
        for key, (name, url, model) in _SERVICES.items()
    }
    match = next(
        (name for prefix, name in _PREFIXES.items() if api_key.startswith(prefix)), None
    )
    if preset is not None and (
        not isinstance(preset, str) or preset not in choices or match and preset != match
    ):
        raise ValueError("Check provider selection")
    selected = choices.get(preset or match)
    return dict(
        presets=list(choices.values()),
        detected=match,
        selected=selected,
        needs_selection=selected is None,
    )


def configure(data, args):
    from . import save

    key = args["api_key"]
    selected = identify(key, preset=args.get("preset"))["selected"]
    if not selected or not key:
        raise ValueError("Select the provider for this key")
    model = args.get("model", selected["model"])
    if not isinstance(model, str) or not model or key in model:
        raise ValueError("Invalid model")
    # Explicit role overrides in an existing setup continue to win.
    return save(
        data,
        dict(
            base_url=selected["base_url"],
            custom_openai=False,
            openai_name="",
            core="openai",
            light="openai",
            core_model=model,
            light_model=model,
            core_effort=args.get("core_effort", ""),
            light_effort="",
        ),
        api_key=key,
        api_key_url=selected["base_url"],
    )
