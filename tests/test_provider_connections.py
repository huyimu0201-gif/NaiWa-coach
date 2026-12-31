"""One-shot connection and discovery jobs. No real credentials, network or launchers."""

from contextlib import nullcontext
import json
import os
from threading import Event

import pytest

from cram_coach import embeddings, providers, service
from cram_coach.providers import cli


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    for key in ("HOME", "USERPROFILE", "CODEX_HOME", "LOCALAPPDATA"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(providers, "_LEVELS", {})
    monkeypatch.setattr(embeddings, "_LOCAL", {})
    monkeypatch.setattr(cli, "readonly", lambda _: nullcontext())
    monkeypatch.setattr(cli, "executable", lambda name, path="": [name])

    def unexpected(*_args, **_kwargs):
        pytest.fail("Unexpected model call")

    monkeypatch.setattr(cli, "invoke", unexpected)
    for transport in ("HTTPConnection", "HTTPSConnection"):
        monkeypatch.setattr(providers.http.client, transport, unexpected)


AGY_EVENTS = (
    '\ufeff\x1b[0mStartup log\n{"event":"init","init":{"model":"team/alpha:low","cwd":"PRIVATE"}}\n'
    '{"event":"step_update","step_update":{"step_type":"tool","text_delta":"PRIVATE"}}\n'
    '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"O"}}\n'
    '{"event":"result","result":{"status":"SUCCESS","response":"OK"}}\n'
    '{"event":"usage","model":"PRIVATE"}\nRuntime closed\n{incomplete log'
)


@pytest.mark.parametrize("login", ["no_flag", "broken_help", "alt_command", "omitted"])
def test_legacy_agy_probes_and_runs_advertised_options(tmp_path, monkeypatch, login):
    settings = tmp_path / ".gemini/antigravity-cli/settings.json"
    settings.parent.mkdir(parents=True)
    settings.write_text(
        json.dumps(
            {
                "modelProvider": "other",
                "customModels": [
                    "my-alias",
                    {"id": "also-mine", "endpoint": "PRIVATE"},
                ],
                "customModelsConfig": {
                    "customModels": {
                        "third": {"key": "PRIVATE"},
                        "https://PRIVATE": {},
                        "--bad": {},
                    }
                },
            }
        )
    )
    calls = []

    def invoke(args, stdin, cwd, env, timeout, cancel, **options):
        assert args[0] == "agy"
        calls.append(args[1:])
        if args[1:] == ["--help"]:
            assert env["HOME"] == str(cwd)
            return (
                "--sandbox --input-format --output-format -p --model\n"
                "  models List models\n"
                + ("  login Sign in" if login != "omitted" else "")
            )
        if args[1:] == ["login", "--help"]:
            if login == "broken_help":
                raise cli.Failed("CLI timeout")
            return (
                "  status Show current account"
                if login == "alt_command"
                else "  --no-browser"
            )
        if args[1:] == ["login", "status"]:
            assert login == "alt_command" and options["account"]
            return "Signed in"
        if args[1:] == ["models"]:
            assert options["account"] and stdin is None
            return "Available models:\nMODEL ID\tDescription\nteam/alpha:low\tLow (default)\n"
        assert "--no-server" not in args and "--mode" not in args
        assert "--sandbox" in args and args[-2:] == ["-p", ""]
        assert args.count("stream-json") == 2
        assert "--effort" not in args and args[1:3] == ["--model", "team/alpha:low"]
        assert (
            b"PRIVATE" not in stdin
            and json.loads(stdin)["message"]["content"] == "Reply with OK only."
        )
        return AGY_EVENTS

    monkeypatch.setattr(cli, "invoke", invoke)
    monkeypatch.setattr(providers, "_probe_json", lambda *_: {})
    startup = service.handle(tmp_path, "local_tools")
    assert startup["agy"]["models"] == ["my-alias", "also-mine", "third"]
    assert not calls and "PRIVATE" not in repr(startup)
    result = service.model(tmp_path, "doctor", provider="agy", draft={})
    assert list(result) == ["agy"]
    info = result["agy"]
    assert info["available"] and "PRIVATE" not in repr(result)
    assert info["models"] == ["team/alpha:low", "my-alias", "also-mine", "third"]
    assert ["login", "--status"] not in calls
    draft = dict(core="agy", core_model="team/alpha:low", core_effort="high")
    checked = service.model(tmp_path, "test", draft=draft, message="PRIVATE")
    assert checked["provider"] == "agy" and checked["model"] == "team/alpha:low"
    assert checked["model_source"] == "reported" and checked["latency_ms"] >= 0
    assert "PRIVATE" not in repr(checked) and not (tmp_path / "config.toml").exists()


def test_agy_table_with_banners_and_duplicate_variants():
    summary = cli._account_models(
        "agy",
        """
Available models for this account:
│ Display name    │ Model ID        │ Description  │
│ Chat Pro        │ alpha-medium    │ default      │
│ Chat Pro        │ alpha-high      │ High effort  │
│ Chat Lite       │ beta/flash:low  │ Low latency  │
│ Bad             │ --bad           │ not an ID    │
Model ID: explicit-v1
* explicit-v1  Default (starred)
extra-id - with description
2026-01-01 10:04:11 [DEBUG] done
    """,
        cli.model_summary([]),
    )
    assert summary["models"] == ["alpha", "beta/flash:low", "explicit-v1", "extra-id"]
    assert summary["model_details"][0]["effort_models"]["high"] == "alpha-high"


def test_agy_stream_and_plain_final_match_with_trailing_logs(monkeypatch):
    def invoke(*args, on_delta=None, **kwargs):
        if on_delta:
            for i in range(0, len(AGY_EVENTS), 9):
                on_delta(AGY_EVENTS[i : i + 9])
        return AGY_EVENTS

    monkeypatch.setattr(cli, "invoke", invoke)
    backend = cli.CliSubprocessProvider("agy", {}, "", 5)
    parts = []
    assert backend.complete("question", Event(), on_delta=parts.append) == "OK"
    assert "".join(parts) == "OK" and backend.response_model == "team/alpha:low"
    assert backend.complete("question", Event()) == "OK"
    response = '{"event":"result","result":{"status":"ERROR","error":"quota exhausted PRIVATE"}}\nLOG'
    monkeypatch.setattr(cli, "invoke", lambda *args, **kwargs: response)
    with pytest.raises(cli.Failed, match="quota"):
        backend.complete("question", Event())
    response = AGY_EVENTS.partition('{"event":"result"')[0]
    assert backend.complete("question", Event()) == "O"


def test_agy_explicit_signout_and_cancelled_refresh_do_not_replace_profile(monkeypatch):
    backend = cli.CliSubprocessProvider("agy", {}, "", 4)
    help_text = " ".join(cli.PRESETS["agy"]) + "\n  models List models\n  login Sign in"
    monkeypatch.setattr(
        cli.CliSubprocessProvider,
        "probe",
        lambda self, args, _: "--status" if args[0] == "login" else help_text,
    )
    calls = []

    def account(_backend, command, cancel):
        calls.append(command)
        return "Unauthenticated"

    monkeypatch.setattr(cli, "_account_command", account)
    assert cli._account_status(backend, help_text, Event()) == "unauthenticated"
    assert cli._probe_cli("agy", "", Event())["auth_status"] == "unauthenticated"
    assert calls == [["login", "--status"]] * 2
    active = cli._probed_levels[("agy", "")]
    stopped = Event()
    stopped.set()
    cli._probe_cli("agy", "", stopped)
    assert cli._probed_levels[("agy", "")] is active


def test_model_effort_inheritance_matches_provider():
    settings = providers.DEFAULTS | dict(
        core="codex",
        core_model="core-model",
        core_effort="high",
        index_provider="agy",
    )
    assert providers._route(settings, "index", False) == ("agy", "", "")
    assert providers._route(settings, "test_teacher", False) == (
        "codex",
        "core-model",
        "high",
    )


def test_cloud_refresh_separates_embeddings_and_rejects_endpoint_substitution(
    tmp_path, monkeypatch
):
    calls = []

    def probe(target, path, timeout, *, key, limit):
        calls.append((target.hostname, path, key))
        return {
            "data": [
                {"id": "chat-model"},
                {"id": "text-embedding-small"},
                {"id": "mine", "capabilities": ["embedding"]},
                {"id": "echo-PRIVATE"},
                {"id": "https://private.invalid/"},
                {},
                None,
            ]
        }

    monkeypatch.setattr(providers, "_probe_json", probe)
    draft = dict(base_url="https://draft.invalid/v1", api_key="PRIVATE")
    report = service.model(tmp_path, "doctor", provider="openai", draft=draft)
    assert list(report) == ["openai"] and "PRIVATE" not in repr(report)
    assert report["openai"]["models"] == ["chat-model"]
    assert report["openai"]["embedding_models"] == ["text-embedding-small", "mine"]
    with pytest.raises(ValueError):
        service.model(
            tmp_path,
            "doctor",
            provider="openai",
            draft=draft,
            base_url="https://different.invalid",
        )
    assert calls == [("draft.invalid", "/v1/models", "PRIVATE")]


@pytest.mark.parametrize(
    "role", ["core", "light", "index", "reasoning", "vision", "auxiliary"]
)
def test_draft_roles_are_ephemeral_and_do_not_stream_credential_echoes(
    tmp_path, monkeypatch, role
):
    path = tmp_path / "config.toml"
    path.write_text('[web]\ncore="offline"\nreasoning_provider="offline"\n')
    before = path.read_bytes()
    calls = []

    class Cloud:
        status = 200

        def __init__(self, host, port, timeout):
            assert host == "draft.invalid" and timeout == 9

        def request(self, method, path, body, headers):
            assert (method, path) == ("POST", "/v1/chat/completions")
            assert headers["Authorization"] == "Bearer PRIVATE"
            payload = json.loads(body)
            assert payload["model"] == "draft-model" and payload["stream"] is True
            assert payload["max_tokens"] == 16
            assert "PRIVATE" not in body and "student" not in body
            calls.append(payload)

        def getresponse(self):
            return self

        def read(self, size):
            return b'{"model":"actual-v2","choices":[{"message":{"content":"OK PRIVATE"}}]}'

        def close(self):
            pass

    monkeypatch.setattr(providers.http.client, "HTTPSConnection", Cloud)
    task = {"light": "test_light", "core": "test"}.get(role, "test_teacher")
    route = role if role in ("core", "light") else role + "_provider"
    draft = service.handle(tmp_path, "settings") | {
        route: "openai",
        role + "_model": "draft-model",
        "base_url": "https://draft.invalid/v1",
        "api_key": "PRIVATE",
        "timeout": 9,
    }
    for _ in range(2):
        result = service.model(
            tmp_path,
            task,
            draft=draft,
            role=role,
            message="student",
            on_delta=lambda _: pytest.fail("Unexpected stream"),
        )
        assert result["provider"] == "openai" and result["model_source"] == "reported"
        assert result["model"] == "actual-v2" and not result["cache_hit"]
        assert "PRIVATE" not in repr(result) and result["latency_ms"] >= 0
    assert len(calls) == 2 and path.read_bytes() == before
    assert not (tmp_path / "cache").exists()


def test_doctor_and_test_do_not_rebind_saved_key(tmp_path):
    path = tmp_path / "config.toml"
    path.write_text('[web]\ncore="openai"\napi_key="PRIVATE"\n')
    before = path.read_bytes()
    for draft in (dict(base_url="https://elsewhere.invalid"), dict(api_key="")):
        result = service.model(tmp_path, "test", draft=draft)
        assert result["error_code"] == "auth" and "PRIVATE" not in repr(result)
        report = service.model(tmp_path, "doctor", provider="openai", draft=draft)
        assert report["openai"]["skipped"] and "PRIVATE" not in repr(report)
    for draft in (
        [],
        {"api_key": "a\nb"},
        {"agy_path": "relative"},
        {"command": "anything"},
    ):
        assert service.model(tmp_path, "test", draft=draft)["error_code"] == "invalid"
    assert before == path.read_bytes()


@pytest.mark.parametrize(
    "reason,expected",
    [
        ("CLI executable unavailable", "not_installed"),
        ("CLI authentication required", "not_signed_in"),
        ("CLI timeout", "timeout"),
        ("CLI quota exhausted", "quota"),
        ("HTTP 401", "auth"),
        ("HTTP 404", "transport"),
        ("HTTP 429", "rate_limited"),
        ("CLI failed with token PRIVATE", "transport"),
    ],
)
def test_safe_failure_categories(tmp_path, monkeypatch, reason, expected):
    def fail(*_args, **_kwargs):
        raise cli.Failed(reason)

    monkeypatch.setattr(cli.CliSubprocessProvider, "complete", fail)
    result = service.model(
        tmp_path, "test_teacher", draft={"reasoning_provider": "agy"}
    )
    assert result["provider"] == "offline" and not result["text"]
    assert result["error_code"] == expected and expected in result["diagnostic"]
    assert "PRIVATE" not in repr(result) and "prompt" not in result


def test_unknown_model_in_successful_exit_is_a_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(
        cli.CliSubprocessProvider,
        "complete",
        lambda self, *a, **kw: "Error: model PRIVATE not found",
    )
    result = service.model(tmp_path, "test", draft={"core": "codex"})
    assert result["error_code"] == "model_not_found" and "PRIVATE" not in repr(result)


@pytest.mark.parametrize("provider", ["claude", "doubao", "codex"])
def test_cli_draft_uses_reported_model_when_available(tmp_path, monkeypatch, provider):
    def invoke(args, *rest, **kwargs):
        if provider == "codex":
            kwargs["codex_receipt"]("actual-model")
            return "OK"
        assert "stream-json" in args
        return (
            '{"type":"system","model":"actual-model","session_id":"PRIVATE"}\n'
            '{"type":"result","result":"OK"}'
        )

    monkeypatch.setattr(cli, "invoke", invoke)
    result = service.model(
        tmp_path, "test", draft={"core": provider, "core_model": "alias"}
    )
    assert result["model"] == "actual-model" and result["model_source"] == "reported"
    assert "PRIVATE" not in repr(result)


def test_ollama_refresh_matches_search_endpoint(tmp_path, monkeypatch):
    paths = []
    url = "http://127.0.0.1:11434/prefix/api/chat"

    def tags(target, path, timeout):
        paths.append(path)
        return {
            "models": [
                {"name": "bge-m3:latest", "capabilities": ["embedding"]},
                {"name": "custom", "capabilities": ["embedding"]},
                {"name": "bge-remote", "remote_host": "PRIVATE"},
                {"name": "unavailable:cloud"},
                None,
            ]
        }

    monkeypatch.setattr(providers, "_probe_json", tags)
    info = service.model(
        tmp_path, "doctor", provider="local", draft={"local_url": url}
    )["ollama"]
    assert info["running"] and info["embedding_models"] == ["bge-m3:latest", "custom"]
    assert not info["available"] and not info["default_model"]
    assert not providers._recommend({"ollama": info}) and "PRIVATE" not in repr(info)
    route = embeddings._discover(url)
    assert route.model == "bge-m3:latest" and paths == ["/prefix/api/tags"] * 2
    assert not (tmp_path / "config.toml").exists()
