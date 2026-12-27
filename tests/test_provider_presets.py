"""Routing suggestions never require an account or an outbound request."""

import http.client
import json
from threading import Thread
from urllib.request import Request, urlopen

import pytest

from cram_coach import providers, service, web


@pytest.mark.parametrize(
    ("prefix", "provider", "host"),
    [
        ("sk-or-v1-", "openrouter", "openrouter.ai"),
        ("sk-proj-", "openai", "api.openai.com"),
        ("sk-svcacct-", "openai", "api.openai.com"),
        ("sk-ant-api", "anthropic", "api.anthropic.com"),
        ("AIza", "gemini", "generativelanguage.googleapis.com"),
        ("gsk_", "groq", "api.groq.com"),
    ],
)
def test_recognize_and_pin_key(tmp_path, monkeypatch, prefix, provider, host):
    def no_network(*a, **kw):
        pytest.fail("No discovery requests allowed")

    monkeypatch.setattr(http.client.HTTPSConnection, "connect", no_network)
    key = prefix + "synthetic-example"
    result = service.handle(tmp_path, "provider_presets", api_key=key)
    assert key not in str(result)
    assert result["detected"] == provider and not result["needs_selection"]
    assert not (tmp_path / "config.toml").exists()
    saved = service.handle(tmp_path, "configure_provider", api_key=key)
    assert key not in str(saved) and saved["has_api_key"]
    assert providers.endpoint(saved["base_url"], False).hostname == host
    assert providers.route_for(providers.settings(tmp_path), "tutor_live") == (
        "openai",
        result["selected"]["model"],
    )
    assert not providers.save(tmp_path, {"base_url": "https://local.example/v1"})[
        "has_api_key"
    ]


def test_ambiguous_endpoint_requires_selection(tmp_path, monkeypatch):
    key = "sk-" + "a" * 32
    for value in ("", key, "unknown"):
        preview = service.handle(tmp_path, "provider_presets", api_key=value)
        assert preview["needs_selection"] and not preview["selected"]
        with pytest.raises(ValueError):
            service.handle(tmp_path, "configure_provider", api_key=value)
    with pytest.raises(ValueError):
        service.handle(
            tmp_path, "configure_provider", api_key="gsk_example", preset="openai"
        )
    with pytest.raises(ValueError):
        service.handle(
            tmp_path, "configure_provider", api_key="not\na-key", preset="deepseek"
        )
    monkeypatch.setenv("NAIWA_COACH_BASE_URL", "https://different.example/api")
    with pytest.raises(ValueError):
        service.handle(tmp_path, "configure_provider", api_key=key, preset="qwen")
    assert not (tmp_path / "config.toml").exists()
    monkeypatch.delenv("NAIWA_COACH_BASE_URL")
    providers.save(tmp_path, {"reasoning_provider": "offline"})
    saved = service.handle(
        tmp_path,
        "configure_provider",
        api_key=key,
        preset="deepseek",
        model="deepseek-v4-pro",
    )
    assert saved["base_url"] == "https://api.deepseek.com"
    assert saved["core_model"] == "deepseek-v4-pro"
    assert providers.route_for(saved, "tutor_live")[0] == "offline"


def test_explicit_ark_route(tmp_path):
    saved = service.handle(
        tmp_path, "configure_provider", api_key="synthetic-ark-example", preset="doubao"
    )
    assert saved["base_url"] == "https://ark.cn-beijing.volces.com/api/v3"
    assert saved["core_model"].startswith("doubao-")


def test_http_preset_does_not_echo_key(tmp_path):
    key = "sk-or-v1-test-paste"
    with web.server(tmp_path, 0) as srv:
        thread = Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{srv.server_port}/api/providers/"
            with urlopen(base + "presets") as resp:
                assert len(json.load(resp)["presets"]) == 8
            for action in ("identify", "configure"):
                req = Request(
                    base + action,
                    data=json.dumps({"api_key": key}).encode(),
                    headers={"Content-Type": "application/json"},
                )
                with urlopen(req) as resp:
                    assert resp.headers["Cache-Control"] == "no-store"
                    assert key.encode() not in resp.read()
        finally:
            srv.shutdown()
            thread.join()
