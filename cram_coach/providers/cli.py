"""Process-level safeguards for trusted executables. No shell, minimal environment."""

from contextlib import contextmanager
from contextvars import copy_context
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import codecs
import errno
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
from weakref import WeakValueDictionary

from .. import operations
from .capabilities import (
    EFFORT_LEVELS,
    infer_model_capabilities,
    model_summary,
    normalize_effort,
)
from .wire import (
    AnswerStream,
    Failed,
    StreamOptionRejected,
    TextFilter,
    check_arguments,
    check_text_error,
    failure,
    safe_model_id as _model_id,
)

# No worker threads are kept alive between requests. A lock exists only while
# a caller is using or waiting for that executable and type of work.
_lanes = WeakValueDictionary()
_lane_guard = threading.Lock()
_waiting = {}
PROBE_TIMEOUT = 60


def _lane_lock(name, path, lane):
    with _lane_guard:
        return _lanes.setdefault((name, path, lane), threading.Lock())


def queue_budget(timeout):
    """A separate bounded admission window, independent of inference time."""
    return max(60.0, timeout)


def _admit(lock, cancel, budget):
    ticket = object()
    start = time.monotonic()
    announced = None
    next_report = start
    with _lane_guard:
        waiting = _waiting.setdefault(lock, [])
        waiting.append(ticket)
    try:
        while True:
            if cancel.is_set():
                raise Failed("Cancelled")
            remaining = start + budget - time.monotonic()
            if remaining <= 0:
                operations.trace("queue_timeout")
                raise Failed("CLI queue timeout")
            with _lane_guard:
                position = waiting.index(ticket) + 1
            if position == 1 and lock.acquire(blocking=False):
                if cancel.is_set() or time.monotonic() >= start + budget:
                    lock.release()
                    raise Failed("Cancelled" if cancel.is_set() else "CLI queue timeout")
                operations.trace("queue_admitted", wait_ms=round((time.monotonic() - start) * 1000))
                return announced is not None
            if position != announced or time.monotonic() >= next_report:
                if position != announced:
                    operations.trace("queue_wait", position=position)
                operations.progress("queue", position, 0, "", remaining_seconds=int(remaining))
                announced = position
                next_report = time.monotonic() + 1
            cancel.wait(min(0.05, remaining))
    finally:
        with _lane_guard:
            waiting.remove(ticket)
            if not waiting:
                del _waiting[lock]


# Text-only launchers. A fixed prompt tells the CLI to read the actual request
# from stdin. Never put a question, key or course fragment on the command line.
_INPUT = "Answer the study request on stdin. Do not use tools."
TEXT_CLI = {
    "gemini": [
        "--approval-mode", "plan", "--policy", "{policy}",
        "--output-format", "text", "--prompt", _INPUT,
    ],
    "qwen": [
        "--safe-mode", "--approval-mode", "plan", "--max-tool-calls", "0",
        "--exclude-tools", "shell,write,edit,agent", "--output-format", "text",
        "--prompt", _INPUT,
    ],
    "opencode": ["run", "--standalone", "--agent", "plan"],
    "aider": [
        "--chat-mode", "ask", "--dry-run", "--no-git", "--no-auto-commits",
        "--no-suggest-shell-commands", "--no-analytics", "--no-check-update",
        "--no-pretty", "--no-show-model-warnings", "--no-stream",
        "--chat-history-file", os.devnull, "--input-history-file", os.devnull,
        "--message-file", "{file}",
    ],
    "kimi": [
        "--prompt", "--stdin", "--agent-file", "{agent}", "--skills-dir", "{empty}",
    ],
}
PRESETS = {
    **TEXT_CLI,
    "doubao": ["--permission-mode", "ask_always", "--output-format", "text", "-p", "-"],
    "claude": [
        "--print",
        "--restricted",
        "--tools",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--permission-mode",
        "plan",
        "--no-session-persistence",
    ],
    "codex": [
        "exec",
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--no-subagents",
        "-",
    ],
    "agy": [
        "--sandbox",
        "--mode",
        "plan",
        "--disable-slash-commands",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--print",
        "",  # agy requires a value even when the actual input arrives as NDJSON.
    ],
}
SYSTEM = Path(os.environ.get("SYSTEMROOT", "")) / "System32"
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


def npm_entry(shim):
    """Read the literal npm entry only. Never interpret batch instructions."""
    if shim.is_symlink() or shim.stat().st_size > 16384:
        raise Failed("Invalid npm shim")
    raw = shim.read_text("utf-8-sig")
    matches = re.findall(
        r'"(?:%dp0%|%~dp0)[\\/]?(node_modules[\\/][\w@./\\-]+)"[ \t]+%\*[ \t]*$',
        raw,
        re.M | re.I | re.ASCII,
    )
    if len(matches) != 1:
        raise Failed("Invalid npm shim")
    parts = re.split(r"[\\/]", matches[0])
    if any(not part or part.endswith(".") for part in parts):
        raise Failed("Invalid npm entry")
    root = shim.resolve().parent
    target = root.joinpath(*parts).resolve()
    if not target.is_relative_to(root / "node_modules") or not target.is_file():
        raise Failed("Invalid npm entry")
    if target.suffix.lower() == ".exe" and target.stem.lower() == shim.stem.lower():
        return [str(target)]  # Native Claude Code npm distribution
    if target.suffix.lower() not in (".js", ".cjs", ".mjs"):
        raise Failed("Invalid npm entry")
    node = root / "node.exe"
    if not node.is_file():
        node = Path(find_launcher("node.exe" if os.name == "nt" else "node") or "")
    if not node.is_file() or node.name.lower() not in ("node.exe", "node"):
        raise Failed("Node executable unavailable")
    return [str(node), str(target)]


def _doubao_runtime():
    """@bytedance/doubao-cli v2 stores the native binary outside the npm tree."""
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
    elif sys.platform == "darwin":
        base = Path.home() / "Library/Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    return (
        base
        / "doubao_cli/app/current"
        / ("doubao.exe" if os.name == "nt" else "doubao")
    )


def _local_path(value):
    from . import validate_cli_path

    try:
        validate_cli_path(value)
    except ValueError:
        raise Failed("Invalid CLI path") from None


def _windows_install_dirs(name):
    """Fixed locations only. Never run a shell or recursively search a drive."""
    home = Path.home()
    local = Path(os.getenv("LOCALAPPDATA") or home / "AppData/Local")
    roaming = Path(os.getenv("APPDATA") or home / "AppData/Roaming")
    program = Path(os.getenv("ProgramFiles") or "C:/Program Files")
    return (
        roaming / "npm",
        home / ".local/bin",
        home / ".bun/bin",
        home / ".opencode/bin",
        home / "scoop/shims",
        local / "Microsoft/WinGet/Links",
        local / "Programs" / name,
        local / "Programs" / name / "bin",
        local / "Programs/antigravity/bin",
        local / "Programs/Google/Antigravity/bin",
        program / "nodejs",
        program / name,
        program / name / "bin",
    )


def find_launcher(name):
    found = shutil.which(name)
    if found or os.name != "nt" or name not in (*PRESETS, "ollama", "node.exe"):
        return found
    for folder in _windows_install_dirs(name):
        if not folder.is_absolute() or str(folder).startswith("\\\\"):
            continue
        for suffix in (("",) if name.endswith(".exe") else (".exe", ".cmd")):
            candidate = folder / (name + suffix)
            if candidate.is_file() and shutil.which(str(candidate)):
                return str(candidate)
    return None


def executable(name, custom_path=""):
    _local_path(custom_path)
    command = custom_path or find_launcher(name)
    if not command and name == "doubao":
        command = shutil.which(str(_doubao_runtime()))
    if not command:
        raise Failed("CLI executable unavailable")
    path = Path(command)
    if custom_path and path.name.lower() not in (name, name + ".exe", name + ".cmd"):
        raise Failed("Invalid CLI filename")
    if not path.is_file():
        raise Failed("CLI executable unavailable")
    _local_path(str(path.resolve()))
    if os.name == "nt" and custom_path and not path.suffix:
        # where.exe can list npm's POSIX shim ahead of the Windows launcher.
        path = path.with_suffix(".cmd")
        if not path.is_file():
            raise Failed("CLI executable unavailable")
        _local_path(str(path.resolve()))
    if path.suffix.lower() == ".cmd":
        entry = npm_entry(path)
        for part in entry:
            _local_path(str(Path(part).resolve()))
        return entry
    path = path.resolve()
    if path.suffix.lower() in (".bat", ".cmd", ".ps1") or (
        os.name == "nt" and path.suffix.lower() != ".exe"
    ):
        raise Failed("CLI executable unavailable")
    if not os.access(path, os.X_OK):
        raise Failed("CLI executable unavailable")
    return [str(path)]


