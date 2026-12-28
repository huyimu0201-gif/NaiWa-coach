"""Provider acceptance with disposable profiles and simulated CLI / HTTP wires."""

from contextlib import contextmanager
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
from threading import Event
import tomllib

import pytest

from cram_coach import providers, service
from cram_coach.course_package import _redactor
from cram_coach.providers import cli


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(name)
    for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"):
        monkeypatch.setenv(name, str(tmp_path))
    monkeypatch.setattr(providers, "_LEVELS", {})


@pytest.mark.parametrize("name", ["gemini", "qwen", "opencode", "aider", "kimi"])
def test_read_only_cli_completion_and_probe(tmp_path, monkeypatch, name):
    locked, seen, emitted = [], [], []

    @contextmanager
    def readonly(cwd):
        locked.append(cwd)
        try:
            yield
        finally:
            locked.pop()

    def run(argv, stdin, cwd, env, timeout, cancel, **kwargs):
        assert locked == [cwd]
        assert cwd != Path.cwd() and str(cwd) == env["PWD"]
        assert "PRIVATE" not in repr(argv) and "UNRELATED_SECRET" not in env
        assert kwargs["on_delta"] is None
        assert argv[0] == name and argv[argv.index("--model") + 1] == "example/chat"
        assert not ({"--auto", "--yolo", "--yes-always", "--effort"} & set(argv))
        if name == "aider":
            assert {"ask", "--dry-run", "--no-git", "--no-suggest-shell-commands"} <= set(argv)
            file = Path(argv[argv.index("--message-file") + 1])
            assert file.parent == cwd.parent and stdin is None
            stdin = file.read_bytes()
        if name == "qwen":
            assert {"--safe-mode", "plan", "--exclude-tools"} <= set(argv)
            assert argv[argv.index("--max-tool-calls") + 1] == "0"
        if name == "gemini":
            assert "plan" in argv
            rules = tomllib.loads(Path(argv[argv.index("--policy") + 1]).read_text())["rule"]
            assert rules == [{"toolName": "*", "decision": "deny", "priority": 999}]
        if name == "opencode":
            assert argv[1] == "run" and {"plan", "--standalone"} <= set(argv)
            config = json.loads((cwd / "opencode.json").read_text())
            assert config["permissions"] == [{"action": "*", "resource": "*", "effect": "deny"}]
            assert env["OPENCODE_DB"] == ":memory:"
        if name == "kimi":
            assert "--stdin" in argv
            assert "tools: []" in Path(argv[argv.index("--agent-file") + 1]).read_text()
        seen.append((cwd, stdin))
        return {"kimi": "• OK", "aider": "Aider v1\nModel: main\nOK\nTokens: 26 sent"}.get(name, "OK")

    monkeypatch.setattr(cli, "readonly", readonly)
    monkeypatch.setattr(cli, "invoke", run)
    monkeypatch.setattr(cli, "executable", lambda tool: [tool])
    monkeypatch.setenv("UNRELATED_SECRET", "PRIVATE")
    draft = dict(core=name, core_model="example/chat", core_effort="high")
    result = service.model(tmp_path, "test", draft=draft, message="PRIVATE")
    assert result["provider"] == name and result["model"] == "example/chat"
    assert b"PRIVATE" not in seen[0][1] and b"Reply with OK only." in seen[0][1]
    assert not (tmp_path / "config.toml").exists()
    providers.save(tmp_path, draft)
    result = providers.run(tmp_path, "tutor_live", {"topic": "PRIVATE"}, on_delta=emitted.append)
    assert result["provider"] == name and emitted == ["OK"]
    assert b"PRIVATE" in seen[-1][1] and not locked
    assert not any(path.parent.exists() for path, _ in seen)


def test_rescan_does_not_start_clients_or_probe_accounts(tmp_path, monkeypatch):
    installed = set()

    def launcher(name, path):
        if name not in installed:
            raise cli.Failed("CLI executable unavailable")
        return [str(tmp_path / name)]

    monkeypatch.setattr(cli, "executable", launcher)
    monkeypatch.setattr(cli, "find_launcher", lambda _: None)
    monkeypatch.setattr(cli, "invoke", lambda *_: pytest.fail("unexpected CLI launch"))
    monkeypatch.setattr(providers, "_probe_json", lambda target, *_: {} if target.hostname == "127.0.0.1" else pytest.fail())
    assert not any(item["installed"] for item in service.handle(tmp_path, "local_tools").values())
    installed.update(cli.TEXT_CLI)
    profiles = {
        ".gemini/settings.json": '{"model":{"name":"alpha"}}',
        ".qwen/settings.json": '{"modelProviders":{"openai":[{"id":"qwen-chat","apiKey":"PRIVATE"}]}}',
        ".config/opencode/opencode.json": '{"provider":{"team":{"models":{"beta":{}}}}}',
        ".aider.model.metadata.json": '{"team/dialog":{"cost":10}}',
        ".kimi-code/config.toml": 'default_model = "main"\n[models.main]\napi_key = "PRIVATE"\n',
    }
    for path, content in profiles.items():
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text(content)
    result = service.handle(tmp_path, "local_tools")
    assert len(result) == 10
    assert {key for key, item in result.items() if item["installed"]} == installed
    assert {result[name]["models"][0] for name in installed} == {
        "alpha", "qwen-chat", "team/beta", "team/dialog", "main",
    }
    assert "PRIVATE" not in repr(result) and str(tmp_path) not in repr(result)
    if os.name == "nt":
        assert cli.FLAGS & subprocess.CREATE_NO_WINDOW


