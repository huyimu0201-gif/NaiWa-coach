"""Offline tests for window lifetime and the browser CLI compatibility layer."""

from contextlib import closing
import json
import os
from pathlib import Path
import runpy
import socket
import ssl
import sys
from threading import Event, Timer
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import pytest

from cram_coach import cli, desktop, web


ROOT = Path(__file__).resolve().parents[1]


def test_desktop_read_write_and_session_rotation(tmp_path):
    client = build_opener(ProxyHandler({}))
    old = ""
    for _ in range(2):
        with desktop._serving(tmp_path, port=0, lan=False, demo=False, tls=None) as srv:
            origin = f"http://127.0.0.1:{srv.server_port}"
            for path, body in [("/api/backups/health", None), ("/api", b'{"action":"courses"}'),
                               ("/api/materials?name=test.md", b"text"), ("/export/snapshot", None)]:
                for headers in ({}, {"X-NaiWa-Desktop": old},
                                {"X-NaiWa-Desktop": srv.desktop_token, "Origin": "https://invalid.test"}):
                    req = Request(origin + path, body, {"Content-Type": "application/json", **headers})
                    with pytest.raises(HTTPError) as error:
                        client.open(req, timeout=5)
                    assert error.value.code == 403
                    error.value.close()
            old = srv.desktop_token
            assert _post(srv, "courses") == {"courses": []}
            req = Request(origin + "/api/backups/health", headers={"X-NaiWa-Desktop": old})
            with client.open(req, timeout=5) as res:
                assert res.status == 200


def test_lan_never_binds_without_tls(tmp_path):
    with pytest.raises(ValueError, match="--cert and --key"):
        web.server(tmp_path, 0, lan=True)
    assert not (tmp_path / "study.sqlite").exists()


def test_rotating_log_is_bounded_and_does_not_render_messages(tmp_path, monkeypatch):
    import logging
    from cram_coach import runtime_log

    real = runtime_log.RotatingFileHandler
    monkeypatch.setattr(runtime_log, "RotatingFileHandler",
                        lambda path, **kw: real(path, **(kw | {"maxBytes": 160})))
    with runtime_log.capture(tmp_path):
        for _ in range(12):
            logging.getLogger("cram_coach.web").warning("sensitive study text")
            runtime_log.failure("api", ValueError("secret credential"))
    files = list(tmp_path.glob("app.log*"))
    assert len(files) == 4
    logs = "".join(path.read_text("utf8") for path in files)
    assert "api ValueError" in logs and "secret" not in logs and "sensitive" not in logs


@pytest.mark.skipif(os.name != "nt", reason="Windowed launcher")
@pytest.mark.parametrize(
    ("outcome", "code"),
    [(desktop.AlreadyRunning(), 2), (ValueError(), 2), (LookupError(), 4),
     (KeyboardInterrupt(), 130), (2, 2)],
)
def test_expected_desktop_exit_does_not_report_a_crash(tmp_path, monkeypatch, outcome, code):
    import ctypes
    import subprocess
    from unittest.mock import Mock

    launcher = runpy.run_path(str(ROOT / "packaging/launcher.py"))
    monkeypatch.setattr("cram_coach.db.DEFAULT", tmp_path)
    monkeypatch.setattr(desktop, "run", Mock(side_effect=[outcome]))
    alert = Mock(return_value=2)
    monkeypatch.setattr(ctypes.windll.user32, "MessageBoxW", alert)

    def child(args, **kwargs):
        monkeypatch.setattr(sys, "argv", args)
        return cli.main()

    monkeypatch.setattr(subprocess, "call", child)
    assert launcher["_supervise_desktop"]() == code
    alert.assert_not_called()
    assert not (tmp_path / "app.log").exists()


