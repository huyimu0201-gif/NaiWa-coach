"""Exercise real request construction without network or personal credentials."""

from io import BytesIO
import json
import os
from threading import Event

import pytest

from cram_coach import providers as p, service


class Reply(BytesIO):
    def __init__(self, data, status=200):
        self.status = status
        self.sse = isinstance(data, bytes)
        super().__init__(data if self.sse else json.dumps(data).encode())

    def getheader(self, name):
        return "text/event-stream" if self.sse else "application/json"

    def readline(self, size):
        if self.sse and self.tell() == len(self.getbuffer()):
            pytest.fail("Probe waited for teardown after receiving OK")
        return super().readline(size)


@pytest.fixture
def wire(monkeypatch):
    for key in os.environ.copy():
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    monkeypatch.setattr(p, "_LEVELS", {})
    calls, responses = [], []

    class Server:
        def __init__(self, host, port, timeout):
            pass

        def request(self, method, path, body, headers):
            assert method == "POST" and "demo-only" not in body
            calls.append((path, json.loads(body)))

        def getresponse(self):
            return responses.pop(0)

        def close(self):
            pass

    for transport in ("HTTPConnection", "HTTPSConnection"):
        monkeypatch.setattr(p.http.client, transport, Server)
    return calls, responses


@pytest.mark.parametrize(
    "task,role,model,levels,effort,cap",
    [
        ("test", "core", "gpt-5-mini", None, "minimal", "max_completion_tokens"),
        ("test_light", "light", "o3", None, "low", "max_completion_tokens"),
        (
            "test_teacher",
            "reasoning",
            "custom",
            ["high", "minimal", "low"],
            "minimal",
            "max_completion_tokens",
        ),
        ("test_teacher", "vision", "gpt-4o", None, None, "max_tokens"),
        ("test", "core", "gpt-5-mini", [], None, "max_tokens"),
    ],
)
def test_tiny_ping_stops_on_split_ok(
    tmp_path, wire, task, role, model, levels, effort, cap
):
    calls, responses = wire
    url = "https://proxy.invalid/v1"
    if levels is not None:
        p._remember(
            "openai",
            url,
            [
                p.infer_model_capabilities(
                    model, raw_entry={"supported_reasoning_levels": levels}
                )
            ],
        )
    route = role if role in ("core", "light") else role + "_provider"
    draft = {
        route: "openai",
        role + "_model": model,
        role + "_effort": "high",
        "base_url": url,
        "custom_openai": True,
        "api_key": "demo-only",
    }
    reply = Reply(
        b'data: {"model":"actual","choices":[{"delta":{"reasoning_content":"OK"}}]}\n\n'
        b'data: {"choices":[{"delta":{"content":"O"}}]}\n\n'
        b'data: {"choices":[{"delta":{"content":"K"}}]}\n\n'
    )
    responses.append(reply)
    result = p.test_connection(tmp_path, task, Event(), draft=draft, role=role)
    assert result["model"] == "actual" and result["provider"] == "openai"
    assert reply.closed and draft[role + "_effort"] == "high"
    assert not (tmp_path / "config.toml").exists()
    [(path, request)] = calls
    assert path == "/v1/chat/completions"
    assert request == {
        "model": model,
        "messages": [{"role": "user", "content": "Reply with OK only."}],
        "stream": True,
        cap: 16,
        **({"reasoning_effort": effort} if effort else {}),
    }


def test_quick_setup_does_not_change_lesson_effort_on_test(tmp_path, wire):
    calls, responses = wire
    settings = service.handle(
        tmp_path,
        "configure_provider",
        api_key="demo-only",
        preset="openai",
        model="gpt-5.2",
        core_effort="xhigh",
    )
    assert settings["core_effort"] == "xhigh" and settings["light_effort"] == ""
    responses.extend(
        Reply({"choices": [{"message": {"content": "OK"}}]}) for _ in range(2)
    )
    assert service.model(tmp_path, "test")["provider"] == "openai"
    assert p.settings(tmp_path)["core_effort"] == "xhigh"
    assert p.run(tmp_path, "lesson", {})["provider"] == "openai"
    assert calls[0][1]["reasoning_effort"] == "low"
    assert calls[1][1]["reasoning_effort"] == "xhigh"
    assert "max_completion_tokens" not in calls[1][1]
    with pytest.raises(ValueError, match="effort"):
        service.handle(
            tmp_path,
            "configure_provider",
            api_key="demo-only",
            preset="openai",
            core_effort="unknown",
        )