@pytest.mark.skipif(os.name != "nt", reason="Windows install locations")
def test_common_windows_install_location(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", "")
    root = tmp_path / ".local/bin"
    root.mkdir(parents=True)
    custom = root / "kimi.exe"
    custom.touch()
    assert cli.executable("kimi") == [str(custom.resolve())]
    npm = tmp_path / "npm"
    target = npm / "node_modules/@google/gemini-cli/bundle/gemini.js"
    target.parent.mkdir(parents=True)
    target.touch()
    node = npm / "node.exe"
    node.touch()
    (npm / "gemini.cmd").write_text('"%dp0%/node_modules/@google/gemini-cli/bundle/gemini.js" %*')
    assert cli.executable("gemini") == [str(node), str(target)]


@pytest.mark.parametrize("name", list(cli.TEXT_CLI))
def test_selective_model_listing(tmp_path, monkeypatch, name):
    def help(self, args, event):
        return " ".join([*cli.PRESETS[name], "--model {custom,small}", "--list-models"])

    def listing(backend, args, event):
        assert args == cli._LIST[name]
        if name == "gemini":
            return '[{"id":"team/model"},{"id":"other/service"},{"id":"sk-secret/team"}]'
        return "team/model\n- other/service\nhttps://bad.invalid/PATH\nsk-secret/team\n"

    monkeypatch.setattr(cli.CliSubprocessProvider, "probe", help)
    monkeypatch.setattr(cli, "_account_command", listing)
    result = service.model(tmp_path, "doctor", provider=name)
    assert list(result) == [name] and result[name]["available"]
    expected = (["team/model", "other/service"] if name in cli._LIST else []) + ["custom", "small"]
    assert result[name]["models"] == expected
    assert not result[name]["supports_effort"]


@pytest.mark.parametrize("protocol,suffix", [("openai", "chat/completions"), ("anthropic", "messages")])
def test_proxy_root_normalization(protocol, suffix):
    for path in ("", "/", "/v1", "/v1/", "/v1/models", "/v1/v1/" + suffix + "/", "/" + suffix):
        assert providers.api_root("https://proxy.invalid/api" + path, protocol) == "https://proxy.invalid/api/v1"
    for url in ("http://external.invalid", "https://user:pass@bad.invalid", "https://bad.invalid/?key=SECRET"):
        with pytest.raises(ValueError):
            providers.api_root(url, protocol)


class Response(BytesIO):
    status = 200

    def __init__(self, raw):
        super().__init__(raw)
        self.streaming = raw.startswith(b"event:")

    def getheader(self, name):
        return "text/event-stream; charset=utf-8" if self.streaming else "application/json"


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
def test_custom_model_listing_and_generation(tmp_path, monkeypatch, protocol):
    calls = []
    native = protocol == "anthropic"
    method = "/messages" if native else "/chat/completions"
    url = "https://proxy.invalid/api/v1" + method + "/"
    key = "SECRET-token"
    endpoint = {"anthropic_url": url} if native else {"base_url": url, "custom_openai": True}

    class Remote:
        def __init__(self, host, port, timeout):
            assert host == "proxy.invalid"

        def request(self, verb, path, body=None, headers=None):
            calls.append((verb, path, body))
            if native:
                assert headers["x-api-key"] == key and "Authorization" not in headers
                assert headers["anthropic-version"] == "2023-06-01"
            else:
                assert headers["Authorization"] == "Bearer " + key and "x-api-key" not in headers
            if verb == "GET":
                assert path == "/api/v1/models" and not body
                self.response = b'{"data":[{"id":"chat-v2"},{"id":"SECRET-token"}]}'
                return
            payload = json.loads(body)
            assert path == "/api/v1" + method and key not in body
            assert payload["model"] == "chat-v2" and payload["messages"][-1]["role"] == "user"
            if native:
                assert "reasoning_effort" not in payload and payload["max_tokens"] > 0
                self.response = b'{"model":"actual","content":[{"type":"thinking","thinking":"HIDDEN"},{"type":"text","text":"OK"}]}'
            else:
                self.response = b'{"model":"actual","choices":[{"message":{"content":"OK"}}]}'

        def getresponse(self):
            return Response(self.response)

        def close(self):
            pass

    monkeypatch.setattr(providers.http.client, "HTTPSConnection", Remote)
    draft = dict(core=protocol, core_model="chat-v2", api_key=key, **endpoint)
    listed = service.model(tmp_path, "doctor", provider=protocol, draft=draft)
    assert listed[protocol]["models"] == ["chat-v2"] and key not in repr(listed)
    tested = service.model(tmp_path, "test", draft=draft)
    assert tested["provider"] == protocol and tested["model"] == "actual"
    assert "Reply with OK only." in calls[1][2] and not (tmp_path / "config.toml").exists()
    saved = service.handle(
        tmp_path, "save", values=dict(core=protocol, core_model="chat-v2", **endpoint),
        api_key=key, api_key_url=url, api_key_provider=protocol,
    )
    assert key not in repr(saved)
    assert saved["has_anthropic_key"] == native and saved["has_api_key"] != native
    for task in ("tutor_live", "quiz", "grade", "hint"):
        result = providers.run(tmp_path, task, {"topic": "sample"})
        assert result["provider"] == protocol and result["text"] == "⚠️ OK"
    assert len(calls) == 6
    switched = {"anthropic_url" if native else "base_url": "https://elsewhere.invalid/v1"}
    assert service.model(tmp_path, "test", draft=switched)["error_code"] == "auth"
    assert len(calls) == 6


def test_anthropic_stream_ignores_non_text_and_stops_at_message_stop(tmp_path, monkeypatch):
    events = [
        ("message_start", {"message": {"model": "test-actual"}}),
        ("content_block_delta", {"delta": {"type": "thinking_delta", "thinking": "PRIVATE"}}),
        ("content_block_delta", {"delta": {"type": "text_delta", "text": "概念 SECRET-"}}),
        ("content_block_delta", {"delta": {"type": "text_delta", "text": "key 例题"}}),
        ("message_stop", {}),
        ("content_block_delta", {"delta": {"type": "text_delta", "text": "PRIVATE"}}),
    ]
    body = "".join(f"event: {k}\r\ndata: {json.dumps(dict(type=k, **v))}\r\n\r\n" for k, v in events)

    class Stream:
        def __init__(self, host, port, timeout):
            pass

        def request(self, method, path, payload, headers):
            assert path == "/v1/messages"
            assert json.loads(payload)["stream"] is True and headers["Accept"] == "text/event-stream"

        def getresponse(self):
            return Response(body.encode())

        def close(self):
            pass

    monkeypatch.setattr(providers.http.client, "HTTPSConnection", Stream)
    transport = providers.AnthropicProvider("https://example.invalid", "SECRET-key", "test", 10)
    emitted = []
    answer = transport.complete("Explain", Event(), emitted.append)
    assert transport.response_model == "test-actual"
    assert answer == "".join(emitted) == "概念 [redacted] 例题"
    body = body.partition("event: message_stop")[0]
    with pytest.raises(providers.Failed, match="truncated"):
        transport.complete("Explain", Event(), emitted.append)
    body = 'event: error\ndata: {"type":"error","error":"PRIVATE"}\n\n'
    with pytest.raises(providers.Failed) as exc:
        transport.complete("Explain", Event(), emitted.append)
    assert "PRIVATE" not in str(exc.value)


def test_independent_native_keys(tmp_path):
    url = "https://example.invalid/v1"
    providers.save(tmp_path, {"base_url": url}, api_key="openai-secret")
    saved = providers.save(
        tmp_path, {"anthropic_url": url}, api_key="messages-secret", api_key_provider="anthropic",
    )
    assert saved["has_api_key"] and saved["has_anthropic_key"] and "secret" not in repr(saved)
    with pytest.raises(ValueError, match="endpoint changed"):
        providers.save(tmp_path, {}, api_key="other", api_key_url="https://wrong.invalid", api_key_provider="anthropic")
    cleared = providers.save(tmp_path, {}, api_key="", api_key_url=url, api_key_provider="anthropic")
    assert not cleared["has_anthropic_key"] and cleared["has_api_key"]


def test_export_redacts_native_keys_including_env_overrides(tmp_path, monkeypatch):
    providers.save(
        tmp_path, {"anthropic_url": "https://example.invalid/v1"},
        api_key="standalone-secret", api_key_provider="anthropic",
    )
    monkeypatch.setenv("NAIWA_COACH_ANTHROPIC_API_KEY", "env-inherited")
    monkeypatch.setenv("CRAM_COACH_ANTHROPIC_API_KEY", "env-legacy")
    clean = _redactor(tmp_path)
    for key in ("standalone-secret", "env-inherited", "env-legacy"):
        assert clean("notes " + key) == "[已隐藏]"
    assert clean("notes") == "notes"