@pytest.mark.skipif(os.name != "nt", reason="Windowed launcher")
@pytest.mark.parametrize(("outcome", "code", "style"), [(OSError(), 2, 0x30), (9, 9, 0x35)])
def test_desktop_launch_error_and_crash_cancel(tmp_path, monkeypatch, outcome, code, style):
    import ctypes
    import subprocess
    from unittest.mock import Mock

    launcher = runpy.run_path(str(ROOT / "packaging/launcher.py"))
    monkeypatch.setattr("cram_coach.db.DEFAULT", tmp_path)
    monkeypatch.setattr(subprocess, "call", Mock(side_effect=[outcome]))
    alert = Mock(return_value=2)
    monkeypatch.setattr(ctypes.windll.user32, "MessageBoxW", alert)
    assert launcher["_supervise_desktop"]() == code
    alert.assert_called_once()
    assert alert.call_args.args[-1] == style
    assert (tmp_path / "app.log").exists() == (code == 9)


@pytest.mark.skipif(os.name != "nt", reason="Windowed launcher")
def test_backend_crash_can_retry_without_replaying_requests(tmp_path, monkeypatch):
    import ctypes
    import subprocess

    launcher = runpy.run_path(str(ROOT / "packaging/launcher.py"))
    monkeypatch.setattr("cram_coach.db.DEFAULT", tmp_path)
    replies = iter([9, 0])
    calls = []
    monkeypatch.setattr(subprocess, "call", lambda args, **kw: calls.append(args) or next(replies))
    monkeypatch.setattr(ctypes.windll.user32, "MessageBoxW", lambda *args: 4)
    assert launcher["_supervise_desktop"]() == 0
    assert calls == [[sys.executable, "desktop"]] * 2
    assert "backend_exit_9" in (tmp_path / "app.log").read_text("utf8")


@pytest.mark.skipif(os.name != "nt", reason="Windows DPAPI")
def test_settings_keys_are_user_protected_and_can_be_removed(tmp_path):
    from cram_coach import db, providers

    path = tmp_path / "config.toml"
    for field, provider in (("api_key", "openai"), ("anthropic_api_key", "anthropic")):
        secret = "dummy-key-" + provider
        providers.save(tmp_path, {}, api_key=secret, api_key_provider=provider)
        assert secret not in path.read_text("utf8")
        assert db.config(tmp_path)["web"][field] == secret
        providers.save(tmp_path, {"timeout": 23})
        assert db.config(tmp_path)["web"][field] == secret
        providers.save(tmp_path, {}, api_key="", api_key_provider=provider)
        assert field not in db.config(tmp_path)["web"]
        assert field + "_dpapi" not in path.read_text("utf8")


def _post(srv, action, **params):
    req = Request(
        f"http://127.0.0.1:{srv.server_port}/api",
        data=json.dumps({"action": action, **params}).encode(),
        headers={"Content-Type": "application/json", "X-NaiWa-Desktop": srv.desktop_token},
    )
    with build_opener(ProxyHandler({})).open(req, timeout=5) as response:
        return json.load(response)


@pytest.mark.parametrize("name", ["--web", "serve"])
def test_browser_mode_and_mobile_flags(monkeypatch, tmp_path, name):
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "NaiWa-Coach.exe",
            "--data-dir",
            str(tmp_path),
            name,
            "--port",
            "0",
            "--lan",
            "--no-open",
            "--json",
            "--demo",
        ],
    )
    assert cli.arguments() == dict(
        action="serve",
        data_dir=tmp_path,
        port=0,
        lan=True,
        no_open=True,
        json=True,
        demo=True,
    )


