"""Exercise the print transport without a real account, course, or network."""

from contextlib import nullcontext
import json
import os
import sys
from threading import Timer, get_ident
import time
from types import SimpleNamespace

import pytest

from cram_coach import providers, service
from cram_coach.providers import cli, wire


MODEL = "gemini-4-neon-medium"


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(cli, "readonly", lambda _: nullcontext())
    monkeypatch.setattr(cli, "executable", lambda *_: pytest.fail("real CLI"))
    (tmp_path / "config.toml").write_text(
        f'[providers]\ncore="agy"\ncore_model="{MODEL}"\ncore_effort="medium"\ntimeout=5\n'
    )


def _launcher(monkeypatch, script):
    info = cli._agy_models("--model --effort low|medium|high")
    cli._cache_levels(("agy", ""), info, " ".join(cli.PRESETS["agy"]) + " --effort --print-timeout")
    monkeypatch.setattr(cli, "executable", lambda *_: [sys.executable, "-I", "-u", "-c", script])


def test_cold_lesson_distinguishes_discovery_metadata_and_answer(tmp_path, monkeypatch):
    from cram_coach import operations, web

    script = """
import sys, json
if '--help' in sys.argv:
    print('--model --output-format stream-json --input-format stream-json --print-timeout --sandbox --print')
else:
    json.load(sys.stdin.buffer)
    for kind, value in [('agent_response',' '),('user_input','QUESTION'),('user_input','QUESTION'),
                        ('thinking','PRIVATE'),('agent_response','lesson')]:
        print(json.dumps(dict(event='step_update',step_update=dict(step_type=kind,text_delta=value))))
    print(json.dumps(dict(event='result',result=dict(status='SUCCESS',response='lesson'))))
"""
    monkeypatch.setattr(cli, "executable", lambda *_: [sys.executable, "-I", "-u", "-c", script])
    service.handle(tmp_path, "demo")
    jobs = web.Jobs(tmp_path)
    jobs.log_path = tmp_path / "events.jsonl"
    for n in range(2):
        op = f"lesson-test-{n}"
        key = jobs.start(dict(task="tutor_live", course="Orbit", operation_id=op,
                              id=1, defer_check=True))["job"]
        frames = list(jobs.events(jobs.table[key], named=True))
        assert frames[-1]["state"] == "completed"
        assert frames[-1]["result"]["provider"] == "agy", frames[-1]["result"].get("warning")
        assert "".join(x.get("delta", "") for x in frames).strip() == "lesson"
        labels = [x["progress"]["stage"] for x in frames if x.get("progress")]
        assert labels[0] == "preparing" and labels.index("waiting_response") < labels.index("receiving")
        assert labels.index("starting_cli") < labels.index("waiting_response")
        assert ("discovery" in labels) == (n == 0)
        operations._records.join()
        raw = jobs.log_path.read_text("utf8")
        assert "PRIVATE" not in raw and "QUESTION" not in raw
        rows = [json.loads(row) for row in raw.splitlines()]
        trace = [r for r in rows if r["operation_id"] == op]
        assert [r["probe"] for r in trace if r["stage"] == "cli_started"] == ([1, 0] if n == 0 else [0])
        stages = [r["stage"] for r in trace if not r.get("probe")]
        assert "stdin_sent" in stages
        assert stages.count("cli_input_seen") == 1
        assert stages.index("first_cli_frame") < stages.index("cli_input_seen") < stages.index("first_answer_frame")
        assert stages.index("first_raw_byte") < stages.index("first_answer_frame") < stages.index("first_delta")