def environment(extra):
    keys = ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", *extra]
    return {k: os.environ[k] for k in keys if k in os.environ} | {"PYTHONUTF8": "1"}


CODEX_LEVELS = ("low", "medium", "high", "xhigh")
CLAUDE_LEVELS = ("low", "medium", "high", "max")


@dataclass(frozen=True)
class _CliProfile:
    levels: dict[str, tuple[str, ...]]
    channel: tuple[str, ...]
    variants: dict[str, tuple[dict[str, str], str]]
    agy_args: tuple[str, ...] | None
    effort_flag: bool = False
    launcher: tuple | None = None


_probed_levels: dict[tuple[str, str], _CliProfile] = {}


def _launcher_identity(command):
    """Stamp the executable and npm entry, never command-line arguments."""
    files = [command[0]]
    if len(command) == 2 and Path(command[1]).is_absolute():
        files.append(command[1])
    identity = []
    for path in files:
        try:
            stat = os.stat(path)
            identity.append((str(path), stat.st_ino, stat.st_size, stat.st_mtime_ns))
        except OSError:
            identity.append((str(path),))
    return tuple(identity)


def _current_profile(key, launcher=None):
    profile = _probed_levels.get(key)
    if not profile or profile.launcher is None:
        return profile
    if launcher is None:
        try:
            launcher = _launcher_identity(executable(*key) if key[1] else executable(key[0]))
        except (Failed, OSError, ValueError, RuntimeError):
            return None
    return profile if launcher == profile.launcher else None


def _read_metadata(path, limit):
    """Read only bounded regular configuration files, ignoring malformed installs."""
    try:
        if (
            not path.is_absolute()
            or path.drive.startswith("\\\\")
            or path.is_symlink()
            or not path.is_file()
            or path.stat().st_size > limit
        ):
            return {}
        with path.open("rb") as stream:
            raw = stream.read(limit + 1)
        if len(raw) <= limit:
            parse = tomllib.loads if path.suffix == ".toml" else json.loads
            data = parse(raw.decode("utf-8-sig"))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, RecursionError, OverflowError):
        pass
    return {}


def _codex_models():
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    config = _read_metadata(home / "config.toml", 512 * 1024)
    default = _model_id(config.get("model"))
    cache = _read_metadata(home / "models_cache.json", 8 * 1024 * 1024)
    entries = cache.get("models")
    models = {default: {}} if default else {}
    hidden = set()
    if not isinstance(entries, list):
        entries = []
    for item in entries:
        if not isinstance(item, dict):
            continue
        model = _model_id(item.get("slug")) or _model_id(item.get("id"))
        if str(item.get("visibility", "")).lower() in ("hide", "hidden"):
            hidden.add(model)
            continue
        if model:
            levels = item.get("supported_reasoning_levels")
            models.setdefault(model, {})
            if isinstance(levels, list):
                models[model]["supported_reasoning_levels"] = levels
    details = []
    for model in models or ("gpt-5.4", "gpt-5-codex"):
        if model in hidden:
            continue
        detail = infer_model_capabilities(
            model, provider="codex", raw_entry=models.get(model)
        )
        if not models:
            detail["source"] = "preset"
        if model == default:
            effort = config.get("model_reasoning_effort", "")
            if effort in EFFORT_LEVELS:
                detail["default_effort"] = normalize_effort(
                    effort, detail["effort_levels"]
                )
        details.append(detail)
    summary = model_summary(details, default)
    if not default and config.get("model_reasoning_effort") in EFFORT_LEVELS:
        summary["default_effort"] = normalize_effort(
            config["model_reasoning_effort"], summary["effort_levels"]
        )
    return summary


def _claude_models(flags):
    config = _read_metadata(Path.home() / ".claude" / "settings.json", 128 * 1024)
    default = _model_id(config.get("model"))
    details = []
    for model in dict.fromkeys((default, "sonnet", "opus", "haiku")):
        if not model:
            continue
        detail = infer_model_capabilities(model, provider="claude")
        if model != default:
            detail["source"] = "preset"
        if "--effort" not in flags or "haiku" in model.lower():
            detail.update(effort_levels=[], supports_effort=False, default_effort="")
        elif detail["supports_effort"]:
            detail["effort_levels"] = list(CLAUDE_LEVELS)
        details.append(detail)
    return model_summary(details, default)


def _has_flag(output, flag):
    return bool(re.search(r"(?<![\w-])" + re.escape(flag) + r"(?![\w-])", output))


def _help_models(name, output, config):
    """Only use explicit local hints. Both model-list commands can require login."""
    levels = []
    for line in output.splitlines():
        if _has_flag(line, "--effort"):
            levels = [v for v in EFFORT_LEVELS[1:] if _has_flag(line, v)]
            if levels:
                break
    models = {}
    default = _model_id(config.get("model")) or _model_id(config.get("defaultModel"))
    if name == "agy" or _has_flag(output, "--model"):
        if default:
            models[default] = {}
        entries = config.get("models")
        if isinstance(entries, list):
            for entry in entries:
                raw = entry if isinstance(entry, dict) else {"id": entry}
                model = _model_id(raw.get("id"))
                if model:
                    models[model] = raw
        for choices in re.findall(
            r"--model\s+(?:\{([^}]+)\}|\[choices: ([^\]]+)\])", output
        ):
            for value in re.split(r"[,|]", choices[0] or choices[1]):
                model = _model_id(value.strip())
                if model:
                    models.setdefault(model, {})
    details = []
    for model, raw in models.items():
        allowed = raw.get("effort_levels", raw.get("supported_reasoning_levels"))
        if isinstance(allowed, list):
            allowed = [i.get("effort") if isinstance(i, dict) else i for i in allowed]
        else:
            allowed = levels
        entry = {
            "supported_reasoning_levels": [v for v in levels if v in allowed],
            "default_effort": config.get("effort")
            if model == default
            else raw.get("default_effort"),
        }
        details.append(infer_model_capabilities(model, provider=name, raw_entry=entry))
    info = model_summary(details, default)
    if not details:
        info.update(effort_levels=levels, supports_effort=bool(levels))
    return info


def _agy_split(model):
    base, _, level = model.rpartition("-")
    if level in ("minimal", "low", "medium", "high", "xhigh") and _model_id(base):
        return base, level
    return model, ""


def _agy_summary(details, default):
    groups, variants = {}, {}
    default_base, default_level = _agy_split(_model_id(default))
    for item in details:
        base, level = _agy_split(item["id"])
        groups.setdefault(base, item)
        if level:
            variants.setdefault(base, {})[level] = item["id"]
        elif "orchestrator" in base.lower().split("-"):
            groups[base] = dict(
                item, supports_effort=False, effort_levels=[], default_effort=""
            )
    for base, ids in variants.items():
        levels = [level for level in EFFORT_LEVELS if level in ids]
        preferred = default_level if base == default_base else ""
        if preferred not in ids:
            preferred = "medium" if "medium" in ids else levels[0]
        groups[base] = dict(
            groups[base],
            id=base,
            effort_levels=levels,
            supports_effort=True,
            default_effort=preferred,
            effort_models={level: ids[level] for level in levels},
        )
    return model_summary(groups.values(), default_base)


def agy_wire_model(model, effort, custom_path="", *, profile=None):
    """Use one real model ID without also passing --effort."""
    base, suffix = _agy_split(model)
    profile = profile or _current_profile(("agy", custom_path))
    if profile and base in profile.variants:
        ids, default = profile.variants[base]
        level = normalize_effort(effort, ids) or suffix
        return ids.get(level, ids[default]), ""
    if (
        suffix
        or (":" in model and model.rpartition(":")[2] in EFFORT_LEVELS[1:])
        or "orchestrator" in model.lower().split("-")
    ):
        return model, ""
    return model, effort


