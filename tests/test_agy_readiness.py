"""End-to-end settings and tutor readiness with an isolated AGY wire transport."""

import json
import os
from pathlib import Path
from threading import Event

import pytest

from cram_coach import providers, service
from cram_coach.providers import cli, readiness


@pytest.fixture(autouse=True)
def isolated_agy(tmp_path, monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(name)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(readiness, "_observations", {})
    monkeypatch.setattr(cli, "invoke", lambda *a, **kw: pytest.fail("Unexpected CLI"))
    monkeypatch.setattr(cli, "executable", lambda *a: [str(tmp_path / "agy.exe")])
    (tmp_path / "agy.exe").write_bytes(b"stub")
    (tmp_path / "config.toml").write_text(
        '[providers]\ncore="agy"\ncore_model="school-medium"\ncore_effort="medium"\ntimeout=9\n'
    )


def _step(text):
    return {"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": text}}


def _result(text):
    return {"event": "result", "result": {"status": "SUCCESS", "response": text}}


def _frames(*frames):
    return "".join(json.dumps(item) + "\n" for item in frames)


def test_help_timeout_does_not_imply_missing_executable_or_cached_capabilities(monkeypatch):
    def timeout(*args, **kwargs):
        raise cli.Failed("CLI timeout")

    monkeypatch.setattr(cli, "invoke", timeout)
    info = cli._probe_cli("agy", "", Event())
    assert info["installed"] and not info["available"]
    assert info["auth_status"] == "unknown"
    assert not cli._probed_levels


def test_failed_model_refresh_preserves_known_flags(monkeypatch):
    def invoke(command, *args, **kwargs):
        if command[-1] == "--help":
            return "--sandbox --input-format --output-format --print\n  models List models"
        raise cli.Failed("CLI timeout")

    monkeypatch.setattr(cli, "invoke", invoke)
    key = ("agy", "")
    backend = cli.CliSubprocessProvider("agy", {}, "", 4)
    backend.probe(["--help"], Event())
    cli._cache_levels(key, cli._agy_models(""), " ".join(cli.PRESETS["agy"]), backend.launcher)
    prior = cli._probed_levels[key]
    assert cli._probe_cli("agy", "", Event())["models_timeout"]
    assert cli._probed_levels[key] is prior


@pytest.mark.parametrize("frame", [
    _step("O"), _step("OK"), _step("OK."), _step("first fragment"),
    {"event": "message", "message": {"role": "assistant", "content": "OK", "final": False}},
    {"event": "message", "message": {"role": "assistant", "content": "OK", "status": "in_progress"}},
    {"event": "message", "message": {"role": "assistant", "content": [{"type": "text_delta", "text": "OK"}]}},
])
def test_reachable_fragment_does_not_verify_protocol(tmp_path, monkeypatch, frame):
    def ping(*args, on_delta, **kwargs):
        on_delta(_frames(frame))

    monkeypatch.setattr(cli, "invoke", ping)
    published = []
    receipt = providers.test_connection(tmp_path, "test_teacher", Event(), on_delta=published.append)
    state = receipt["connection"]
    assert state["binary_detected"] and state["config_saved"] and state["connection_reachable"]
    assert state["protocol_ok"] is None and not state["turn_ready"] and not published
    assert state == providers.settings(tmp_path)["connection"]


@pytest.mark.parametrize("text,verified", [("OK", True), ("other answer", False)])
def test_buffered_final_reply_decides_protocol(tmp_path, monkeypatch, text, verified):
    def ping(*args, on_delta, **kwargs):
        on_delta(_frames(_step("OK"), _result(text)))

    monkeypatch.setattr(cli, "invoke", ping)
    receipt = service.model(tmp_path, "test_teacher")
    assert receipt["connection"]["protocol_ok"] is verified
    assert not receipt["connection"]["turn_ready"]
    assert "_reply_complete" not in receipt and "other answer" not in repr(receipt)


def test_quick_alias_is_not_a_protocol_check_of_the_high_effort_model(tmp_path, monkeypatch):
    info = cli._agy_summary(
        [cli.infer_model_capabilities("school-" + level) for level in ("low", "high")],
        "school-high",
    )
    cli._cache_levels(("agy", ""), info)

    def ping(command, *args, **kwargs):
        assert command[command.index("--model") + 1] == "school-low"
        return _frames(_result("OK"))

    monkeypatch.setattr(cli, "invoke", ping)
    draft = {"core_model": "school-high", "core_effort": "high"}
    state = service.model(tmp_path, "test_teacher", draft=draft)["connection"]
    assert state["connection_reachable"] and state["protocol_ok"] is None
    assert not state["turn_ready"] and not state["config_saved"]
    assert providers.settings(tmp_path)["connection"]["connection_reachable"] is None


def test_live_readiness_requires_a_complete_turn_on_the_saved_route(tmp_path, monkeypatch):
    cli._cache_levels(("agy", ""), cli._agy_models(""))
    monkeypatch.setattr(cli, "invoke", lambda *a, **kw: _frames(_step("fragment")))
    partial = providers.run(tmp_path, "tutor_live", {"question": "test"})
    assert "fragment" in partial["text"]
    assert not providers.settings(tmp_path)["connection"]["turn_ready"]

    monkeypatch.setattr(cli, "invoke", lambda *a, **kw: _frames(_result("OK")))
    providers.run(tmp_path, "tutor_live", {"request": "grade_check"})
    assert not providers.settings(tmp_path)["connection"]["turn_ready"]
    providers.run(tmp_path, "tutor_live", {"question": "test"})
    ready = providers.settings(tmp_path)["connection"]
    assert ready["turn_ready"] and ready["last_turn_at"]

    for edit in ({"core_model": "other"}, {"core_effort": "high"}, {"timeout": 20}):
        state = service.model(tmp_path, "test_teacher", draft=edit)["connection"]
        assert not state["turn_ready"] and not state["config_saved"]
        assert providers.settings(tmp_path)["connection"] == ready
    (tmp_path / "agy.exe").write_bytes(b"new launcher")
    assert not providers.settings(tmp_path)["connection"]["turn_ready"]


def test_reuse_only_current_launcher_and_share_account_environment(tmp_path, monkeypatch):
    calls = []
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "XDG_CONFIG_HOME"):
        monkeypatch.setenv(name, "proxy-or-profile")
    monkeypatch.setenv("UNRELATED_PRIVATE", "secret")

    def invoke(command, stdin, cwd, env, *args, **kwargs):
        assert "UNRELATED_PRIVATE" not in env
        if kwargs.get("probe"):
            assert env["HOME"] == str(cwd) and "HTTPS_PROXY" not in env
            calls.append("help")
            printer = "--print" if calls.count("help") == 1 else "-p"
            return "--model --sandbox --input-format --output-format " + printer
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "XDG_CONFIG_HOME"):
            assert env[name] == "proxy-or-profile"
        if kwargs.get("account"):
            calls.append("login")
            return "Signed in"
        calls.append(command[-2])
        return _frames(_result("OK"))

    monkeypatch.setattr(cli, "invoke", invoke)
    backend = cli.CliSubprocessProvider("agy", {}, "school-medium", 5)
    cli._account_command(backend, ["login", "--status"], Event())
    assert backend.complete("first", Event()) == "OK"
    assert backend.complete("second", Event()) == "OK"
    assert service.model(tmp_path, "test_teacher")["connection"]["protocol_ok"]
    (tmp_path / "agy.exe").write_bytes(b"changed flags")
    assert backend.complete("third", Event()) == "OK"
    assert calls == ["login", "help", "--print", "--print", "--print", "help", "-p"]
