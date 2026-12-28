"""Replay Windows Doubao stdout without contacting the local account."""

from contextlib import nullcontext
import json
import sys
from threading import Event

import pytest

from cram_coach.providers import cli


LOGS = (
    "init modules take times : 0 milliseconds\r\n"
    "[62356:163380:1227/005411.975:ERROR:url_idna_icu.cc(90)] "
    "IDNToASCII failed to open UTS46 data\r\n"
    "(null)\r\n(null)\r\n"
)
SESSION = '{"type":"session","session_id":"38462221746756610"}\r\n'


@pytest.fixture
def doubao(monkeypatch):
    monkeypatch.setattr(cli, "readonly", lambda folder: nullcontext())
    monkeypatch.setattr(cli, "executable", lambda name: [name])
    monkeypatch.setattr(cli, "_probed_levels", {})
    monkeypatch.setattr(cli, "_read_metadata", lambda *args: {})
    return cli.CliSubprocessProvider("doubao", {}, "", 5)


@pytest.mark.parametrize(
    "answer",
    [
        "OK",
        '{"chapters":[{"name":"数学","pages":[1,2]}]}\r\n',
        "正文包含 (null)\n(null)\n" + SESSION + "以上是日志示例。",
        '{"type":"session","session_id":"reply","answer":"正文"}',
        "[\r\n" + SESSION + "]",
    ],
)
def test_doubao_text_json_and_live_deltas(monkeypatch, doubao, answer):
    raw = LOGS + SESSION + answer
    received = []

    def replay(*args, on_delta, **kwargs):
        if on_delta:
            for line in raw.splitlines(keepends=True):
                on_delta(line)
            assert received == answer.splitlines(keepends=True)
        return raw

    monkeypatch.setattr(cli, "invoke", replay)
    assert doubao.complete("test", Event()) == answer
    assert doubao.complete("test", Event(), on_delta=received.append) == answer
    assert "".join(received) == answer


def test_doubao_no_session_preserves_real_json(monkeypatch, doubao):
    data = {"type": "session", "session_id": "abc", "content": "answer"}
    raw = "\ufeff\x1b[31m" + LOGS + "\x1b[0m" + json.dumps(data)
    monkeypatch.setattr(cli, "invoke", lambda *args, **kwargs: raw)
    assert json.loads(doubao.complete("test", Event())) == data


def test_doubao_duplicate_fields_cannot_hide_malformed_reply(monkeypatch, doubao):
    raw = '{"type":"answer","type":"session","session_id":"abc"}\n{"ok":true}'
    monkeypatch.setattr(cli, "invoke", lambda *args, **kwargs: LOGS + raw)
    assert doubao.complete("test", Event()) == raw


def test_doubao_noise_only(monkeypatch, doubao):
    monkeypatch.setattr(cli, "invoke", lambda *args, **kwargs: LOGS + SESSION)
    with pytest.raises(cli.Failed, match="Invalid CLI response"):
        doubao.complete("test", Event())


def test_doubao_windows_options_and_pipes(monkeypatch, doubao):
    # A real subprocess checks binary stdin and separate stderr, including on Windows.
    program = (
        "import sys\n"
        "assert sys.argv[1:] == "
        f"{['--effort', 'high', '--model', 'doubao-test', *cli.PRESETS['doubao']]!r}\n"
        "sys.stderr.write('private diagnostic')\n"
        f"sys.stdout.buffer.write({(LOGS + SESSION).encode()!r} + sys.stdin.buffer.read())"
    )
    monkeypatch.setattr(cli, "executable", lambda name: [sys.executable, "-c", program])
    help_text = (
        "--model <ID或名称>\n--effort <推理强度> none|minimal|low|medium|high|xhigh|max"
    )
    cli._cache_levels(("doubao", ""), cli._doubao_models(help_text), help_text)
    backend = cli.CliSubprocessProvider("doubao", {}, "doubao-test", 5, "high")
    prompt = "复习 🐸\n第二行"
    received = []
    assert backend.complete(prompt, Event(), on_delta=received.append) == prompt
    assert "".join(received) == prompt


@pytest.mark.parametrize(
    "error,reason",
    [
        ("请先登录", "CLI authentication required"),
        ("HTTP 429", "CLI rate limited"),
        ("请求超时", "CLI timeout"),
        ("ECONNRESET", "CLI network error"),
    ],
)
def test_doubao_stderr_is_classified_and_private(monkeypatch, doubao, error, reason):
    private = error + r" sk-private C:\notes\private"
    program = f"import sys; sys.stderr.buffer.write({private.encode()!r}); sys.exit(1)"
    monkeypatch.setattr(cli, "executable", lambda name: [sys.executable, "-c", program])
    with pytest.raises(cli.Failed) as exc:
        doubao.complete("test", Event())
    assert str(exc.value) == reason