def _connection_effort(name, model, profile):
    """Prefer cached CLI capabilities. Never start a second process to ping."""
    base = _agy_split(model)[0] if name == "agy" else model
    if profile and base in profile.variants:
        ids, _ = profile.variants[base]
        return next((v for v in EFFORT_LEVELS[1:] if v in ids), "")
    if name != "codex" and (not profile or not profile.effort_flag):
        # Neither model metadata nor a model suffix advertises a CLI flag.
        return ""
    if profile and base in profile.levels:
        levels = profile.levels[base]
    elif name == "codex":
        levels = CODEX_LEVELS
    elif name == "claude" and (not model or re.search("sonnet|opus", model, re.I)):
        levels = profile.channel
    elif profile and name in ("agy", "doubao") and not profile.variants:
        levels = profile.channel
    else:
        # Neither Doubao nor agy can be assumed to understand --effort.
        return ""
    return next((level for level in ("minimal", "low") if level in levels), "")


def _agy_args(output):
    """Negotiate optional flags without falling back to a prompt on the command line."""

    def has(flag):
        return _has_flag(output, flag)

    printer = next((f for f in ("--print", "-p", "--prompt") if has(f)), "")
    if not printer or not has("--input-format") or not has("--output-format"):
        return ()
    args = []
    if has("--sandbox"):
        args.append("--sandbox")
    if has("--mode"):
        args.extend(["--mode", "plan"])
    if not args:
        return ()
    if has("--disable-slash-commands"):
        args.append("--disable-slash-commands")
    if has("--print-timeout"):
        args.extend(["--print-timeout", "{timeout}"])
    # Sandboxed print turns can attach to an existing AGY server. Keep older
    # plan-only launchers isolated when they offer an embedded server.
    if not has("--sandbox") and has("--no-server"):
        args.append("--no-server")
    return (
        *args,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        printer,
        "",
    )


def _agy_models(output):
    settings = Path.home() / ".gemini" / "antigravity-cli" / "settings.json"
    config = _read_metadata(settings, 128 * 1024)
    # AGY accepts the custom model's key as --model. Never expose its endpoint.
    aliases_found = []
    for source in (config, config.get("customModelsConfig")):
        if not isinstance(source, dict):
            continue
        aliases = source.get("customModels")
        if isinstance(aliases, dict):
            aliases_found.extend(key for key in aliases if _model_id(key))
        elif isinstance(aliases, list):
            for item in aliases:
                if isinstance(item, dict):
                    item = (
                        item.get("id")
                        or item.get("alias")
                        or item.get("modelId")
                        or item.get("name")
                    )
                if _model_id(item):
                    aliases_found.append(item)
    models = config.get("models")
    config["models"] = (models if isinstance(models, list) else []) + aliases_found
    info = _help_models("agy", output, config)
    if info["model_details"]:
        return _agy_summary(
            info["model_details"], config.get("model") or config.get("defaultModel")
        )
    return info


def _doubao_models(output):
    # Offline hints remain useful when account discovery is unavailable.
    cache = _doubao_runtime().parents[2] / "models_cache.json"
    return _help_models("doubao", output, _read_metadata(cache, 512 * 1024))


def _tool_models(name, output="", listed=""):
    """Read model IDs only, never serialize CLI configuration or command logs."""
    home = Path.home()
    paths = {
        "gemini": ".gemini/settings.json",
        "qwen": ".qwen/settings.json",
        "opencode": ".config/opencode/opencode.json",
        "kimi": ".kimi-code/config.toml",
        "aider": ".aider.model.metadata.json",
    }
    cfg = _read_metadata(home / paths[name], 512 * 1024)
    if name == "kimi" and not cfg:
        cfg = _read_metadata(home / ".kimi/config.toml", 512 * 1024)
    raw = cfg.get("model", cfg.get("default_model", cfg.get("defaultModel")))
    default = _model_id(raw.get("name") if isinstance(raw, dict) else raw)
    items = cfg if name == "aider" else cfg.get("models")
    entries = list(items) if isinstance(items, (list, dict)) else []
    if name == "qwen" and isinstance(cfg.get("modelProviders"), dict):
        for group in cfg["modelProviders"].values():
            if isinstance(group, list):
                entries.extend(group)
    if name == "gemini" and isinstance(cfg.get("modelConfigs"), dict):
        aliases = cfg["modelConfigs"].get("aliases")
        if isinstance(aliases, dict):
            entries.extend(aliases)
    if name == "gemini" and listed:
        try:
            data = json.loads(listed)
            if isinstance(data, list):
                entries.extend(data)
        except (ValueError, RecursionError):
            pass
        listed = ""
    if name == "opencode":
        groups = cfg.get("providers") or cfg.get("provider")
        if isinstance(groups, dict):
            for provider, group in groups.items():
                if isinstance(group, dict) and isinstance(group.get("models"), dict):
                    entries.extend(f"{provider}/{model}" for model in group["models"])
    for line in listed.splitlines():
        # Only accept bare provider/model IDs. Aider prefixes them with a dash.
        value = line.strip().removeprefix("- ").strip()
        if "/" in value and _model_id(value):
            entries.append(value)
    ids = []
    for entry in [default, *entries]:
        model = _model_id(entry.get("id") if isinstance(entry, dict) else entry)
        if model:
            ids.append(model)
            if len(ids) >= 256:
                break
    # CLI-specific reasoning flags differ. Do not send a guessed --effort.
    info = _help_models(name, "--model\n" + output, {"models": ids})
    for item in info["model_details"]:
        item.update(effort_levels=[], default_effort="", supports_effort=False)
    return model_summary(info["model_details"], default)


def _cli_profile(key, info, help_text="", launcher=None):
    levels = {d["id"]: tuple(d["effort_levels"]) for d in info["model_details"]}
    levels[""] = levels.get(info["default_model"], tuple(info["effort_levels"]))
    variants = {
        d["id"]: (d["effort_models"], d["default_effort"])
        for d in info["model_details"]
        if d.get("effort_models")
    }
    args = _agy_args(help_text) if key[0] == "agy" and help_text else None
    return _CliProfile(
        levels,
        tuple(info["effort_levels"]),
        variants,
        args,
        _has_flag(help_text, "--effort"),
        launcher,
    )


def _cache_levels(key, info, help_text="", launcher=None):
    _probed_levels[key] = _cli_profile(key, info, help_text, launcher)


def _ensure_profile(name, custom_path, cancel, deadline, launcher=None):
    # Capability discovery is optional. Never queue a lesson behind a second
    # request's help process. Unknown optional flags are omitted for this call.
    lock = _lane_lock(name, custom_path, "discovery")
    if not lock.acquire(blocking=False):
        return
    try:
        if cancel.is_set():
            raise Failed("Cancelled")
        key = (name, custom_path)
        if _current_profile(key, launcher):
            return
        timeout = min(4, deadline - time.monotonic())
        if timeout <= 0:
            raise Failed("CLI timeout")
        try:
            operations.lesson_stage("discovery")
            discovery = CliSubprocessProvider(name, {}, "", timeout, custom_path=custom_path)
            output = discovery.probe(["--help"], cancel)
        except (OSError, UnicodeError, subprocess.SubprocessError, Failed):
            if cancel.is_set():
                raise Failed("Cancelled") from None
            # A transient probe failure should not block a normal completion.
            return
        if cancel.is_set():
            raise Failed("Cancelled")
        if output.strip() and (name != "agy" or _agy_args(output)):
            _cache_levels(key, _probe_models(name, output), output, discovery.launcher)
    finally:
        lock.release()


def _probe_models(name, output):
    if name == "agy":
        return _agy_models(output)
    if name == "doubao":
        return _doubao_models(output)
    return _claude_models(["--effort"] if _has_flag(output, "--effort") else [])


_LOGIN = {
    "codex": "codex login",
    "claude": "claude auth login",
    "agy": "agy login",
    "doubao": "doubao login",
    "gemini": "gemini",
    "qwen": "qwen",
    "opencode": "opencode auth login",
    "aider": "aider",
    "kimi": "kimi",
}
_STATUS = {
    "codex": ["login", "status"],
    "claude": ["auth", "status", "--json"],
    "agy": ["login", "--status"],
    "doubao": ["auth", "status"],
}
_LIST = {
    "agy": ["models"], "doubao": ["model", "list", "--json"],
    "gemini": ["--list-models", "--output-format", "json"],
    "opencode": ["models", "--standalone"],
    "aider": ["--list-models", "/", "--no-git", "--no-analytics", "--no-check-update"],
}
_SIGN_IN = re.compile(
    r"not (?:logged|signed) in|unauth|sign in|\blogin\b|\b401\b|未登录|请.*登录|登录失效",
    re.I,
)


