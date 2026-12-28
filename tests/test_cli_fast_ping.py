"""Connection probes against local disposable children, never a real account."""

import json
import os
import sys
from threading import Event
import time

import pytest

from cram_coach import service
from cram_coach.providers import cli
from cram_coach.providers.wire import AnswerStream


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(name)
    for key in ("HOME", "USERPROFILE", "CODEX_HOME", "APPDATA", "LOCALAPPDATA"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(cli, "executable", lambda *_: pytest.fail("real launcher"))


def _events(name):
    if name == "agy":
        return [
            dict(event="init", init=dict(model="school-low")),
            dict(
                event="step_update",
                step_update=dict(step_type="tool", text_delta="PRIVATE"),
            ),
            dict(
                event="step_update",
                step_update=dict(step_type="agent_response", text_delta="O"),
            ),
        ]
    if name == "codex":
        return [
            dict(type="thread.started", thread_id="PRIVATE"),
            dict(type="item.completed", item=dict(type="reasoning", text="PRIVATE")),
            dict(
                type="item.completed",
                item=dict(type="agent_message", phase="commentary", text="PRIVATE"),
            ),
            dict(type="item.updated", item=dict(type="agent_message", text="O")),
        ]

    def event(kind, text):
        return dict(
            type="stream_event",
            event=dict(type="content_block_delta", delta=dict(type=kind, text=text)),
        )

    return [
        dict(type="system", subtype="init", model="school-low", session_id="PRIVATE"),
        event("thinking_delta", "PRIVATE"),
        event("input_json_delta", "PRIVATE"),
        event("text_delta", "  "),
        event("text_delta", "O"),
    ]


@pytest.mark.parametrize("name", ["agy", "claude", "codex", "doubao"])
def test_ping_stops_on_first_assistant_frame_and_reaps_tree(
    name, tmp_path, monkeypatch
):
    marker = tmp_path / "survivor"
    started = tmp_path / "helper-started"
    options = {
        "agy": ["--sandbox", "--no-server", "--model", "school-low", "stream-json"],
        "claude": [
            "--tools",
            "--include-partial-messages",
            "stream-json",
        ],
        "codex": ["--json", "read-only", "--ephemeral", "model_reasoning_effort=low"],
        "doubao": ["ask_always", "stream-json"],
    }
    if name == "agy":
        profiles = cli._agy_summary(
            [
                cli.infer_model_capabilities("school-" + level)
                for level in ("high", "low")
            ],
            "school-high",
        )
        cli._cache_levels((name, ""), profiles)
    monkeypatch.setattr(
        cli, "_ensure_profile", lambda *_: pytest.fail("unnecessary --help")
    )
    before = "".join(json.dumps(event) + "\n" for event in _events(name))
    child = (
        "import pathlib,sys,time\n"
        "pathlib.Path(sys.argv[1]).touch()\n"
        "time.sleep(.9)\n"
        "pathlib.Path(sys.argv[2]).touch()"
    )
    # No final event is emitted. The parent and helper would otherwise remain
    # alive and hold the output pipes open well beyond the connection target.
    script = (
        "import sys,time,subprocess,pathlib\n"
        f"assert all(flag in sys.argv for flag in {options[name]!r})\n"
        "assert 'Reply with OK only.' in sys.stdin.read()\n"
        "if sys.argv[1] in ('agy', 'claude'):\n"
        "    assert '--effort' not in sys.argv\n"
        "if sys.argv[1] == 'agy':\n"
        f"    subprocess.Popen([sys.executable, '-I', '-c', {child!r}, sys.argv[2], sys.argv[3]])\n"
        "    while not pathlib.Path(sys.argv[2]).exists(): time.sleep(.01)\n"
        "sys.stderr.write('model: school-low\\n')\n"
        f"data = {before!r}\n"
        "sys.stdout.write(data[:-4]); time.sleep(.02)\n"
        "sys.stdout.write(data[-4:]); time.sleep(15)\n"
    )
    monkeypatch.setattr(
        cli,
        "executable",
        lambda _: [
            sys.executable,
            "-I",
            "-u",
            "-c",
            script,
            name,
            str(started),
            str(marker),
        ],
    )
    backend = cli.CliSubprocessProvider(
        name, {}, "school-high" if name == "agy" else "sonnet", 7, "high"
    )
    backend.connection_probe = True
    start = time.monotonic()
    cancel = Event()
    assert backend.complete("Reply with OK only.", cancel) == "O"
    assert time.monotonic() - start < 5
    assert not cancel.is_set() and not cli._lane_lock(name, name, "probe").locked()
    assert backend.response_model == "school-low" and backend.effort == "high"
    if name == "agy":
        assert started.exists()
        time.sleep(1)
        assert not marker.exists()


@pytest.mark.parametrize(
    "name,frame",
    [
        ("agy", dict(event="init", init=dict(model="PRIVATE"))),
        (
            "agy",
            dict(
                event="step_update",
                step_update=dict(step_type="tool", text_delta="PRIVATE"),
            ),
        ),
        ("agy", dict(event="result", result=dict(status="ERROR", response="PRIVATE"))),
        ("codex", dict(type="turn.failed", error={"message": "PRIVATE"})),
        (
            "codex",
            dict(
                type="item.completed",
                item=dict(type="command_execution", text="PRIVATE"),
            ),
        ),
        (
            "codex",
            dict(
                type="item.completed",
                item=dict(type="agent_message", text="PRIVATE", status="failed"),
            ),
        ),
        (
            "claude",
            dict(type="stream_event", event=dict(type="error", message="PRIVATE")),
        ),
        (
            "claude",
            dict(
                type="stream_event",
                is_error=True,
                event=dict(type="text_delta", text="PRIVATE"),
            ),
        ),
        (
            "claude",
            dict(type="assistant", message=dict(role="user", content="PRIVATE")),
        ),
        (
            "claude",
            dict(
                type="assistant",
                message=dict(content=[dict(type="tool_use", text="PRIVATE")]),
            ),
        ),
        (
            "claude",
            dict(
                type="assistant",
                message=dict(content=[dict(type="thinking", text="PRIVATE")]),
            ),
        ),
        ("doubao", dict(type="delta", delta="PRIVATE")),
        ("doubao", dict(type="text_delta", text=" \n\t")),
        (
            "doubao",
            dict(type="result", subtype="error_during_execution", result="PRIVATE"),
        ),
        ("doubao", dict(type="result", result="Error: PRIVATE")),
        ("doubao", dict(type="result", result="insufficient quota PRIVATE")),
    ],
)
def test_non_answers_cannot_confirm_a_connection(name, frame):
    stream = AnswerStream(
        name, lambda _: pytest.fail("diagnostic leaked"), connection_probe=True
    )
    with pytest.raises(cli.Failed) as caught:
        stream.feed("banner PRIVATE\n" + json.dumps(frame) + "\n")
        stream.finish()
    assert "PRIVATE" not in str(caught.value) and not stream.confirmed


def test_explicit_minimal_level_wins_without_changing_normal_effort(monkeypatch):
    profile = cli._CliProfile({"test-model": ("high", "low", "minimal")}, (), {}, None)
    cli._probed_levels[("codex", "")] = profile
    calls = []

    def invoke(args, *_, on_delta, **kwargs):
        calls.append(args)
        if "--json" in args:
            on_delta(json.dumps(_events("codex")[-1]) + "\n")
            pytest.fail("probe continued after answer")
        return "complete response"

    monkeypatch.setattr(cli, "executable", lambda _: ["codex"])
    monkeypatch.setattr(cli, "invoke", invoke)
    ping = cli.CliSubprocessProvider("codex", {}, "test-model", 5, "high")
    ping.connection_probe = True
    assert ping.complete("Reply with OK only.", Event()) == "O"
    assert "model_reasoning_effort=minimal" in calls[0]
    regular = cli.CliSubprocessProvider("codex", {}, "test-model", 5, "high")
    assert regular.complete("question", Event()) == "complete response"
    assert "model_reasoning_effort=high" in calls[1] and "--json" not in calls[1]


def test_ordinary_generation_retains_agent_text_at_clean_eof():
    stream = AnswerStream("agy", lambda _: None)
    stream.feed(json.dumps(_events("agy")[-1]) + "\n")
    assert not stream.confirmed
    assert stream.finish() == "O"


@pytest.mark.parametrize(
    "name,model",
    [
        ("agy", "team/private-alias"),
        ("doubao", "team/private-alias"),
        ("claude", "haiku"),
        ("claude", "unknown-alias"),
        ("claude", "sonnet"),
    ],
)
def test_transient_ping_never_guesses_unsupported_effort_flags(
    tmp_path, monkeypatch, name, model
):
    calls = []

    def run(args, stdin, *_, on_delta, **kw):
        assert "--effort" not in args and "--help" not in args
        assert "stream-json" in args and model in args
        assert b"Reply with OK only." in stdin and b"PRIVATE" not in stdin
        calls.append(args)
        on_delta(json.dumps(_events(name)[-1]) + "\n")
        pytest.fail("unexpected second frame")

    monkeypatch.setattr(cli, "executable", lambda _: [name])
    monkeypatch.setattr(cli, "invoke", run)
    result = service.model(
        tmp_path,
        "test",
        draft=dict(core=name, core_model=model, core_effort="high"),
        message="PRIVATE",
    )
    assert result["provider"] == name and result["text"] == "OK"
    assert len(calls) == 1 and not (tmp_path / "config.toml").exists()


def test_legacy_stream_fallback_does_not_accept_startup_banner(monkeypatch):
    calls = []

    def invoke(args, *_, on_delta, **kwargs):
        calls.append(args)
        if "stream-json" in args:
            raise cli.StreamOptionRejected("CLI streaming unavailable")
        assert on_delta is None
        return "Started PRIVATE"

    monkeypatch.setattr(cli, "executable", lambda _: ["doubao"])
    monkeypatch.setattr(cli, "invoke", invoke)
    ping = cli.CliSubprocessProvider("doubao", {}, "", 4)
    ping.connection_probe = True
    with pytest.raises(cli.Failed, match="Invalid CLI response"):
        ping.complete(
            "Reply with OK only.",
            Event(),
            on_delta=lambda _: pytest.fail("banner leaked"),
        )
    assert len(calls) == 2


@pytest.mark.parametrize(
    "name,task", [("agy", "test_teacher"), ("codex", "test_light")]
)
def test_cold_ping_reuses_only_local_model_metadata(tmp_path, monkeypatch, name, task):
    path = tmp_path / ".gemini/antigravity-cli/settings.json"
    path.parent.mkdir(parents=True)
    path.write_text('{"model":"school-high","models":["school-low","school-high"]}')
    (tmp_path / "models_cache.json").write_text(
        '{"models":[{"slug":"school-high","supported_reasoning_levels":["high","minimal"]}]}'
    )
    calls = []

    def invoke(args, *_, on_delta, **kw):
        assert "--help" not in args and "--effort" not in args
        if name == "agy":
            assert args[args.index("--model") + 1] == "school-low"
        else:
            assert "model_reasoning_effort=minimal" in args
        calls.append(args)
        on_delta(json.dumps(_events(name)[-1]) + "\n")

    monkeypatch.setattr(cli, "executable", lambda _: [name])
    monkeypatch.setattr(cli, "invoke", invoke)
    draft = dict(core=name, core_model="school-high", core_effort="high")
    if task == "test_light":
        draft.update(light=name, light_model="school-high", light_effort="high")
    result = service.model(tmp_path, task, draft=draft)
    assert result["provider"] == name and not cli._probed_levels
    assert len(calls) == 1 and not (tmp_path / "config.toml").exists()