def test_live_agy_one_ndjson_request_eof_and_no_newline_reply(tmp_path, monkeypatch):
    gate = tmp_path / "received"
    script = f"""
import json, os, pathlib, sys, time
args = sys.argv
assert args[args.index('--model') + 1] == '{MODEL}'
assert '--effort' not in args and args.count('stream-json') == 2
assert '--sandbox' in args and '--disable-slash-commands' in args
assert 'PRIVATE' not in str(args) and args[-2:] == ['--print', '']
data = sys.stdin.buffer.read()
assert data.count(b'\\n') == 1 and data.endswith(b'\\n')
packet = json.loads(data)
assert packet['event'] == 'user' and 'PRIVATE' in packet['message']['content']
def frame(d):
    return json.dumps(d, ensure_ascii=False).encode('utf8')
first = frame(dict(event='step_update', step_update=dict(step_type='agent_response', text_delta='先讲')))
os.write(1, first[:-4])
time.sleep(.05)
os.write(1, first[-4:])
while not pathlib.Path({str(gate)!r}).exists(): time.sleep(.01)
os.write(1, b'\\r\\n' + frame(dict(event='result', result=dict(status='SUCCESS', response='先讲定义'))))
time.sleep(10)
"""
    _launcher(monkeypatch, script)
    chunks = []

    def receive(chunk):
        chunks.append(chunk)
        gate.touch()

    start = time.monotonic()
    result = providers.run(tmp_path, "tutor_live", {"question": "PRIVATE"}, on_delta=receive)
    assert result["provider"] == "agy" and not result.get("partial")
    assert chunks == ["先讲", "定义"] and result["text"].endswith("先讲定义")
    assert time.monotonic() - start < 4
    assert not cli._lane_lock("agy", "agy", "interactive").locked()


@pytest.mark.parametrize("task", providers.CONNECTION_TASKS)
def test_no_payload_does_not_mark_bad_protocol(tmp_path, monkeypatch, task):
    def fail(*args, **kwargs):
        raise TimeoutError("PRIVATE")

    monkeypatch.setattr(cli.CliSubprocessProvider, "complete", fail)
    monkeypatch.setattr(cli, "executable", lambda *_: ["agy"])
    result = service.model(tmp_path, task, draft={"core": "agy", "light": "agy"})
    assert result["error_code"] == "timeout" and "PRIVATE" not in repr(result)
    assert result["connection"]["connection_reachable"] is False
    assert result["connection"]["protocol_ok"] is None
    assert result["connection"]["last_error"] == "timeout"
    assert "5s" in result["diagnostic"]