def test_anthropic_uses_native_effort_and_only_visible_text(
    tmp_path, wire, monkeypatch
):
    calls, responses = wire
    model = "claude-sonnet-4-6"
    address = "https://proxy.invalid/messages"
    monkeypatch.setattr(p, "_probe_json", lambda *a, **kw: {"data": [{"id": model}]})
    details = p._openai_models(address, "demo-only", Event(), provider="anthropic")
    assert details["effort_levels"] == ["low", "medium", "high"]
    p.save(
        tmp_path,
        dict(
            core="anthropic",
            core_model=model,
            core_effort="high",
            anthropic_url=address,
        ),
        api_key="demo-only",
        api_key_provider="anthropic",
    )
    responses.extend(
        [
            Reply(
                b'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"OK"}}\n\n'
                b'data: {"type":"message_start","message":{"model":"reported"}}\n\n'
                b'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n'
            ),
            Reply({"content": [{"type": "text", "text": "lesson"}]}),
        ]
    )
    assert p.test_connection(tmp_path, "test", Event())["model"] == "reported"
    assert p.run(tmp_path, "lesson", {})["provider"] == "anthropic"
    for (path, request), (limit, level) in zip(
        calls, [(16, "low"), (16_384, "high")], strict=True
    ):
        assert path == "/v1/messages" and request["max_tokens"] == limit
        assert request["output_config"] == {"effort": level}
        assert "reasoning_effort" not in request


@pytest.mark.parametrize("model,think", [("qwen3:4b", False), ("gpt-oss:20b", "low")])
def test_native_ollama_does_not_wait_for_done(tmp_path, wire, model, think):
    calls, responses = wire
    responses.append(
        Reply(b'{"message":{"thinking":"OK"}}\n{"message":{"content":"OK"}}\n')
    )
    draft = dict(
        core="local",
        local_url="http://127.0.0.1:11434",
        core_model=model,
        core_effort="high",
    )
    result = p.test_connection(tmp_path, "test", Event(), draft=draft)
    assert result["provider"] == "local"
    [(path, request)] = calls
    assert path == "/api/chat" and request["stream"]
    assert request["think"] == think and request["options"] == {"num_predict": 16}


def test_boolean_only_ollama_uses_none_on_openai_compatible_url(tmp_path, wire):
    calls, responses = wire
    url = p.DEFAULTS["local_url"]
    model = "qwen3:8b"
    info = p.infer_model_capabilities(
        model, provider="ollama", raw_entry={"capabilities": ["thinking"]}
    )
    assert info["effort_levels"] == []
    p._remember("ollama", url, [info])
    responses.append(Reply({"choices": [{"message": {"content": "OK"}}]}))
    checked = p.test_connection(
        tmp_path,
        "test",
        Event(),
        draft={
            "core": "local",
            "local_url": url,
            "core_model": model,
        },
    )
    assert checked["provider"] == "local"
    [(path, request)] = calls
    assert path == "/v1/chat/completions"
    assert request["max_tokens"] == 16 and request["reasoning_effort"] == "none"


def test_saved_private_model_effort_survives_restart_until_explicitly_disabled(
    tmp_path, wire
):
    calls, responses = wire
    url = "https://proxy.invalid/v1"
    p.save(
        tmp_path,
        dict(
            core="openai",
            core_model="private",
            base_url=url,
            custom_openai=True,
            core_effort="high",
        ),
        api_key="demo-only",
    )
    responses.extend(
        Reply({"choices": [{"message": {"content": "ok"}}]}) for _ in range(2)
    )
    assert p.run(tmp_path, "lesson", {})["provider"] == "openai"
    assert calls[0][1]["reasoning_effort"] == "high"
    info = p.infer_model_capabilities(
        "private", raw_entry={"supported_reasoning_levels": []}
    )
    p._remember("openai", url, [info])
    assert p.run(tmp_path, "lesson", {})["provider"] == "openai"
    assert "reasoning_effort" not in calls[1][1]


@pytest.mark.parametrize(
    "failure",
    [
        {"choices": [{"message": {"content": "", "reasoning_content": "OK"}}]},
        {"choices": [{"message": {"content": "O"}, "finish_reason": "length"}]},
        {"error": {"message": "demo-only"}},
    ],
)
def test_incomplete_or_invalid_ping_never_verifies(tmp_path, wire, failure):
    calls, responses = wire
    responses.append(Reply(failure))
    result = p.test_connection(
        tmp_path,
        "test",
        Event(),
        draft=dict(
            core="openai",
            core_model="gpt-5",
            api_key="demo-only",
        ),
    )
    assert len(calls) == 1 and result["provider"] == "offline"
    assert "demo-only" not in str(result)


def test_rejected_cap_retries_with_other_cap_without_relaxing_it(tmp_path, wire):
    calls, responses = wire
    responses.extend(
        [
            Reply({"error": "Unsupported parameter max_completion_tokens"}, 400),
            Reply({"choices": [{"message": {"content": "OK"}}]}),
        ]
    )
    result = p.test_connection(
        tmp_path,
        "test",
        Event(),
        draft=dict(
            core="openai",
            core_model="o3",
            api_key="demo-only",
        ),
    )
    assert result["provider"] == "openai" and len(calls) == 2
    assert calls[0][1]["max_completion_tokens"] == calls[1][1]["max_tokens"] == 16
    assert "max_completion_tokens" not in calls[1][1]
    assert calls[1][1]["reasoning_effort"] == "low"