def _account_environment(backend):
    """Use the same profile and network allowlist for login, pings and lessons."""
    env = environment(
        [
            *backend.cfg["env_passthrough"],
            "XDG_DATA_HOME",
            "XDG_CONFIG_HOME",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ]
    )
    env.update(CI="1", BROWSER="none", NO_COLOR="1", TERM="dumb")
    return env


def _account_command(backend, args, cancel):
    """Only fixed read-only subcommands run against the real CLI profile."""
    if cancel.is_set():
        raise Failed("Cancelled")
    name = backend.name
    command = (
        executable(name, backend.custom_path)
        if backend.custom_path
        else executable(name)
    )
    env = _account_environment(backend)
    with tempfile.TemporaryDirectory(
        prefix="coach-status-", ignore_cleanup_errors=True
    ) as tmp:
        with readonly(Path(tmp)):
            output = invoke(
                [*command, *args],
                None,
                Path(tmp),
                env,
                15 if args == _LIST.get(name) else 4,
                cancel,
                account=True,
            )
    output = ANSI.sub("", output)
    if name == "doubao":
        output = _DoubaoOutput().clean(output)
    return output.strip()


def _agy_list(text):
    """Accept one ID per row, labelled fields, or a table with an ID column."""
    id_column = 0
    for line in ANSI.sub("", text).splitlines():
        line = line.lstrip("\ufeff").strip().strip("│|").strip()
        if not line or re.match(r"(?:\d{2,4}[-/:]|\[|#|---|===)", line):
            continue
        line = re.sub(r"^(?:[*•✓>]\s*|-\s+|\d+[.)]\s+)", "", line)
        label = re.match(r"(?:model[_ ]?)?id\s*[:=]\s*(\S+)", line, re.I)
        if label:
            model = label[1]
        else:
            fields = re.split(r"\s*[|│]\s*|\t+| {2,}", line)
            header = next(
                (
                    i
                    for i, value in enumerate(fields)
                    if re.fullmatch(r"(?:model[_ ]?)?id", value, re.I)
                ),
                None,
            )
            if header is not None:
                id_column = header
                continue
            field = fields[id_column] if len(fields) > id_column else fields[0]
            parts = field.split(maxsplit=1)
            if not parts:
                continue
            model = parts[0]
            # Do not turn a prose banner, diagnostic or account name into a model.
            if len(parts) > 1 and not re.search(r"[-_./:\d]", model):
                continue
        if (
            _model_id(model)
            and not model.endswith(":")
            and not model.isdecimal()
            and model.lower()
            not in {
                "model",
                "models",
                "name",
                "description",
                "id",
                "status",
                "default",
                "available",
                "warning",
                "error",
                "debug",
                "info",
                "login",
                "unauthenticated",
            }
        ):
            yield model


def _account_models(name, text, info):
    try:
        data = json.loads(text)
    except ValueError:
        if name != "agy":
            return {}
        data = list(_agy_list(text))
    if isinstance(data, dict):
        if data.get("is_error"):
            return {}
        data = data.get("result", data)
    if isinstance(data, dict):
        data = data.get("models")
    if not isinstance(data, list):
        return {}
    default = info.get("default_model")
    for detail in info.get("model_details", ()):
        if detail["id"] == default and detail.get("effort_models"):
            default = detail["effort_models"][detail["default_effort"]]
    details = {}
    for item in data:
        entry = item if isinstance(item, dict) else {"id": item}
        model = _model_id(
            entry.get("id") or entry.get("model_id") or entry.get("modelId")
        )
        if not model:
            continue
        levels = entry.get("efforts", entry.get("effort_levels"))
        if not isinstance(levels, list):
            levels = [] if name == "agy" else info.get("effort_levels", [])
        raw = dict(
            supported_reasoning_levels=levels,
            default_effort=entry.get("default_effort"),
        )
        details[model] = infer_model_capabilities(model, provider=name, raw_entry=raw)
        if entry.get("is_default") is True or entry.get("isDefault") is True:
            default = model
    if name == "agy" and details:
        live = _agy_summary(details.values(), default)
        # Some AGY builds omit custom aliases from the account listing.
        return model_summary(
            [*live["model_details"], *info.get("model_details", ())],
            live["default_model"],
        )
    return model_summary(details.values(), default) if details else {}


def _account_status(backend, help_text, cancel):
    name = backend.name
    command = _STATUS[name]
    if name == "agy":
        # Never open the interactive login flow. Old clients support 'models'
        # independently of the status flag.
        if not re.search(r"(?im)^\s*login(?:\s|$)", help_text):
            return "unknown"
        help_login = backend.probe(["login", "--help"], cancel)
        if not _has_flag(help_login, "--status"):
            if not re.search(r"(?im)^\s*status(?:\s|$)", help_login):
                return "unknown"
            command = ["login", "status"]
    status = _account_command(backend, command, cancel)
    if name == "claude" and status.startswith("{"):
        logged = json.loads(status)
        if isinstance(logged, dict) and type(logged.get("loggedIn")) is bool:
            return "authenticated" if logged["loggedIn"] else "unauthenticated"
        return "unknown"
    if re.search(
        r"unauth|not authenticated|not signed in|not logged in|未登录", status, re.I
    ):
        return "unauthenticated"
    if re.search(
        r"login successful|logged in|signed in|\bauthenticated\b|登录成功|已登录",
        status,
        re.I,
    ):
        return "authenticated"
    if _SIGN_IN.search(status):
        return "unauthenticated"
    # AGY --status communicates success with exit code 0 even without text.
    return "authenticated" if name == "agy" else "unknown"


def _account_info(backend, help_text, info, cancel):
    name = backend.name
    try:
        info["auth_status"] = _account_status(backend, help_text, cancel)
    except Failed as exc:
        if "authentication required" in str(exc):
            info["auth_status"] = "unauthenticated"
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        pass
    if (
        cancel.is_set()
        or name not in _LIST
        or info["auth_status"] == "unauthenticated"
        or (name != "agy" and info["auth_status"] != "authenticated")
        or not re.search(
            r"(?im)^\s*"
            + (r"model\s+list" if name == "doubao" else "models")
            + r"(?:\s|$)",
            help_text,
        )
    ):
        return
    try:
        text = _account_command(backend, _LIST[name], cancel)
        models = _account_models(name, text, info)
        if models:
            info.update(models)
        elif _SIGN_IN.search(text):
            info["auth_status"] = "unauthenticated"
    except (Failed, subprocess.TimeoutExpired, TimeoutError) as exc:
        if not cancel.is_set() and (
            not isinstance(exc, Failed) or str(exc) == "CLI timeout"
        ):
            info["models_timeout"] = True
        if "authentication required" in str(exc):
            info["auth_status"] = "unauthenticated"
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        pass


