"""Real, disposable stdout producers plus deterministic CLI contention tests."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
import json
import os
from pathlib import Path
import sys
from threading import Event

import pytest

from cram_coach import providers
from cram_coach.providers import cli, wire


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(key)
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(cli, "_read_metadata", lambda *_: {})
    monkeypatch.setattr(cli, "executable", lambda *_: pytest.fail("real launcher"))
    monkeypatch.setattr(cli, "readonly", lambda _: nullcontext())


def _step(delta):
    return dict(
        event="step_update",
        step_update=dict(step_type="agent_response", text_delta=delta),
    )


@pytest.mark.parametrize(
    "status,response,expected",
    [
        ("Success", "", "answer"),
        ("oK", None, "answer"),
        ("sUcCeSs", "   ", "answer"),
        ("SUCCESS", "ans", "answer"),
        ("success", "answer!", "answer!"),
        ("Ok", "answer", "answer"),
    ],
)
def test_agy_snapshot_never_erases_or_repeats_text(status, response, expected):
    chunks = []
    stream = wire.AnswerStream("agy", chunks.append)
    frames = [
        _step("ans"),
        _step("wer"),
        dict(event="result", result=dict(status=status, response=response)),
    ]
    data = "\n".join(map(json.dumps, frames))
    for offset in range(0, len(data), 7):
        stream.feed(data[offset : offset + 7])
    assert stream.finish() == "".join(chunks) == expected
    whole = wire.AnswerStream("agy", lambda _: None)
    whole.feed(data)
    assert whole.finish() == expected


@pytest.mark.parametrize(
    "name,event",
    [
        ("agy", _step("学会了")),
        (
            "codex",
            dict(type="item.updated", item=dict(type="agent_message", text="学会了")),
        ),
        (
            "claude",
            dict(
                type="content_block_delta", delta=dict(type="text_delta", text="学会了")
            ),
        ),
        ("cli", dict(type="assistant_delta", text="学会了")),
    ],
)
def test_clean_process_without_final_envelope(monkeypatch, name, event):
    # The last frame has no newline. Neither launcher banners nor stderr are answers.
    raw = "private banner\n" + json.dumps(event, ensure_ascii=False)
    script = (
        "import sys\n"
        "assert 'question' in sys.stdin.read()\n"
        "sys.stderr.write('private path')\n"
        f"sys.stdout.buffer.write({raw.encode()!r})"
    )
    monkeypatch.setattr(
        cli, "executable", lambda _: [sys.executable, "-I", "-c", script]
    )
    backend = cli.CliSubprocessProvider(
        name, {"command": "fake"}, "", 6, stream_events=True
    )
    chunks = []
    assert backend.complete("question", Event(), on_delta=chunks.append) == "学会了"
    assert chunks == ["学会了"]


def test_failed_process_cannot_commit_deltas_as_success(monkeypatch):
    script = (
        "import sys\n"
        f"print({json.dumps(_step('partial'))!r}, flush=True)\n"
        "sys.exit('insufficient_quota PRIVATE')"
    )
    monkeypatch.setattr(
        cli, "executable", lambda _: [sys.executable, "-I", "-c", script]
    )
    backend = cli.CliSubprocessProvider("agy", {}, "", 6)
    chunks = []
    with pytest.raises(wire.Failed) as caught:
        backend.complete("question", Event(), on_delta=chunks.append)
    assert caught.value.code == "quota" and "PRIVATE" not in str(caught.value)
    assert chunks == ["partial"]


def test_interrupted_agy_answer_survives_without_live_listener(tmp_path, monkeypatch):
    def run(*_, on_delta, **kwargs):
        on_delta(json.dumps(_step("visible part")) + "\n")
        raise wire.Failed("CLI timeout")

    monkeypatch.setenv("NAIWA_COACH_CORE", "agy")
    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", run)
    result = providers.run(tmp_path, "explain", {"question": "math"})
    assert result["partial"] and result["error_code"] == "timeout"
    assert result["raw_output"] == "visible part"
    assert not result["cache_hit"] and not (tmp_path / "cache").exists()


@pytest.mark.parametrize(
    "frame",
    [
        dict(type="turn.failed"),
        dict(type="result", subtype="error_during_execution", result="PRIVATE"),
        dict(type="result", result=dict(status="FaIlEd", response="PRIVATE")),
        dict(
            type="item.completed",
            item=dict(type="agent_message", status="failed", text="PRIVATE"),
        ),
    ],
)
def test_explicit_failures_override_a_successful_exit(frame):
    chunks = []
    decoder = wire.AnswerStream("cli", chunks.append)
    decoder.feed('{"type":"assistant_delta","text":"partial"}\n')
    decoder.feed(json.dumps(frame))
    with pytest.raises(wire.Failed) as caught:
        decoder.finish()
    assert chunks == ["partial"]
    assert caught.value.code == "cli_protocol" and "PRIVATE" not in str(caught.value)


def test_plain_cli_preserves_delivered_text_on_empty_runner_return(monkeypatch):
    def send(*_, on_delta, **kwargs):
        on_delta("one ")
        on_delta("two")
        return ""

    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", send)
    backend = cli.CliSubprocessProvider("cli", {"command": "example"}, "", 5)
    chunks = []
    assert backend.complete("question", Event(), on_delta=chunks.append) == "one two"
    assert chunks == ["one ", "two"]


def test_background_vision_chat_and_probe_have_independent_capacity(monkeypatch):
    # Four calls to the same executable must all have started before any finish.
    started = {key: Event() for key in (b"index", b"ocr", b"chat", b"probe")}
    release = Event()
    deadlines = {}

    def invoke(args, stdin, cwd, env, timeout, *_, **kwargs):
        deadlines[stdin] = timeout
        started[stdin].set()
        assert release.wait(6)
        return "OK"

    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", invoke)
    config = dict(command="example", timeout=450, image_args=["--picture", "{image}"])
    with ThreadPoolExecutor(4) as pool:
        futures = []
        try:
            for key, ready in started.items():
                backend = cli.CliSubprocessProvider("cli", config, "", 5)
                backend.connection_probe = key == b"probe"
                if key == b"index":
                    backend.lane = "background"
                image = ("image/png", b"test") if key == b"ocr" else None
                futures.append(
                    pool.submit(backend.complete, key.decode(), Event(), image=image)
                )
                assert ready.wait(2), f"{key!r} blocked behind earlier work"
        finally:
            release.set()
        assert [future.result() for future in futures] == ["OK"] * 4
    assert 0 < deadlines[b"probe"] <= cli.PROBE_TIMEOUT
    assert all(deadlines[key] > 440 for key in (b"index", b"ocr", b"chat"))


@pytest.mark.parametrize("background", ["index", "page_recognize", "generate_check"])
def test_routed_lesson_and_ping_do_not_wait_for_background_work(
    tmp_path, monkeypatch, background
):
    started = Event()
    release = Event()
    (tmp_path / "config.toml").write_text(
        '[providers]\ncore="cli"\nvision=true\ncache_enabled=false\n'
        '[cli]\ncommand="stub"\nimage_args=["--picture","{image}"]\n',
        encoding="utf-8",
    )

    def invoke(args, stdin, *_args, **_kwargs):
        if b"background-job" in stdin:
            started.set()
            assert release.wait(6)
            return "done"
        return "OK" if stdin == b"Reply with OK only." else "lesson"

    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", invoke)
    with ThreadPoolExecutor(3) as pool:
        task = "tutor_live" if background == "generate_check" else background
        image = ("image/png", b"test") if background == "page_recognize" else None
        pending = pool.submit(
            providers.run,
            tmp_path,
            task,
            dict(request=background, topic="background-job"),
            image=image,
        )
        try:
            assert started.wait(2)
            chunks = []
            live = pool.submit(
                providers.run,
                tmp_path,
                "tutor_live",
                {"request": "lecture"},
                on_delta=chunks.append,
            )
            ping = pool.submit(providers.test_connection, tmp_path, "test", Event())
            assert live.result(timeout=2)["provider"] == "cli" and chunks == ["lesson"]
            assert ping.result(timeout=2)["provider"] == "cli"
            assert not pending.done()
        finally:
            release.set()
        assert pending.result(timeout=2)["provider"] == "cli"


def test_same_lane_waiter_can_cancel_without_stalling_other_launchers(monkeypatch):
    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", lambda *_args, **_options: "answer")
    busy = cli.CliSubprocessProvider("cli", dict(command="busy"), "", 5)
    free = cli.CliSubprocessProvider("cli", dict(command="free"), "", 5)
    cancel = Event()
    with ThreadPoolExecutor(2) as pool, cli._lane_lock("cli", "busy", "interactive"):
        pending = pool.submit(busy.complete, "request", cancel)
        assert (
            pool.submit(free.complete, "other", Event()).result(timeout=2) == "answer"
        )
        cancel.set()
        with pytest.raises(wire.Failed) as caught:
            pending.result(timeout=2)
        assert caught.value.code == "cancelled"
    assert busy.complete("again", Event()) == "answer"


@pytest.mark.parametrize("name", ["codex", "cli"])
def test_native_images_are_individual_files_in_source_order(monkeypatch, name):
    paths = []
    option = "--image" if name == "codex" else "--picture"

    def read(args, stdin, *_args, **kwargs):
        paths.extend(
            Path(args[i + 1]) for i, value in enumerate(args) if value == option
        )
        assert [path.read_bytes() for path in paths] == [b"one", b"two"]
        assert stdin == b"question"
        return "answer"

    monkeypatch.setattr(cli, "executable", lambda command: [command])
    monkeypatch.setattr(cli, "invoke", read)
    config = dict(command="custom", image_args=["--picture", "{image}"])
    backend = cli.CliSubprocessProvider(name, config, "", 5)
    images = [("image/png", b"one"), ("image/jpeg", b"two")]
    assert backend.complete("question", Event(), image=images) == "answer"
    assert all(not path.exists() for path in paths)


@pytest.mark.parametrize(
    "diagnostic,code",
    [
        ("invalid_api_key", "auth"),
        ("rate_limit_exceeded", "rate_limit"),
        ("insufficient_quota", "quota"),
        ("request timed out", "timeout"),
        ("invalid model response: malformed JSON", "schema_parse"),
        ("model_not_found", "model_not_found"),
        ("this model does not support images", "vision_unsupported"),
        ("connection reset", "transport"),
    ],
)
def test_structured_diagnostics_are_private(diagnostic, code):
    problem = wire.failure(diagnostic + " PRIVATE")
    assert problem.code == code and "PRIVATE" not in str(problem)
    assert wire.error_code(str(problem)) == code


@pytest.mark.parametrize("name", [*cli.PRESETS, "cli"])
def test_failed_ping_cannot_relay_private_stdout(tmp_path, monkeypatch, name):
    (tmp_path / "config.toml").write_text(
        f'[providers]\ncore="{name}"\n[cli]\ncommand="custom"\n', encoding="utf-8"
    )
    diagnostic = "Error: invalid_api_key PRIVATE C:/Users/person"

    def invoke(args, *_, on_delta, **kwargs):
        if name in cli.TEXT_CLI or name == "cli":
            raw = diagnostic
        else:
            raw = json.dumps(dict(type="error", error=dict(message=diagnostic))) + "\n"
        if on_delta:
            on_delta(raw)
        return raw

    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "invoke", invoke)
    leaked = []
    result = providers.test_connection(
        tmp_path, "test", Event(), on_delta=leaked.append
    )
    assert result["provider"] == "offline"
    assert result["error_code"] in {"auth", "not_signed_in"}
    assert not leaked and "PRIVATE" not in str(result) and "person" not in str(result)


@pytest.mark.parametrize(
    "value", ["sk-secret1234", "C:/Users/private", "team/gsk_private"]
)
def test_sensitive_model_receipts_and_aliases_are_not_returned(value):
    stream = wire.AnswerStream("agy", lambda _: None)
    stream.feed(json.dumps(dict(event="init", init=dict(model=value))) + "\n")
    assert not stream.model
    assert not list(cli._agy_list(value))
    assert not cli._account_models("doubao", json.dumps([value]), {})
