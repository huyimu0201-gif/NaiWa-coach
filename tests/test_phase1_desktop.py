"""Native lifecycle tests on temporary profiles, never the user's desktop."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import runpy
import time

import pytest

from cram_coach import desktop

ROOT = Path(__file__).resolve().parents[1]


def test_watchdog_distinguishes_disposed_timer_from_ui_stall(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from cram_coach import host_watchdog

    events = [
        json.dumps(dict(phase=phase, operation_id="", ui_tid=2, duration_ms=0, code=0, elapsed_ms=i))
        for i, phase in enumerate(("host_started", "pump", "host_exit"))
    ]
    proc = SimpleNamespace(pid=1, stdout=events, poll=lambda: None)
    monkeypatch.setattr(host_watchdog, "_sample", lambda proc, tid: dict(stack=["cleanup"]))
    with host_watchdog.monitor(proc, tmp_path):
        log = tmp_path / "host-events.jsonl"
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if log.exists() and "shutdown_wait" in log.read_text("utf8"):
                break
            time.sleep(0.05)
    rows = [json.loads(line) for line in log.read_text("utf8").splitlines()]
    assert [row["phase"] for row in rows[:3]] == ["host_started", "host_exit", "shutdown_wait"]
    assert rows[2]["duration_ms"] >= 1000 and rows[2]["stack"] == ["cleanup"]
    assert not any(row["phase"] == "ui_stall" for row in rows)


def test_wait_chain_captures_only_owned_receiver(monkeypatch):
    from types import SimpleNamespace
    from cram_coach import host_watchdog

    chain = [
        dict(kind=8, pid=1, tid=10), dict(kind=2, pid=None, tid=None),
        dict(kind=8, pid=3, tid=33), dict(kind=8, pid=1, tid=11),
    ]
    observed = []
    monkeypatch.setattr(host_watchdog, "_wait_chain", lambda tid: chain)

    def frames(proc, tid):
        observed.append((proc.pid, tid))
        return ["sender" if tid == 10 else "receiver"]

    monkeypatch.setattr(host_watchdog, "_frames", frames)
    sample = host_watchdog._sample(SimpleNamespace(pid=1), 10)
    assert observed == [(1, 10), (1, 11)]
    assert sample["receiver_tid"] == 11 and sample["receiver_stack"] == ["receiver"]


def test_manifest_binds_source_version_and_built_assets(tmp_path, monkeypatch):
    import cram_coach
    from cram_coach import service

    script = runpy.run_path(str(ROOT / "packaging/build_identity.py"))
    host = tmp_path / "build/webview2/host"
    static = tmp_path / "cram_coach/static"
    host.mkdir(parents=True)
    static.mkdir(parents=True)
    for relative in (
        "pyproject.toml",
        "web/package.json",
        "packaging/window.manifest",
        "cram_coach/__init__.py",
    ):
        destination = tmp_path / relative
        destination.parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / relative, destination)
    (host / "NaiWa.Window.exe").write_bytes(b"local test host")
    (static / "index.html").write_text("first")
    first = script["identity"](tmp_path, host)
    (static / "index.html").write_text("second")
    current = script["identity"](tmp_path, host)
    assert first["assets_sha256"] != current["assets_sha256"]
    assert first["host_sha256"] == current["host_sha256"]
    assert current["version"] == cram_coach.__version__ and current["channel"] == "test"
    (host / "build-manifest.json").write_text(json.dumps(current))
    monkeypatch.setattr(
        cram_coach, "__file__", str(tmp_path / "cram_coach/__init__.py")
    )
    assert service.handle(tmp_path, "settings")["build_identity"] == current

    def git(*args):
        subprocess.run(["git", *args], cwd=tmp_path, check=True)

    git("init", "-q")
    git("add", "cram_coach", "web", "packaging", "pyproject.toml")
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture")
    version = cram_coach.__version__
    git("tag", f"v{version}-preview")
    assert script["identity"](tmp_path, host)["channel"] == "test"
    git("tag", f"v{version}-prism")
    assert script["identity"](tmp_path, host)["channel"] == "release"
    (static / "index.html").write_text("modified")
    assert script["identity"](tmp_path, host)["channel"] == "test"
    (tmp_path / "web/package.json").write_text('{"version":"0.0.1"}')
    with pytest.raises(ValueError, match="Inconsistent version"):
        script["identity"](tmp_path, host)


def test_stalled_relaunch_returns_recovery_origin_without_second_owner(
    tmp_path, monkeypatch, capsys
):
    def busy(*args):
        raise desktop.AlreadyRunning

    def stalled(*args):
        raise desktop.PumpStalled("http://127.0.0.1:18456")

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(desktop, "_host", lambda: Path(__file__))
    monkeypatch.setattr(desktop, "_window_job", busy)
    monkeypatch.setattr(desktop, "_restore_window", stalled)
    monkeypatch.setattr(desktop, "_serving", pytest.fail)
    assert desktop.run(tmp_path, machine=True) == 0
    assert json.loads(capsys.readouterr().out) == dict(
        url="http://127.0.0.1:18456", desktop=True, restored=False, recovery=True
    )
    assert not (tmp_path / "study.sqlite").exists()


@pytest.mark.skipif(os.name != "nt", reason="WinForms / Windows thread contexts")
def test_watchdog_captures_send_wait_but_post_keeps_pumping(tmp_path):
    from cram_coach.host_watchdog import monitor

    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319/csc.exe"
    sdk = ROOT / "build/webview2/host"
    if not compiler.exists() or not (sdk / "Microsoft.Web.WebView2.Core.dll").exists():
        pytest.skip("Requires local WebView2 build dependencies")
    for file in sdk.glob("*.dll"):
        shutil.copy2(file, tmp_path)
    host = ROOT / "packaging"
    exe = tmp_path / "PumpProbe.exe"
    shutil.copy2(host / "window.config", tmp_path / "PumpProbe.exe.config")
    build = subprocess.run(
        [
            compiler,
            "/nologo",
            "/main:PumpProbe",
            "/target:winexe",
            "/codepage:65001",
            "/out:" + exe.name,
            f"/win32icon:{ROOT / 'docs/assets/app-icon.ico'}",
            f"/win32manifest:{host / 'window.manifest'}",
            "/reference:System.Windows.Forms.dll",
            "/reference:System.Drawing.dll",
            "/reference:Microsoft.Web.WebView2.Core.dll",
            "/reference:Microsoft.Web.WebView2.WinForms.dll",
            host / "Window.cs",
            host / "NativeFrame.cs",
            host / "SystemTray.cs",
            host / "CourseFolderDialog.cs",
            ROOT / "tests/PumpProbe.cs",
        ],
        cwd=tmp_path,
        capture_output=True,
        timeout=25,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    assert not build.returncode, build.stdout
    for mode in ("sync", "post"):
        profile = tmp_path / mode
        with subprocess.Popen(
            [exe, mode],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=tmp_path,
            creationflags=subprocess.CREATE_NO_WINDOW,
        ) as proc:
            try:
                with monitor(proc, profile):
                    deadline = time.monotonic() + 15
                    path = profile / "host-events.jsonl"
                    accepted = None
                    while proc.poll() is None and time.monotonic() < deadline:
                        rows = path.read_text() if path.exists() else ""
                        if '"phase": "accepted"' in rows and accepted is None:
                            accepted = time.monotonic()
                        if accepted and time.monotonic() - accepted >= 2.2 and (
                            mode == "post" or rows.count('"phase": "ui_stall"') >= 2
                        ):
                            break
                        time.sleep(0.05)
                    if proc.poll() is None:
                        proc.stdin.write(b"release\n")
                        proc.stdin.flush()
                    status = proc.wait(15)
            finally:
                if proc.poll() is None:
                    proc.kill()
        if status == 77:
            pytest.skip("Windows did not permit a private test desktop")
        assert status == 0
        events = [
            json.loads(line)
            for line in (profile / "host-events.jsonl").read_text().splitlines()
        ]
        stalled = [event for event in events if event["phase"] == "ui_stall"]
        assert len(stalled) == (2 if mode == "sync" else 0), events
        for event in stalled:
            assert event["operation_id"] == "phase1-pump"
            # WCT may not resolve the receiver across a private desktop.
            # The native stack proves the synchronous call independently.
            assert event["wait_chain"][0]["tid"] == event["ui_tid"], event
            assert any("SendMessage" in frame for frame in event["stack"]), event
        timing = {event["phase"]: event["elapsed_ms"] for event in events}
        assert (timing["dispatch_return"] - timing["accepted"] >= 2000) == (
            mode == "sync"
        )