def _probe_cli(name, custom_path, cancel, *, list_models=False):
    args = PRESETS[name]
    needed = [a for a in args if a.startswith("-") and a != "-"]
    found = []
    info = dict(
        available=False,
        auth_status="unknown",
        login_command=_LOGIN[name],
        flags=found,
        security="仅目录隔离" if name == "doubao" else "只读沙箱",
        **model_summary([]),
    )
    if name == "doubao":
        info["verified"] = False
    key = (name, custom_path)
    try:
        if cancel.is_set():
            return info
        backend = CliSubprocessProvider(name, {}, "", 4, custom_path=custom_path)
        help_args = {"codex": ["exec", "--help"], "opencode": ["run", "--help"]}.get(name, ["--help"])
        try:
            output = backend.probe(help_args, cancel)
        except Failed:
            if backend.launcher:
                # Resolution succeeded, even though the CLI never returned usable help.
                info["installed"] = True
            raise
        launcher = backend.launcher
        info["installed"] = True

        found.extend(a for a in needed if _has_flag(output, a))
        info["available"] = found == needed
        found.extend(
            flag
            for flag in (
                "--model",
                "--effort",
                "--reasoning-effort",
                "--reasoning_effort",
                "--model-reasoning-effort",
                "--thinking",
                "--reasoning",
                "--thinking-effort",
                "--thinking-level",
                "--reasoning-level",
            )
            if _has_flag(output, flag)
        )
        if name in TEXT_CLI:
            info["security"] = "只读工作目录，禁用工具或编辑"
            listed = ""
            has_list = name in _LIST and (name != "gemini" or _has_flag(output, "--list-models"))
            if info["available"] and list_models and has_list:
                try:
                    listed = _account_command(backend, _LIST[name], cancel)
                except Failed as exc:
                    if str(exc) == "CLI timeout":
                        info["models_timeout"] = True
                    if str(exc) == "CLI authentication required":
                        info["auth_status"] = "unauthenticated"
            info.update(_tool_models(name, output, listed))
            return info
        if name == "codex":
            info["image"] = _has_flag(output, "--image")
            info.update(_codex_models())
        else:
            info.update(_probe_models(name, output))
        if name == "agy":
            info["available"] = bool(_agy_args(output))
            found.extend(f for f in ("-p", "--prompt") if _has_flag(output, f))
            if "--sandbox" not in found:
                info["security"] = "只读工作目录与计划模式"
        if info["available"]:
            try:
                if name == "codex":
                    if not re.search(r"(?im)^\s*usage:", output):
                        return info
                    if not re.search(
                        r"(?m)^\s*status\s", backend.probe(["login", "--help"], cancel)
                    ):
                        return info
                elif name != "agy" and not re.search(r"(?m)^\s*auth\s", output):
                    return info
                _account_info(backend, output, info, cancel)
            finally:
                # Do not replace working flags and aliases with a partial or cancelled refresh.
                if not cancel.is_set() and not (info.get("models_timeout") and _current_profile(key, launcher)):
                    _cache_levels(key, info, output, launcher)
    except (OSError, UnicodeError, subprocess.SubprocessError, Failed):
        pass
    return info


def doctor(cancel=None, cli_paths=None, *, provider=None):
    cancel = cancel or threading.Event()
    if provider:
        return {
            provider: _probe_cli(provider, (cli_paths or {}).get(provider, ""), cancel, list_models=True)
        }
    with ThreadPoolExecutor(max_workers=len(PRESETS)) as pool:
        jobs = {
            name: pool.submit(_probe_cli, name, (cli_paths or {}).get(name, ""), cancel)
            for name in PRESETS
        }
        return {name: job.result() for name, job in jobs.items()}


@contextmanager
def readonly(folder):
    if os.name == "nt":

        def acl(*args):
            subprocess.run(
                [str(SYSTEM / "icacls.exe"), str(folder), *args],
                check=True,
                capture_output=True,
                shell=False,
                creationflags=FLAGS,
                timeout=8,
            )

        acl("/deny", "*S-1-1-0:(WD,AD,WEA,WA)")
        try:
            yield
        finally:
            acl("/remove:d", "*S-1-1-0")
    else:
        folder.chmod(0o500)
        try:
            yield
        finally:
            folder.chmod(0o700)


