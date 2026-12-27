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
from urllib.request import ProxyHandler, Request, build_opener

import pytest

from cram_coach import cli, desktop, web


ROOT = Path(__file__).resolve().parents[1]


def _post(srv, action, **params):
    req = Request(
        f"http://127.0.0.1:{srv.server_port}/api",
        data=json.dumps({"action": action, **params}).encode(),
        headers={"Content-Type": "application/json"},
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
