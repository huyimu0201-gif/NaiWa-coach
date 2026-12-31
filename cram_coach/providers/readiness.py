"""Process-local transport observations, shared only by equivalent effective routes."""

from datetime import datetime, UTC
from pathlib import Path
from threading import Lock

from . import cli, response_cache

_lock = Lock()
_observations = {}


def _launcher(provider, path):
    try:
        command = cli.executable(provider, path) if path else cli.executable(provider)
        return cli._launcher_identity(command)
    except (cli.Failed, OSError, ValueError, RuntimeError, TypeError):
        return ()


def identity(data, conf, values, route, draft_key=None, *, launcher=None):
    from . import _cache_target, _key, _anthropic_key

    provider, model, effort = route
    key = ""
    if provider in ("openai", "anthropic"):
        key = draft_key
        if key is None:
            key = (_key(conf, values["base_url"]) if provider == "openai"
                   else _anthropic_key(conf, values["anthropic_url"]))
    if provider == "agy" and launcher is None:
        launcher = _launcher(provider, values["agy_path"])
    return response_cache.digest((str(Path(data).resolve()), provider, model, effort,
                                  _cache_target(conf, values, provider), key,
                                  values.get("timeout"), provider == "openai" and values.get("custom_openai"),
                                  launcher if provider == "agy" else None))


def record(key, *, reachable, protocol, error=None, lesson=False):
    if error == "cancelled":
        return
    with _lock:
        if len(_observations) >= 256 and key not in _observations:
            _observations.pop(next(iter(_observations)))
        current = _observations.setdefault(key, {})
        current.update(connection_reachable=reachable, protocol_ok=protocol, last_error=error,
                       checked_at=datetime.now(UTC).isoformat())
        if lesson or error or protocol is False:
            current["turn_ready"] = bool(lesson and protocol and not error)
        if current.get("turn_ready") and lesson:
            current["last_turn_at"] = current["checked_at"]


def status(data, conf, values, route, *, draft_key=None, detected=None):
    from . import DEFAULTS, _route

    provider, model, _ = route
    launcher = None
    if provider in cli.PRESETS and (detected is None or provider == "agy"):
        launcher = _launcher(provider, values[provider + "_path"])
        if detected is None:
            detected = bool(launcher)
    key = identity(data, conf, values, route, draft_key, launcher=launcher)
    saved = DEFAULTS | conf.get("providers", {}) | conf.get("web", {})
    from . import MODEL_ROLES
    configured = (
        provider != "offline"
        and any(_route(saved, "test", False, role=role) == route for role in MODEL_ROLES)
        and identity(data, conf, saved, route, launcher=launcher) == key
    )
    with _lock:
        observed = _observations.get(key, {}).copy()
    return dict(provider=provider, model=model, binary_detected=detected,
                config_saved=configured, connection_reachable=None, protocol_ok=None,
                turn_ready=False, last_error=None, checked_at=None, last_turn_at=None) | observed