def kill(proc):
    terminate = getattr(proc, "_terminate_tree", None)
    if terminate and terminate():
        proc.wait()
        return
    if os.name == "nt" and proc.poll() is None:
        try:
            subprocess.run(
                [str(SYSTEM / "taskkill.exe"), "/PID", str(proc.pid), "/T", "/F"],
                shell=False,
                timeout=5,
                capture_output=True,
                creationflags=FLAGS,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    elif os.name != "nt":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if proc.poll() is None:
        proc.kill()
    proc.wait()


@contextmanager
def _child_group(proc):
    """Keep a Windows child tree addressable even after its root exits."""
    if os.name != "nt":
        yield
        return
    import ctypes
    from ctypes.wintypes import HANDLE

    kernel = ctypes.WinDLL("kernel32")
    kernel.CreateJobObjectW.restype = HANDLE
    group = HANDLE(kernel.CreateJobObjectW(None, None))
    assigned = False
    try:
        assigned = group and kernel.AssignProcessToJobObject(
            group, HANDLE(proc._handle)
        )
        if assigned:
            proc._terminate_tree = lambda: kernel.TerminateJobObject(group, 1)
        yield
    finally:
        if assigned:
            # A successful launcher can leave helpers holding files or pipes.
            kernel.TerminateJobObject(group, 1)
        proc._terminate_tree = None
        if group:
            kernel.CloseHandle(group)


class _StreamComplete(Exception):
    """A probe received assistant text, or a one-turn print session finished."""


def _interruptible_pipes(proc):
    """Make even inherited pipe handles interruptible during worker teardown."""
    pipes = (proc.stdin, proc.stdout, proc.stderr)
    if os.name != "nt" or sys.version_info >= (3, 12):
        for pipe in pipes:
            os.set_blocking(pipe.fileno(), False)
        return os.read, os.write

    # Windows 3.11 has the underlying pipe functions but no os.set_blocking.
    import _winapi
    import msvcrt

    handles = {p.fileno(): msvcrt.get_osfhandle(p.fileno()) for p in pipes}
    for handle in handles.values():
        _winapi.SetNamedPipeHandleState(handle, 1, None, None)  # PIPE_NOWAIT

    def read(fd, size):
        try:
            return _winapi.ReadFile(handles[fd], size)[0]
        except BrokenPipeError as exc:
            if exc.winerror == _winapi.ERROR_NO_DATA:
                raise BlockingIOError from None
            if exc.winerror == _winapi.ERROR_BROKEN_PIPE:
                return b""
            raise

    def write(fd, data):
        # WriteFile may reject a whole request larger than the pipe capacity.
        count, _ = _winapi.WriteFile(handles[fd], data[:1024])
        if not count:
            raise BlockingIOError
        return count

    return read, write


def invoke(
    args,
    stdin,
    cwd,
    env,
    timeout,
    cancel,
    probe=False,
    on_delta=None,
    *,
    account=False,
    codex_receipt=None,
    codex_json=False,
    agy_frames=None,
):
    # Reasoning may be silent for most of a turn. One deadline covers the
    # entire generation and is never reset by metadata or assistant deltas.
    deadline = time.monotonic() + timeout
    with (
        subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL if account else subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=cwd,
            env=env,
            shell=False,
            start_new_session=os.name != "nt",
            creationflags=FLAGS,
        ) as proc,
        ThreadPoolExecutor(max_workers=3) as pool,
        _child_group(proc),
    ):
        operations.trace("cli_started", pid=proc.pid, probe=int(probe))
        # A helper outside the job may inherit pipe handles. On timeout the
        # executor's join must not wait for that helper to close its copies.
        interruptible = agy_frames is not None
        if interruptible:
            try:
                read_pipe, write_pipe = _interruptible_pipes(proc)
            except Exception:
                kill(proc)
                raise
        stop_io = threading.Event()
        stdin_eof = "pending"
        errors = bytearray()

        def write():
            nonlocal stdin_eof
            if account:
                return
            try:
                with proc.stdin:
                    if stdin and interruptible:
                        rest = memoryview(stdin)
                        while rest and not stop_io.is_set():
                            try:
                                rest = rest[write_pipe(proc.stdin.fileno(), rest):]
                            except BlockingIOError:
                                stop_io.wait(0.01)
                    elif stdin:
                        proc.stdin.write(stdin)
                stdin_eof = "sent"
                operations.trace("stdin_sent", size=len(stdin or b""), probe=int(probe))
            except BrokenPipeError:
                stdin_eof = "broken_pipe"
            except OSError as exc:
                # Windows can report EINVAL when a launcher exits before reading
                # all of stdin. Preserve its stderr and exit-code classification.
                if os.name != "nt" or exc.errno != errno.EINVAL:
                    raise
                stdin_eof = "broken_pipe"

        emit = None if probe else on_delta
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        ready = bytearray()
        ready_lock = threading.Lock()
        readable = threading.Event()
        received_at = 0.0

        def read(pipe):
            nonlocal received_at
            output = errors if pipe is proc.stderr else bytearray()
            # read1 returns the available bytes after a single pipe read. A
            # lecture may run for minutes before the first newline is printed.
            while not stop_io.is_set():
                try:
                    chunk = read_pipe(pipe.fileno(), 16384) if interruptible else pipe.read1(16384)
                except BlockingIOError:
                    stop_io.wait(0.01)
                    continue
                if not chunk:
                    break
                if not output and pipe is proc.stdout:
                    operations.trace("first_raw_byte", size=len(chunk), probe=int(probe))
                if len(output) + len(chunk) > 8 * 1024 * 1024:
                    raise Failed("CLI response too large")
                output.extend(chunk)
                if emit and pipe is proc.stdout:
                    with ready_lock:
                        if not ready:
                            received_at = time.monotonic()
                        ready.extend(chunk)
                    readable.set()
            return bytes(output)

        def flush(final=False):
            # Dispatch on the calling thread, keeping its cancellation context
            # and coalescing tiny writes (including CR/LF) into one UI update.
            if not emit or cancel.is_set():
                return
            with ready_lock:
                if (
                    not final
                    and ready
                    and b"\n" not in ready
                    and not ((agy_frames is not None or codex_json) and ready.endswith(b"}"))
                    and time.monotonic() - received_at < 0.015
                ):
                    return
                part = decoder.decode(ready, final=final)
                ready.clear()
            if part:
                try:
                    emit(part)
                except _StreamComplete:
                    # AGY may send its result in the next read. The short grace
                    # below bounds the wait without waiting for process exit.
                    if agy_frames is None or not agy_frames.confirmed:
                        raise

        # Drain both pipes while writing: even a blocked stdin must be cancellable.
        writer = pool.submit(copy_context().run, write)
        stdout = pool.submit(copy_context().run, read, proc.stdout)
        stderr = pool.submit(read, proc.stderr)
        pending = {writer, stdout, stderr}
        terminate = getattr(proc, "_terminate_tree", None)
        stopped = False
        finish_by = None

        def describe(exc, *, forced=False, missing_eof=False):
            # Never copy even a prefix of stderr: launchers may echo stdin,
            # credentials or account data. Expose only a fixed category.
            summary = "empty"
            if errors:
                issue = failure(errors[-8192:].decode("utf8", "replace"), "")
                summary = issue.code if str(issue) else "redacted"
            exc.details = (
                f"timeout={round(timeout, 2):g}s · exit={proc.returncode}"
                f"{' (terminated)' if forced else ''} · stdin_eof={stdin_eof}"
                f" · stdout_eof={'missing' if missing_eof else 'received'} · stderr={summary}"
            )
            if agy_frames is not None:
                stage = (
                    "final" if agy_frames.final else
                    "stream" if agy_frames.answer_seen else
                    "first_answer" if agy_frames.seen else "first_frame"
                )
                exc.details += f" · stage={stage}"
            return exc

        try:
            while pending or proc.poll() is None:
                if cancel.is_set():
                    raise Failed("Cancelled")
                now = time.monotonic()
                if agy_frames is not None and (agy_frames.final or agy_frames.confirmed):
                    # One NDJSON request, one terminal result. Allow normal
                    # exit (including a failure) before reaping a stuck host.
                    # Give a trailing result a brief chance to confirm a fast ping.
                    # A lone delta still ends the ping promptly, as reachable only.
                    grace = 0.1 if agy_frames.confirmed else 0.25
                    finish_by = finish_by or min(deadline, now + grace)
                    if now >= finish_by:
                        raise _StreamComplete
                if now >= deadline:
                    raise Failed("CLI timeout")
                if terminate and proc.poll() is not None:
                    # npm's root may finish while detached helpers still have
                    # inherited write handles. Let the readers drain and see EOF.
                    terminate()
                    terminate = None
                if pending:
                    # Pipe data is available long before a reader future ends.
                    # Wake on each write, with a bounded wait for stop/exit.
                    readable.wait(0.025)
                    readable.clear()
                    done = {f for f in pending if f.done()}
                    pending -= done
                    for future in done:
                        future.result()
                else:
                    cancel.wait(0.02)
                flush()
            flush(final=True)
            if cancel.is_set():
                raise Failed("Cancelled")
        except _StreamComplete:
            # Keep this distinct from caller cancellation. Drain the pipes for
            # the Codex model receipt and preserve an already-failed exit.
            stopped = proc.poll() is None
            kill(proc)
            if cancel.is_set():
                raise Failed("Cancelled") from None
        except BaseException as exc:
            missing_eof = not stdout.done()
            forced = proc.poll() is None
            kill(proc)
            if isinstance(exc, Failed):
                describe(exc, forced=forced, missing_eof=missing_eof)
            raise
        finally:
            if interruptible:
                stop_io.set()
        out, err = stdout.result(), stderr.result()
        if account and proc.returncode:
            diagnostic = (out + err).decode("utf8", "replace")
            if re.search(
                r"unknown flag|flag provided but not defined|unrecognized option",
                diagnostic,
                re.I,
            ):
                raise Failed("CLI status unavailable")
            if (
                args[-2:] == ["login", "--status"]
                and proc.returncode == 1
                or _SIGN_IN.search(diagnostic)
            ):
                raise Failed("CLI authentication required")
            raise Failed("CLI status unavailable")
        if account and not out.strip() and ("status" in args or "--status" in args):
            out = err
        if proc.returncode and not stopped:
            # Some CLIs report account errors as JSON on stdout, not stderr.
            check_arguments(err[:4096].decode("utf8", "replace"))
            diagnostic = (err[-8192:] + b"\n" + out[-8192:]).decode("utf8", "replace")
            raise describe(failure(diagnostic, f"CLI failed (exit {proc.returncode})"))
        if not probe and not account and not out.strip() and err.strip():
            raise describe(failure(err[-8192:].decode("utf8", "replace"), "Empty response"))
        if codex_receipt is not None:
            # Codex exec puts the resolved model in its startup banner on stderr.
            # No other part of the banner or stderr leaves this transport.
            banner = ANSI.sub("", err[:4096].decode("utf-8", "replace"))
            match = re.search(r"(?im)^model:[ \t]+(\S+)[ \t]*\r?$", banner)
            if match and (resolved := _model_id(match[1])):
                codex_receipt(resolved)
        return (out + (err if probe else b"")).decode("utf-8", "replace")


_DOUBAO_LOG = re.compile(
    r"init modules take times\s*:\s*\d+(?:\.\d+)?\s*(?:milliseconds?|ms)"
    r"|\[\d+:\d+:\d+/\d+(?:\.\d+)?:(?:ERROR|WARNING|INFO|FATAL):[^\]]+\].*"
    r"|\(null\)",
    re.I,
)


def _doubao_session(line):
    if not line.startswith("{") or '"session_id"' not in line:
        return False
    try:
        pairs = json.loads(line, object_pairs_hook=list)
    except (ValueError, RecursionError):
        return False
    # A duplicate field or any additional payload disqualifies a protocol header.
    if len(pairs) != 2:
        return False
    event = dict(pairs)
    return (
        event.keys() == {"type", "session_id"}
        and event["type"] == "session"
        and type(event["session_id"]) in (str, int)
    )


class _DoubaoOutput:
    """Strip only the text-mode preamble. All lines after it belong to the reply."""

    def __init__(self):
        self.started = False
        self.pending = ""

    def feed(self, text):
        if self.started:
            return text
        text = self.pending + text
        self.pending = ""
        end = text.rfind("\n") + 1
        answer = self.clean(text[:end])
        remainder = text[end:]
        if self.started:
            return answer + remainder
        # Only a possible session header or launcher banner needs a newline.
        # Plain text can be shown immediately, including Chinese without spaces.
        prefix = remainder.lstrip().lower()
        if (
            not prefix
            or prefix.startswith(("{", "[", "("))
            or (
                "init modules take times".startswith(prefix)
                or prefix.startswith("init modules take times")
            )
        ):
            self.pending = remainder
            return answer
        self.started = True
        return answer + remainder

    def clean(self, text):
        start = 0
        while start < len(text) and not self.started:
            end = text.find("\n", start)
            end = len(text) if end == -1 else end + 1
            line = text[start:end].lstrip("\ufeff").strip()
            if not line or _DOUBAO_LOG.fullmatch(line):
                start = end
                continue
            self.started = True
            if _doubao_session(line):
                start = end
        return text[start:]


