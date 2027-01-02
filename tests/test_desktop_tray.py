"""Desktop activation contract and the native tray on an isolated Windows desktop."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from types import SimpleNamespace

import pytest

from cram_coach import desktop

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    "origin", ["http://127.0.0.1:8766", "https://127.0.0.1:49991", None]
)
def test_relaunch_only_requests_activation(monkeypatch, tmp_path, capsys, origin):
    profile = desktop._profile(tmp_path)
    requests = []

    def duplicate(key):
        assert key == profile
        raise desktop.AlreadyRunning

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(desktop, "_host", lambda: Path(__file__))
    monkeypatch.setattr(desktop, "_window_job", duplicate)
    monkeypatch.setattr(
        desktop, "_restore_window", lambda key: requests.append(key) or origin
    )
    monkeypatch.setattr(desktop, "_serving", pytest.fail)
    monkeypatch.setattr(desktop, "_show", pytest.fail)
    if origin:
        assert desktop.run(tmp_path, machine=True, demo=True) == 0
        assert json.loads(capsys.readouterr().out) == dict(
            url=origin, desktop=True, restored=True
        )
    else:
        with pytest.raises(desktop.AlreadyRunning):
            desktop.run(tmp_path)
    assert requests == [profile]
    assert not (tmp_path / "study.sqlite").exists()


def test_owner_quit_race_reacquires_before_opening(monkeypatch, tmp_path):
    events = []

    @contextmanager
    def guard(profile):
        if not events:
            events.append("busy")
            raise desktop.AlreadyRunning
        events.append("own")
        yield None
        events.append("release")

    @contextmanager
    def serve(*args, **kwargs):
        events.append("serve")
        yield SimpleNamespace(scheme="http", server_port=20000, desktop_token="fixture")
        events.append("shutdown")

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(desktop, "_host", lambda: Path(__file__))
    monkeypatch.setattr(desktop, "_window_job", guard)
    monkeypatch.setattr(
        desktop, "_restore_window", lambda key: events.append("retired")
    )
    monkeypatch.setattr(desktop, "_serving", serve)
    monkeypatch.setattr(desktop, "_show", lambda *args: events.append("show") or 0)
    assert desktop.run(tmp_path) == 0
    assert events == ["busy", "retired", "own", "serve", "show", "shutdown", "release"]


@pytest.mark.skipif(
    os.name != "nt", reason="Windows Forms and native notification area"
)
def test_native_hide_restore_and_quit(tmp_path):
    sdk = ROOT / "build/webview2/host"
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319/csc.exe"
    if not compiler.exists() or not (sdk / "Microsoft.Web.WebView2.Core.dll").exists():
        pytest.skip("Requires the local Windows desktop build dependencies")
    refs = []
    for name in ("Core", "WinForms"):
        dll = f"Microsoft.Web.WebView2.{name}.dll"
        shutil.copy2(sdk / dll, tmp_path / dll)
        refs.append("/reference:" + dll)
    shutil.copy2(sdk / "WebView2Loader.dll", tmp_path)
    host = ROOT / "packaging"
    exe = tmp_path / "TrayProbe.exe"
    shutil.copy2(host / "window.config", tmp_path / "TrayProbe.exe.config")

    def run(args):
        return subprocess.run(
            args,
            cwd=tmp_path,
            capture_output=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
            timeout=25,
        )

    build = run(
        [
            compiler,
            "/nologo",
            "/main:TrayProbe",
            "/codepage:65001",
            "/out:" + exe.name,
            f"/win32icon:{ROOT / 'docs/assets/app-icon.ico'}",
            f"/win32manifest:{host / 'window.manifest'}",
            "/reference:System.Windows.Forms.dll",
            "/reference:System.Drawing.dll",
            *refs,
            host / "Window.cs",
            host / "NativeFrame.cs",
            host / "SystemTray.cs",
            host / "CourseFolderDialog.cs",
            ROOT / "tests/TrayProbe.cs",
        ]
    )
    assert build.returncode == 0, (build.stdout, build.stderr)
    probe = run([exe])
    if probe.returncode == 77:
        pytest.skip(f"No private Windows desktop available: {probe.stderr!r}")
    assert probe.returncode == 0, (probe.stdout, probe.stderr)
