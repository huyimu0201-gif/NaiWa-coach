"""Read-only desktop discovery. No account queries, model calls or configuration edits."""

import json
from pathlib import Path
import sys
import threading

from . import db, embeddings, mcp_server, providers
from .providers import cli


def available(data):
    # Resolve executable shims the same way as the teaching transport. A usable
    # launcher says nothing about whether a student is signed in.
    settings = providers._settings(db.config(data))
    results = {}
    for name in cli.PRESETS:
        try:
            cli.executable(name, settings[name + "_path"])
            found = True
        except (cli.Failed, OSError, ValueError, RuntimeError):
            found = False
        results[name] = dict(
            binary_detected=found,
            installed=found,
            available=found,
            verified=False,
            auth_status="unknown",
            flags=[],
            security="仅检查本机程序，未验证登录",
        )
        if found and name == "agy":
            results[name].update(cli._agy_models(""))
        elif found and name in cli.TEXT_CLI:
            results[name].update(cli._tool_models(name))

    # /api/tags only lists models. Do not run Ollama or issue /api/show, chat,
    # embeddings, redirects, or a request to the configured cloud provider.
    target = providers.endpoint(settings["local_url"], local=True)
    tags = providers._probe_json(
        target, providers._ollama_prefix(target.path) + "/api/tags", 0.35
    ).get("models")
    models, embedding_models = [], []
    if isinstance(tags, list):
        for entry in tags:
            model = embeddings.local_model(entry)
            if not model:
                continue
            name, embedding = model
            if embedding:
                embedding_models.append(name)
            elif not providers.NON_CHAT.search(name):
                models.append(
                    providers.infer_model_capabilities(name, provider="ollama")
                )
    results["ollama"] = dict(
        binary_detected=bool(cli.find_launcher("ollama")),
        installed=isinstance(tags, list) or bool(cli.find_launcher("ollama")),
        running=isinstance(tags, list),
        embedding_models=embedding_models,
        available=bool(models),
        verified=False,
        auth_status="unknown",
        flags=[],
        security="仅查询回环地址的本地模型列表",
        **providers.model_summary(models),
    )
    route = providers._route(settings, "tutor_live", False)
    label = "ollama" if route[0] == "local" else route[0]
    if label in results:
        current = results[label]
        state = providers.readiness.status(data, db.config(data), settings, route,
                                           detected=current["binary_detected"])
        current.update(connection=state)
        if state["last_error"] in {"auth", "not_signed_in"}:
            current["auth_status"] = "unauthenticated"
    return results


def mcp_info(data):
    # Keep the venv interpreter path in source mode. Resolving its symlink
    # could inadvertently select the system interpreter and lose dependencies.
    args = [] if getattr(sys, "frozen", False) else ["-m", "cram_coach"]
    args.append("mcp")
    root = Path(data).expanduser().resolve()
    custom = root != db.DEFAULT.expanduser().resolve()
    if custom:
        args.extend(["--data-dir", str(root)])
    return dict(
        command=str(Path(sys.executable).absolute()),
        args=args,
        tools=len(mcp_server.TOOLS),
        custom_data_dir=custom,
    )


class McpCheck:
    """Run only this installation's stdio server, never a browser-supplied command."""

    def __init__(self):
        self.active = threading.Lock()
        self.cancel = threading.Event()
        self.last_ok = None

    def status(self):
        if self.cancel.is_set():
            return "unavailable"
        if self.active.locked():
            return "testing"
        if self.last_ok is None:
            return "untested"
        return "available" if self.last_ok else "unavailable"

    def close(self):
        self.cancel.set()
        if self.active.acquire(timeout=2):
            self.active.release()

    def run(self, data):
        def failure(code):
            if code != "mcp_busy":
                self.last_ok = False
            return dict(ok=False, tools=0, courses=0, error=code)

        if not self.active.acquire(blocking=False):
            return failure("mcp_busy")
        try:
            if self.cancel.is_set():
                return failure("mcp_unavailable")
            info = mcp_info(data)
            version = mcp_server.VERSIONS[0]
            requests = [
                dict(id=1, method="initialize", params=dict(protocolVersion=version)),
                dict(method="notifications/initialized"),
                dict(id=2, method="tools/list"),
                dict(
                    id=3,
                    method="tools/call",
                    params=dict(name="list_courses", arguments={}),
                ),
            ]
            wire = "".join(
                json.dumps(dict(jsonrpc="2.0", **item)) + "\n" for item in requests
            )
            # Reuse the cancellable no-console transport and its child-job cleanup.
            reply = cli.invoke(
                [info["command"], *info["args"]],
                wire.encode("utf8"),
                Path(__file__).resolve().parents[1],
                None,
                12,
                self.cancel,
            )
            seen = {r["id"]: r["result"] for r in map(json.loads, reply.splitlines())}
            tools = {item["name"] for item in seen[2]["tools"]}
            courses = seen[3]["structuredContent"]["courses"]
            if (
                seen[1]["protocolVersion"] != version
                or "list_courses" not in tools
                or seen[3]["isError"]
                or not isinstance(courses, list)
            ):
                return failure("mcp_invalid")
            # No course titles, protocol payloads, child logs or settings in HTTP.
            self.last_ok = True
            return dict(ok=True, tools=len(tools), courses=len(courses))
        except (OSError, cli.Failed) as exc:
            return failure(
                "mcp_timeout" if str(exc) == "CLI timeout" else "mcp_unavailable"
            )
        except (KeyError, TypeError, ValueError, RecursionError):
            return failure("mcp_invalid")
        finally:
            self.active.release()