def _restrict_tools(name, args, cwd, env):
    """Apply per-invocation restrictions before locking the disposable cwd."""
    env.update(CI="1", NO_COLOR="1", BROWSER="none", TERM="dumb", PWD=str(cwd))
    if name == "gemini":
        policy = cwd.parent / "no-tools.toml"
        policy.write_text(
            '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n',
            encoding="utf8",
        )
        args[args.index("{policy}")] = str(policy)
    elif name == "qwen":
        env["QWEN_CODE_MODELS_DEV_REFRESH"] = "off"
    elif name == "opencode":
        # Plan mode alone can still launch a shell. Apply a deny-all rule to
        # the isolated standalone server, including MCP and delegated tools.
        deny = {"action": "*", "resource": "*", "effect": "deny"}
        config = {
            "permissions": [deny],
            "agents": {"plan": {"permissions": [deny]}},
            "policies": [{"action": "tool.use", "resource": "*", "effect": "deny"}],
            "snapshots": False,
        }
        (cwd / "opencode.json").write_text(json.dumps(config), encoding="utf8")
        env.update(OPENCODE_DB=":memory:", OPENCODE_DISABLE_AUTOUPDATE="1")
    elif name == "kimi":
        # Kimi print mode can auto-approve commands, even in a fresh folder.
        # Its explicit empty allowlist is enforced at the dispatch boundary.
        agent = cwd.parent / "study.md"
        agent.write_text(
            "---\nname: study\ndescription: Text tutor\ntools: []\nsubagents: []\n---\n"
            "Answer only the supplied task. Do not call tools or open files.\n",
            encoding="utf8",
        )
        args[args.index("{agent}")] = str(agent)
        args[args.index("{empty}")] = str(cwd)


def _plain_answer(name, text):
    if name == "kimi":
        text = re.sub(r"(?m)^• ", "", text)
    elif name == "aider":
        text = re.sub(
            r"(?im)^(?:Aider v\d|(?:Main |Weak )?Model: |Git repo: |Repo-map: "
            r"|Tokens: \d[\d.km,]* sent|Cost: \$|Price: \$).*?(?:\n|$)", "", text,
        )
    check_text_error(text)
    return text.strip()


