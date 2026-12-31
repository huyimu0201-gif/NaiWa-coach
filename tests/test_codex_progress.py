"""Offline Codex JSONL playback across real pipe and JSON boundaries."""

import json
import sys
from threading import Event

import pytest

from cram_coach import operations
from cram_coach.providers import cli, wire


def test_codex_reports_one_accepted_turn_and_answers_before_newline(tmp_path, monkeypatch):
    gate = tmp_path / "received"
    script = """
import json, pathlib, sys, time
assert '--json' in sys.argv and 'read-only' in sys.argv and '--ephemeral' in sys.argv
assert sys.stdin.read() == 'QUESTION'
for event in ('thread.started', 'turn.started', 'turn.started'):
    print(json.dumps(dict(type=event)))
item = dict(type='agent_message', phase='final_answer', id='a')
print(json.dumps(dict(type='item.updated', item=dict(item, text='DRAFT'))))
answer = json.dumps(dict(type='item.completed', item=dict(item, text='answer')))
print(answer, end='', flush=True)
while not pathlib.Path(sys.argv[1]).exists():
    time.sleep(.01)
print()
print(answer)
"""
    monkeypatch.setattr(
        cli, "executable", lambda _: [sys.executable, "-I", "-u", "-c", script, str(gate)]
    )
    events = []
    monkeypatch.setattr(operations, "lesson_stage", events.append)

    def emit(text):
        events.append(text)
        gate.touch()

    provider = cli.CliSubprocessProvider("codex", {}, "", 5, stream_events=True)
    assert provider.complete("QUESTION", Event(), on_delta=emit) == "answer"
    assert events == ["starting_cli", "cli_input_seen", "answer"]


def test_split_codex_frame_hides_private_text_and_preserves_failure(monkeypatch):
    events = []
    monkeypatch.setattr(operations, "lesson_stage", events.append)
    stream = wire.AnswerStream("codex", events.append)
    stream.feed('{"type":"item.completed","item":{"type":"reasoning","text":"private"}}\n')
    stream.feed(
        '{"type":"item.completed","item":{"type":"agent_message",'
        '"phase":"commentary","text":"private"}}\n'
    )
    stream.feed('{"type":"agent_message_delta","phase":"commentary","delta":"private"}')
    stream.feed('\n{"type":"agent_message_delta","delta":{"text":"private","phase":"draft"}}\n')
    stream.feed('{"type":"item.completed","item":{"type":"agent_message","text":"正文"}')
    assert not events
    stream.feed("}")
    assert events == ["正文"]
    stream.feed('\r\n{"type":"turn.started"}\n')
    assert events == ["正文"]
    with pytest.raises(wire.Failed):
        stream.feed('{"type":"turn.failed","error":"private"}\n')
    assert events == ["正文"]


def test_early_codex_delta_is_not_success_if_the_process_fails(monkeypatch):
    script = """
import sys
sys.stdin.read()
print('{"type":"response.output_text.delta","delta":"partial"}', end='', flush=True)
sys.exit('insufficient_quota PRIVATE')
"""
    monkeypatch.setattr(cli, "executable", lambda _: [sys.executable, "-I", "-c", script])
    provider = cli.CliSubprocessProvider("codex", {}, "", 5, stream_events=True)
    chunks = []
    with pytest.raises(wire.Failed) as caught:
        provider.complete("test", Event(), on_delta=chunks.append)
    assert chunks == ["partial"]
    assert caught.value.code == "quota" and "PRIVATE" not in str(caught.value)


def test_legacy_codex_fallback_does_not_claim_the_turn_was_accepted(monkeypatch):
    events = []

    def invoke(args, *_, on_delta, **kwargs):
        if "--json" in args:
            raise wire.StreamOptionRejected("CLI streaming unavailable")
        on_delta("answer")
        return "answer"

    monkeypatch.setattr(cli, "executable", lambda _: ["codex"])
    monkeypatch.setattr(cli, "invoke", invoke)
    monkeypatch.setattr(operations, "lesson_stage", events.append)
    provider = cli.CliSubprocessProvider("codex", {}, "", 5, stream_events=True)
    assert provider.complete("test", Event(), on_delta=events.append) == "answer"
    assert events == ["starting_cli", "waiting_response", "answer"]


def test_many_closing_braces_do_not_reparse_a_growing_codex_string(monkeypatch):
    sizes = []
    loads = json.loads

    def measure(data):
        sizes.append(len(data))
        return loads(data)

    monkeypatch.setattr(json, "loads", measure)
    chunks = []
    stream = wire.AnswerStream("codex", chunks.append)
    prefix = '{"type":"item.completed","item":{"type":"agent_message","text":"'
    stream.feed(prefix)
    part = "x" * 1023 + "}"
    for _ in range(100):
        stream.feed(part)
    assert not chunks
    stream.feed('"}}\n')
    assert chunks == [part * 100]
    assert sum(sizes) < 3 * len(chunks[0])