def test_agy_probe_accepts_complete_frame_before_eof(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import json, sys, time
assert json.load(sys.stdin)['message']['content'] == 'Reply with OK only.'
assert sys.argv[sys.argv.index('--print-timeout')+1] == '5s'
sys.stdout.write(json.dumps(dict(event='message', message=dict(role='assistant', content='OK'))))
time.sleep(10)
""")
    start = time.monotonic()
    result = service.model(tmp_path, "test_teacher")
    assert result["text"] == "OK" and result["connection"]["protocol_ok"] is True
    assert time.monotonic() - start < 4


@pytest.mark.parametrize("task", providers.CONNECTION_TASKS)
def test_agy_probe_gets_full_sixty_second_budget(tmp_path, monkeypatch, task):
    _launcher(monkeypatch, "")
    monkeypatch.setenv("NAIWA_COACH_TIMEOUT", "180")
    monkeypatch.setenv("NAIWA_COACH_LIGHT", "agy")
    monkeypatch.setenv("NAIWA_COACH_LIGHT_MODEL", MODEL)

    def inspect(args, stdin, cwd, env, timeout, cancel, **kwargs):
        assert 59 < timeout <= 60
        assert args[args.index("--print-timeout") + 1] == "60s"
        assert args[args.index("--model") + 1] == MODEL
        assert json.loads(stdin) == {"event": "user", "message": {"content": "Reply with OK only."}}
        raise cli.Failed("CLI timeout")

    monkeypatch.setattr(cli, "invoke", inspect)
    result = service.model(tmp_path, task)
    assert "timeout=60s" in result["diagnostic"]
    assert result["connection"]["last_error"] == "timeout"
    assert result["connection"]["protocol_ok"] is None


@pytest.mark.parametrize("seconds", [None, 47])
def test_agy_late_first_text_uses_generation_deadline(tmp_path, monkeypatch, seconds):
    # Advance only the transport's clock on receipt of a progress frame.
    # The child cannot send text until the parent has crossed 30 s.
    gate = tmp_path / "reasoned"
    (tmp_path / "config.toml").write_text(f'[providers]\ncore="agy"\ncore_model="{MODEL}"\n')
    if seconds is not None:
        monkeypatch.setenv("NAIWA_COACH_TIMEOUT", str(seconds))
    _launcher(monkeypatch, f"""
import json, pathlib, sys, time
json.load(sys.stdin)
assert sys.argv[sys.argv.index('--print-timeout') + 1] == '{seconds or 180}s'
print(json.dumps(dict(event='step_update', step_update=dict(step_type='thinking', text_delta='PRIVATE'))))
deadline = time.monotonic() + 5
while not pathlib.Path({str(gate)!r}).exists():
    assert time.monotonic() < deadline
    time.sleep(.01)
print(json.dumps(dict(event='result', result=dict(status='SUCCESS', response='lesson'))))
""")
    caller = get_ident()
    arrived = False

    def trace(event, **fields):
        nonlocal arrived
        if event == "first_raw_byte":
            arrived = True

    def monotonic():
        if arrived:
            # Never release from the pipe reader. The caller must check its
            # generation deadline before the child's answer can be consumed.
            if get_ident() == caller and not gate.exists():
                gate.touch()
            return time.monotonic() + 31
        return time.monotonic()

    monkeypatch.setattr(cli.operations, "trace", trace)
    monkeypatch.setattr(cli, "time", SimpleNamespace(monotonic=monotonic))
    chunks = []
    result = providers.run(tmp_path, "tutor_live", {"question": "math"},
                           on_delta=chunks.append if seconds else None)
    assert arrived and result["provider"] == "agy" and not result.get("partial")
    assert result["text"].endswith("lesson") and "PRIVATE" not in repr(result)
    assert chunks == (["lesson"] if seconds else [])


def test_agy_silent_process_and_private_stderr(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import json, sys, time
json.load(sys.stdin)
sys.stderr.write('authentication failed PRIVATE sk-private-leaked C:/Users/private')
print(json.dumps(dict(event='init', init=dict(model='startup'))))
time.sleep(10)
""")
    monkeypatch.setattr(cli, "PROBE_TIMEOUT", 1.5)
    start = time.monotonic()
    result = service.model(tmp_path, "test_teacher")
    assert time.monotonic() - start < 4
    assert result["error_code"] == "timeout" and result["provider"] == "offline"
    state = result["connection"]
    assert state["connection_reachable"] is False and state["protocol_ok"] is None
    assert state == providers.settings(tmp_path)["connection"]
    for value in ("1.5s", "exit=", "stdin_eof=sent", "stdout_eof=missing", "stderr=auth"):
        assert value in result["diagnostic"]
    for value in ("PRIVATE", "private", "Reply with OK", "startup"):
        assert value not in repr(result)


@pytest.mark.parametrize("stream", [True, False])
def test_agy_generation_deadline_ignores_metadata(tmp_path, monkeypatch, stream):
    _launcher(monkeypatch, """
import json, sys, time
json.load(sys.stdin)
for _ in range(100):
    print(json.dumps(dict(event='step_update', step_update=dict(step_type='thinking', text_delta='PRIVATE'))))
    time.sleep(.1)
""")
    monkeypatch.setenv("NAIWA_COACH_TIMEOUT", "2")
    start = time.monotonic()
    chunks = []
    result = providers.run(tmp_path, "tutor_live", {"question": "math"},
                           on_delta=chunks.append if stream else None)
    assert time.monotonic() - start < 4
    assert not chunks and result["provider"] == "offline" and result["error_code"] == "timeout"
    assert "timeout=2s" in result["diagnostic"] and "PRIVATE" not in repr(result)
    assert providers.settings(tmp_path)["connection"]["protocol_ok"] is None