class CliSubprocessProvider:
    connection_probe = False
    lane = "interactive"

    def __init__(
        self,
        name,
        cfg,
        model,
        timeout,
        effort="",
        *,
        custom_path="",
        stream_events=False,
        capture_model=False,
    ):
        self.custom_path = custom_path
        self.stream_events = stream_events
        self.capture_model = capture_model
        self.cfg = (
            cfg
            if name == "cli"
            else dict(
                command=name,
                args=PRESETS[name],
                env_passthrough=[
                    "HOME",
                    "USERPROFILE",
                    "APPDATA",
                    "LOCALAPPDATA",
                    "CODEX_HOME",
                    "HOMEDRIVE",
                    "HOMEPATH",
                ],
            )
        )
        self.timeout = float(self.cfg.get("timeout", timeout))
        if not 0 < self.timeout <= 900:
            raise Failed("Invalid timeout")
        self.model = model
        self.launcher = None
        self.reply_complete = None
        self.probe_matches_route = True
        self.response_model = ""
        self._partial = []
        self.requested_model = _model_id(model)
        self.name = name
        if effort not in EFFORT_LEVELS:
            raise Failed("Invalid reasoning effort")
        self.effort = effort

    def probe(self, args, cancel):
        return self._run("", cancel, args)

    def complete(self, prompt, cancel, *, image=None, on_delta=None):
        self.response_model = ""
        self.reply_complete = None
        self.probe_matches_route = True
        self._partial = []
        return self._run(prompt, cancel, image=image, on_delta=on_delta)

    @property
    def partial_text(self):
        """Allow non-live consumers of structured CLI output to recover assistant text."""
        return "".join(self._partial) if not self.connection_probe else ""

    def _run(self, prompt, cancel, probe_args=None, image=None, on_delta=None):
        timeout = self.timeout
        if probe_args is not None:
            timeout = min(timeout, 4)
        elif self.connection_probe:
            timeout = min(timeout, PROBE_TIMEOUT)
        key = (self.name, self.custom_path)
        command = None
        if self.name == "agy":
            if cancel.is_set():
                raise Failed("Cancelled")
            command = executable(*key) if self.custom_path else executable(self.name)
            self.launcher = _launcher_identity(command)
        model, effort = self.model, self.effort
        ping = (
            self.connection_probe
            and probe_args is None
            and self.name in ("agy", "claude", "codex", "doubao")
        )
        if (
            probe_args is None
            and not self.connection_probe
            and not _current_profile(key, self.launcher)
            and (
                self.name in {"claude", "doubao"}
                and effort
                or self.name == "agy"
                and (_model_id(model) or effort)
            )
        ):
            _ensure_profile(
                self.name, self.custom_path, cancel, time.monotonic() + timeout, self.launcher
            )
        # Optional discovery has a separate short budget. A slow or missing
        # help command cannot consume the actual request's generation time.
        queued = False
        if probe_args is None:
            lane = (
                "probe"
                if self.connection_probe
                else ("vision" if image is not None else self.lane)
            )
            lock = _lane_lock(
                self.name, self.custom_path or self.cfg.get("command", ""), lane
            )
            queued = _admit(lock, cancel, timeout if self.connection_probe else queue_budget(timeout))
        try:
            if queued:
                operations.progress("running", 0, 0, "")
            if cancel.is_set():
                raise Failed("Cancelled")
            helper = self.name in {"doubao", "agy"}
            with tempfile.TemporaryDirectory(
                prefix="coach-", ignore_cleanup_errors=helper
            ) as tmp:
                cwd = Path(tmp) / "work"
                cwd.mkdir()
                cfg = self.cfg
                mode = cfg.get("input_mode", "stdin")
                args = list(cfg.get("args", []))
                if self.name == "cli":
                    # Custom launchers supply their own flags. JSONL is opt-in.
                    events = probe_args is None and (
                        self.stream_events or cfg.get("stream_events") is True
                    )
                else:
                    events = (
                        probe_args is None
                        and self.name not in TEXT_CLI
                        and (
                            ping
                            or self.stream_events
                            or self.name == "agy"
                            or self.capture_model
                            and self.name in ("claude", "doubao")
                        )
                    )
                if probe_args is not None:
                    args = probe_args
                elif self.name in PRESETS:
                    if self.name == "aider":
                        mode = "file"
                    if model and not _model_id(model):
                        raise Failed("Invalid CLI model")
                    profile = _current_profile(key, self.launcher)
                    if ping:
                        # After a restart the saved model can contain a high
                        # suffix. Reuse local aliases without probing the CLI or
                        # replacing the profile used by ordinary generations.
                        if not profile and self.name == "agy" and model:
                            profile = _cli_profile(key, _agy_models(""))
                        if not profile and self.name == "codex":
                            profile = _cli_profile(key, _codex_models())
                        effort = _connection_effort(self.name, model, profile)
                    if self.name == "agy":
                        if profile and profile.agy_args:
                            args = list(profile.agy_args)
                            if "--print-timeout" in args:
                                args[args.index("--print-timeout") + 1] = f"{timeout:g}s"
                        if model:
                            model, effort = agy_wire_model(
                                model, effort, self.custom_path, profile=profile
                            )
                            self.requested_model = model
                        if ping:
                            # A low-cost alias can prove the service is reachable
                            # without exercising the exact saved lesson route.
                            expected_model, expected_effort = agy_wire_model(
                                self.model, self.effort, self.custom_path, profile=profile
                            )
                            self.probe_matches_route = model == expected_model and (
                                not expected_effort or expected_effort == effort
                            )
                    if model:
                        at = 1 if self.name in ("codex", "opencode") else 0
                        args[at:at] = ["--model", model]
                    if effort:
                        levels, channel = (
                            (profile.levels, profile.channel) if profile else ({}, ())
                        )
                        fallback = CODEX_LEVELS if self.name == "codex" else channel
                        resolved = (
                            effort
                            if ping
                            else normalize_effort(effort, levels.get(model, fallback))
                        )
                        if resolved and self.name == "codex":
                            args[1:1] = ["-c", f"model_reasoning_effort={resolved}"]
                        elif (
                            resolved
                            and profile
                            and profile.effort_flag
                            and (
                                self.name != "claude"
                                or "haiku" not in self.model.lower()
                            )
                        ):
                            args[:0] = ["--effort", resolved]
                if image is not None:
                    params = (
                        ["--image", "{image}"]
                        if self.name == "codex"
                        else cfg.get("image_args")
                    )
                    if (
                        mode not in ("stdin", "file")
                        or not isinstance(params, list)
                        or params.count("{image}") != 1
                        or not all(isinstance(a, str) for a in params)
                    ):
                        raise Failed("CLI vision unavailable")
                    pictures = image if isinstance(image, list) else [image]
                    if not pictures:
                        raise Failed("CLI vision unavailable")
                    attachments = []
                    for number, (mime, raw) in enumerate(pictures):
                        ext = {"image/jpeg": ".jpg", "image/png": ".png"}.get(mime)
                        if not ext:
                            raise Failed("CLI vision unavailable")
                        picture = Path(tmp) / f"question-{number}{ext}"
                        picture.write_bytes(raw)
                        picture.chmod(0o600)
                        attachments.extend(
                            str(picture) if a == "{image}" else a for a in params
                        )
                    at = len(args) - 1 if args[-1:] == ["-"] else len(args)
                    args[at:at] = attachments
                stdin = prompt.encode("utf8")
                if self.name == "agy" and probe_args is None:
                    event = {"event": "user", "message": {"content": prompt}}
                    stdin = json.dumps(event, ensure_ascii=False).encode("utf8") + b"\n"
                if mode in ("arg", "file"):
                    key = "{file}" if mode == "file" else "{prompt}"
                    if mode == "file":
                        path = Path(tmp) / "input.txt"
                        path.write_bytes(stdin)
                        path.chmod(0o600)
                        value = str(path)
                    else:
                        value = prompt
                    if key not in args:
                        args.append(key)
                    args = [value if a == key else a for a in args]
                    stdin = None
                elif mode != "stdin":
                    raise Failed("Invalid CLI input mode")
                env = (
                    _account_environment(self)
                    if self.name == "agy" else environment(cfg.get("env_passthrough", []))
                )
                command = command or (
                    executable(cfg["command"], self.custom_path)
                    if self.custom_path
                    else executable(cfg["command"])
                )
                if self.name == "doubao" and sys.platform.startswith("linux"):
                    env.update(environment(["XDG_DATA_HOME"]))
                text_only = self.name in TEXT_CLI and probe_args is None
                if text_only:
                    _restrict_tools(self.name, args, cwd, env)
                if probe_args is not None:
                    # Keep even help commands away from account state and credentials.
                    env = (
                        environment([])
                        | dict.fromkeys(
                            (
                                "HOME",
                                "USERPROFILE",
                                "APPDATA",
                                "LOCALAPPDATA",
                                "CODEX_HOME",
                            ),
                            str(cwd),
                        )
                        | {"CI": "1", "BROWSER": "none", "NO_COLOR": "1"}
                    )
                    if self.name == "doubao":
                        # The npm launcher looks inside the real profile for the
                        # native runtime. Run its help with a disposable profile.
                        if (
                            Path(command[-1])
                            .as_posix()
                            .lower()
                            .endswith("/@bytedance/doubao-cli/scripts/run.cjs")
                        ):
                            command = executable("doubao", str(_doubao_runtime()))
                        home = Path(tmp) / "profile"
                        home.mkdir()
                        env["USERPROFILE"] = str(home)
                        if os.name == "nt":
                            for var, folder in (
                                ("LOCALAPPDATA", "Local"),
                                ("APPDATA", "Roaming"),
                            ):
                                target = home / "AppData" / folder
                                target.mkdir(parents=True)
                                env[var] = str(target)
                        else:
                            env["XDG_DATA_HOME"] = str(home)
                            if sys.platform == "darwin":
                                env["HOME"] = str(home)
                doubao = self.name == "doubao" and probe_args is None
                plain = [*command, *args]
                if events:
                    if doubao:
                        args[args.index("--output-format") + 1] = "stream-json"
                        # Older releases default to text and have no format flag.
                        at = plain.index("--output-format")
                        del plain[at : at + 2]
                    elif self.name == "claude":
                        args += [
                            "--verbose",
                            "--output-format",
                            "stream-json",
                            "--include-partial-messages",
                        ]
                    elif self.name == "codex":
                        args.insert(1, "--json")
                command = [*command, *args]
                stream = _DoubaoOutput() if doubao and on_delta and not events else None
                frames = (
                    AnswerStream(
                        self.name,
                        on_delta or self._partial.append,
                        connection_probe=ping,
                    )
                    if events
                    else None
                )
                clean = TextFilter()
                plain_parts = []

                def publish(line):
                    if cancel.is_set():
                        return
                    if frames:
                        frames.feed(line)
                        if frames.confirmed:
                            raise _StreamComplete
                        return
                    if cfg.get("strip_ansi", True):
                        line = clean.feed(line)
                    if stream:
                        line = stream.feed(line)
                    if line:
                        plain_parts.append(line)
                        on_delta(line)

                def call(argv):
                    if cancel.is_set():
                        raise Failed("Cancelled")
                    if time.monotonic() >= deadline:
                        raise Failed("CLI timeout")
                    options = {}
                    if self.name == "agy" and frames:
                        options["agy_frames"] = frames
                    if self.name == "codex" and frames:
                        options["codex_json"] = True
                    if (
                        (self.capture_model or ping)
                        and self.name == "codex"
                        and probe_args is None
                    ):
                        options["codex_receipt"] = self._record_model
                    return invoke(
                        argv,
                        stdin,
                        cwd,
                        env,
                        deadline - time.monotonic(),
                        cancel,
                        probe=probe_args is not None,
                        on_delta=publish
                        if frames
                        or (on_delta and not self.connection_probe and not text_only)
                        else None,
                        **options,
                    )

                with readonly(cwd):
                    # Preparation, sandbox setup and queueing are not generation.
                    if probe_args is None:
                        structured = frames and self.name in ("agy", "codex")
                        operations.lesson_stage("starting_cli" if structured else "waiting_response")
                    # A rejected display-flag retry shares the inference budget.
                    deadline = time.monotonic() + timeout
                    try:
                        text = call(command)
                    except _StreamComplete:
                        # An alternate runner may dispatch synchronously.
                        text = ""
                    except StreamOptionRejected:
                        # Retry only a rejected display flag with no model frames.
                        # The original isolation, model and stdin stay intact.
                        # AGY's private stdin protocol requires paired JSON output.
                        if (
                            not frames
                            or frames.seen
                            or self.name in ("agy", "cli")
                            or "".join(frames.partial).strip()
                        ):
                            raise
                        frames = None
                        stream = _DoubaoOutput() if doubao else None
                        if self.name == "codex":
                            operations.lesson_stage("waiting_response")
                        text = call(plain)
                # A helper may briefly keep the empty Windows cwd open.
                if os.name == "nt" and helper and not cancel.is_set():
                    for _ in range(10):
                        try:
                            cwd.rmdir()
                            break
                        except PermissionError:
                            if cancel.wait(0.05):
                                break
                if cancel.is_set():
                    raise Failed("Cancelled")
                if frames:
                    if not frames.seen and not frames.partial and text:
                        frames.feed(text)
                    # Some launchers still return the exact requested
                    # plaintext reply. Accept it only after a clean process exit.
                    if (
                        ping
                        and self.name in ("codex", "agy")
                        and not frames.seen
                        and (text or "").strip().upper() in ("OK", "OK.")
                    ):
                        if self.name == "agy":
                            self.reply_complete = False
                        return "OK"
                    answer = frames.finish()
                    if self.name == "agy":
                        self.reply_complete = frames.complete_reply is not None
                    self.response_model = frames.model or self.response_model
                    return answer
                if cfg.get("strip_ansi", True):
                    text = TextFilter().feed(text or "")
                if text_only:
                    answer = _plain_answer(self.name, text)
                    if not answer:
                        raise Failed("Invalid CLI response")
                    if self.connection_probe and answer.upper() not in ("OK", "OK."):
                        raise failure(answer)
                    if on_delta:
                        on_delta(answer)
                    return answer
                if doubao:
                    text = _DoubaoOutput().clean(text)
                    if (
                        on_delta
                        and stream
                        and stream.pending
                        and (tail := stream.clean(stream.pending))
                    ):
                        plain_parts.append(tail)
                        on_delta(tail)
                if plain_parts:
                    delivered = "".join(plain_parts)
                    if not text or not text.startswith(delivered):
                        text = delivered
                if probe_args is None:
                    if not text or not text.strip():
                        raise Failed("Invalid CLI response")
                    check_text_error(text)
                if self.connection_probe and text.strip().upper() not in ("OK", "OK."):
                    # A legacy launcher without structured streaming has no
                    # frame type to distinguish replies from startup banners.
                    raise failure(text)
                return text
        finally:
            if probe_args is None:
                lock.release()

    def _record_model(self, name):
        self.response_model = name