def test_no_arguments_launches_native_only(monkeypatch, tmp_path):
    launcher = runpy.run_path(str(ROOT / "packaging/launcher.py"))
    visited = []
    monkeypatch.setattr("cram_coach.db.DEFAULT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["NaiWa-Coach.exe"])
    monkeypatch.setattr(desktop, "run", lambda data: visited.append(data) or 0)
    monkeypatch.setattr(cli, "open_browser", pytest.fail)
    assert launcher["launch"]() == 0
    assert visited == [tmp_path]


def test_explicit_desktop_supports_mobile_pairing(monkeypatch, tmp_path):
    visited = []
    monkeypatch.setattr(
        sys, "argv", ["naiwa-coach", "desktop", "--lan", "--data-dir", str(tmp_path)]
    )
    monkeypatch.setattr(
        desktop, "run", lambda data, **kw: visited.append((data, kw)) or 0
    )
    assert cli.main() == 0
    assert visited == [
        (tmp_path, dict(port=None, demo=False, lan=True, tls=None, machine=False))
    ]
    assert desktop._profile(tmp_path) != desktop._profile(tmp_path / "another")


@pytest.mark.parametrize("crash", [False, True])
def test_window_exit_releases_listener_pool_and_jobs(tmp_path, monkeypatch, crash):
    waiting = Event()

    def work(*args, cancel, **kwargs):
        waiting.set()
        assert cancel.wait(5)
        return {"cancelled": True}

    monkeypatch.setattr(web, "model", work)

    def exercise():
        with desktop._serving(tmp_path, port=0, lan=False, demo=True, tls=None) as srv:
            alive["server"] = srv
            assert _post(srv, "courses")["courses"]
            token = srv.jobs.start(dict(task="ask"))["job"]
            alive["job"] = srv.jobs.table[token]
            assert waiting.wait(5)
            if crash:
                raise RuntimeError("WebView startup failed")

    alive = {}
    if crash:
        with pytest.raises(RuntimeError, match="WebView"):
            exercise()
    else:
        exercise()
    srv, job = alive["server"], alive["job"]
    assert job.stop.is_set() and job.result == {"cancelled": True}
    assert not srv.pool._idle and srv.pool.capacity == 0 and srv.fileno() == -1
    # On Windows an open SQLite handle prevents renaming the database.
    db = tmp_path / "study.sqlite"
    db.rename(tmp_path / "unlocked.sqlite")


def test_busy_default_gets_an_independent_listener(monkeypatch, tmp_path):
    with closing(socket.socket()) as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        occupied = busy.getsockname()[1]

        monkeypatch.setattr(desktop, "DEFAULT_PORT", occupied)
        with desktop._serving(
            tmp_path, port=None, lan=False, demo=False, tls=None
        ) as srv:
            assert srv.server_port != occupied
            assert _post(srv, "courses") == {"courses": []}
        with pytest.raises(OSError):
            with desktop._serving(
                tmp_path, port=occupied, lan=False, demo=False, tls=None
            ):
                pytest.fail("An explicit port must not be silently changed")


def test_paused_indexer_wakes_on_close(tmp_path, monkeypatch):
    start = Event()

    def index(*args, progress, **kwargs):
        assert start.wait(3)
        progress("ingest", 1, 2, "lecture.pdf")
        pytest.fail("Cancelled before unpausing")

    monkeypatch.setattr(web, "run_index", index)
    with desktop._serving(tmp_path, port=0, lan=False, demo=False, tls=None) as srv:
        token = srv.jobs.start(dict(task=next(iter(web.INDEX_TASKS))))["job"]
        job = srv.jobs.table[token]
        srv.jobs.poll(token, False, action="pause")
        start.set()
        with srv.jobs.lock:
            assert srv.jobs.lock.wait_for(lambda: bool(job.progress), timeout=2)
    assert job.stop.is_set() and job.result is not None


def test_idle_tls_peer_does_not_block_window_shutdown(tmp_path, monkeypatch):
    accepted = Event()
    dispatch = desktop._DesktopServer.process_request

    def receive(srv, request, address):
        accepted.set()
        return dispatch(srv, request, address)

    monkeypatch.setattr(desktop._DesktopServer, "process_request", receive)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with closing(socket.socket()) as phone:
        # Prevent a test hang if the accept loop regresses to blocking TLS.
        fallback = Timer(5, phone.close)
        fallback.start()
        try:
            with desktop._serving(
                tmp_path, port=0, lan=False, demo=False, tls=tls
            ) as srv:
                phone.connect(srv.server_address)
                assert accepted.wait(2)
            assert fallback.is_alive()
        finally:
            fallback.cancel()


@pytest.mark.skipif(os.name != "nt", reason="Windows job objects")
def test_one_window_per_library(tmp_path):
    with desktop._window_job(tmp_path):
        with pytest.raises(desktop.AlreadyRunning):
            with desktop._window_job(tmp_path):
                pytest.fail("The same profile cannot have another owner")
        with desktop._window_job(tmp_path / "other"):
            pass
    with desktop._window_job(tmp_path):
        pass