def test_escaped_pipe_handle_cannot_extend_probe_timeout(tmp_path, monkeypatch):
    # Keep an extra copy of the write end outside the child job. Even killing
    # the entire job cannot release this descriptor or wake a blocking read.
    _launcher(monkeypatch, "import sys; sys.stdin.read()")
    monkeypatch.setattr(cli, "PROBE_TIMEOUT", 1.5)
    start_process = cli.subprocess.Popen
    read_fd, write_fd = os.pipe()
    with os.fdopen(write_fd, "wb") as extra:
        def held_stdout(*args, **kwargs):
            kwargs["stdout"] = extra
            proc = start_process(*args, **kwargs)
            proc.stdout = os.fdopen(read_fd, "rb")
            return proc

        monkeypatch.setattr(cli.subprocess, "Popen", held_stdout)
        watchdog = Timer(5, extra.close)
        watchdog.start()
        try:
            start = time.monotonic()
            result = service.model(tmp_path, "test_teacher")
            assert time.monotonic() - start < 4
            assert result["error_code"] == "timeout"
            assert "exit=0" in result["diagnostic"] and "stdout_eof=missing" in result["diagnostic"]
        finally:
            watchdog.cancel()


@pytest.mark.skipif(os.name != "nt", reason="Windows 3.11 compatibility adapter")
def test_legacy_windows_pipe_roundtrip(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import json, sys
packet = json.load(sys.stdin)
assert 'z' * 50000 in packet['message']['content']
print(json.dumps(dict(event='result', result=dict(status='SUCCESS', response='answer'))))
""")
    monkeypatch.setattr(cli, "sys", SimpleNamespace(version_info=(3, 11), platform=sys.platform))
    result = providers.run(tmp_path, "tutor_live", {"question": "z" * 50000})
    assert result["text"].endswith("answer")


def test_nonzero_exit_has_only_classified_diagnostics(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import sys
sys.stdin.read()
sys.stderr.write('unknown model PRIVATE sk-secret-abcdef')
sys.exit(7)
""")
    result = service.model(tmp_path, "test_teacher")
    assert result["error_code"] == "model_not_found"
    assert "exit=7" in result["diagnostic"] and "stderr=model_not_found" in result["diagnostic"]
    assert "PRIVATE" not in repr(result) and "secret" not in repr(result)


def test_live_timeout_returns_local_lesson_and_safe_diagnostic(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import sys, time
sys.stderr.write('PRIVATE ' + sys.stdin.read())
time.sleep(10)
""")
    monkeypatch.setenv("NAIWA_COACH_TIMEOUT", "2")
    service.handle(tmp_path, "demo")
    result = service.model(tmp_path, "tutor_live", "Orbit", id=1, defer_check=True)
    assert result["provider"] == "offline" and result["error_code"] == "timeout"
    assert "timeout=2s" in result["diagnostic"] and "PRIVATE" not in repr(result)
    assert "MATERIAL" not in result["diagnostic"]
    assert result["turns"][-1]["content"]


def test_agy_pause_after_first_text_does_not_shorten_generation(tmp_path, monkeypatch):
    _launcher(monkeypatch, """
import json, sys, time
json.load(sys.stdin)
print(json.dumps(dict(event='step_update', step_update=dict(step_type='agent_response', text_delta='part'))))
time.sleep(1.6)
print(json.dumps(dict(event='result', result=dict(status='SUCCESS', response='part two'))))
""")
    result = providers.run(tmp_path, "tutor_live", {"question": "math"})
    assert result["provider"] == "agy" and not result.get("partial")
    assert result["text"].endswith("part two")


def test_agy_explicit_text_frames_exclude_tools_and_banners():
    chunks = []
    stream = wire.AnswerStream("agy", chunks.append)
    stream.feed("PRIVATE\n")
    for item in (
        dict(event="text", role="user", text="PRIVATE"),
        dict(event="message", message=dict(role="tool", content="PRIVATE")),
        dict(event="text", text="PRIVATE"),
        dict(event="step_update", step_update=dict(step_type="tool", text_delta="PRIVATE")),
        dict(event="stepUpdate", stepUpdate=dict(stepType="agent_response", textDelta="先讲")),
        dict(type="text_delta", role="assistant", text="定义"),
        dict(event="result", result=dict(status="SUCCESS", response="先讲定义。")),
    ):
        stream.feed(json.dumps(item) + "\n")
    assert stream.finish() == "".join(chunks) == "先讲定义。"
    assert chunks == ["先讲", "定义", "。"]
