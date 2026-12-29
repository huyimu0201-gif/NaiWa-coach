r"""Windows-only, real double-click smoke test. Use after build_exe.ps1.

    .venv\Scripts\python.exe tests/check_desktop.py dist/NaiWa-Coach.exe --check-picker --check-cli

The test owns just its temporary library, Win32 window and descendant PIDs.
"""

import argparse
from contextlib import closing
import ctypes as ct
from ctypes import wintypes as wt
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
from threading import Event, Thread
import time
from urllib.request import ProxyHandler, Request, build_opener


class Process(ct.Structure):
    _fields_ = [
        ("size", wt.DWORD),
        ("usage", wt.DWORD),
        ("pid", wt.DWORD),
        ("heap", ct.c_size_t),
        ("module", wt.DWORD),
        ("threads", wt.DWORD),
        ("parent", wt.DWORD),
        ("priority", wt.LONG),
        ("flags", wt.DWORD),
        ("name", wt.WCHAR * 260),
    ]


def processes():
    kernel = ct.windll.kernel32
    kernel.CreateToolhelp32Snapshot.restype = wt.HANDLE
    snap = wt.HANDLE(kernel.CreateToolhelp32Snapshot(2, 0))
    table = {}
    try:
        row = Process(size=ct.sizeof(Process))
        more = kernel.Process32FirstW(snap, ct.byref(row))
        while more:
            table[row.pid] = (row.parent, row.name.lower())
            more = kernel.Process32NextW(snap, ct.byref(row))
    finally:
        kernel.CloseHandle(snap)
    assert table
    return table


def descendants(root, table):
    owned = {root}
    while True:
        old = len(owned)
        owned.update(pid for pid, (ppid, _) in table.items() if ppid in owned)
        if len(owned) == old:
            return owned


def listener(owned):
    # Only query the loopback listener of the EXE just started, never an
    # unrelated instance on the default port.
    table = ct.windll.iphlpapi.GetExtendedTcpTable
    size = wt.DWORD()
    args = (ct.byref(size), False, socket.AF_INET, 3, 0)
    table(None, *args)
    buf = ct.create_string_buffer(size.value)
    assert table(buf, *args) == 0
    for i in range(struct.unpack_from("<I", buf)[0]):
        _, addr, port, _, _, pid = struct.unpack_from("<6I", buf, 4 + i * 24)
        if pid in owned and addr == 0x0100007F:
            return socket.ntohs(port & 65535)


def windows(owned):
    user = ct.windll.user32
    found = []

    @ct.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def each(hwnd, _):
        pid = wt.DWORD()
        user.GetWindowThreadProcessId(hwnd, ct.byref(pid))
        if pid.value in owned and user.IsWindowVisible(hwnd):
            title = ct.create_unicode_buffer(256)
            kind = ct.create_unicode_buffer(256)
            user.GetWindowTextW(hwnd, title, len(title))
            user.GetClassNameW(hwnd, kind, len(kind))
            found.append((hwnd, pid.value, kind.value, title.value))
        return True

    user.EnumWindows(each, 0)
    return found


def check_window(hwnd):
    user = ct.windll.user32
    style = user.GetWindowLongW(hwnd, -16)
    assert style & 0x00CF0000 == 0x00CF0000, hex(style)  # WS_OVERLAPPEDWINDOW
    assert user.SendMessageW(hwnd, 0x007F, 1, 0)  # WM_GETICON, ICON_BIG
    user.GetWindowDpiAwarenessContext.restype = wt.HANDLE
    dpi = wt.HANDLE(user.GetWindowDpiAwarenessContext(hwnd))
    assert user.AreDpiAwarenessContextsEqual(dpi, wt.HANDLE(-4)), dpi


def quit_window(hwnd):
    # The accessible Alt+Space menu and the notification-area menu share the
    # same Quit handler. Clicking X intentionally leaves the app in the tray.
    user = ct.windll.user32
    user.GetSystemMenu.restype = wt.HMENU
    menu = wt.HMENU(user.GetSystemMenu(hwnd, False))
    assert menu and user.GetMenuState(menu, 0x7110, 0) != -1
    assert user.PostMessageW(hwnd, 0x112, 0x7110, 0)


def hide_window(hwnd):
    user = ct.windll.user32
    # Use exactly the X button's SC_CLOSE. A raw external WM_CLOSE maps to
    # TaskManagerClosing in WinForms, a separate request to terminate the app.
    assert user.PostMessageW(hwnd, 0x112, 0xF060, 0)
    deadline = time.monotonic() + 5
    while user.IsWindowVisible(hwnd) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert user.IsWindow(hwnd) and not user.IsWindowVisible(hwnd)


def check_picker(folder):
    """Exercise the native bridge with a disposable local page and Cancel."""
    cancelled = Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.send_response(200)
            self.send_header(
                "Content-Security-Policy", "default-src 'self'; script-src 'self'"
            )
            self.send_header(
                "Content-Type",
                "text/javascript" if self.path == "/test.js" else "text/html",
            )
            self.end_headers()
            if self.path == "/":
                self.wfile.write(b"<script src='/test.js'></script>")
            elif self.path == "/test.js":
                self.wfile.write(
                    b"window.naiwaDesktop.pickFolder().then(value => "
                    b"fetch(value === null ? '/cancelled' : '/unexpected'))"
                )
            elif self.path == "/cancelled":
                cancelled.set()

    host = Path(__file__).resolve().parents[1] / "build/webview2/host/NaiWa.Window.exe"
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as srv:
        worker = Thread(target=srv.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{srv.server_port}"
        proc = subprocess.Popen([host, url, folder / "picker"], cwd=host.parent)
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                dialogs = [
                    hwnd for hwnd, _, kind, _ in windows({proc.pid}) if kind == "#32770"
                ]
                if dialogs:
                    break
                time.sleep(0.1)
            (dialog,) = dialogs
            # Longer than the bridge's 12s lease. The shell's modal message
            # pump must renew it, while a missing bridge must never do so.
            assert not cancelled.wait(13)
            assert ct.windll.user32.IsWindowVisible(dialog)
            assert ct.windll.user32.PostMessageW(dialog, 0x10, 0, 0)
            assert cancelled.wait(5)
            print("Native pickFolder() opened and returned null on cancellation")
        finally:
            owned = descendants(proc.pid, processes())
            for hwnd, _, _, title in windows({proc.pid}):
                if title.startswith("NaiWa Coach"):
                    quit_window(hwnd)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            srv.shutdown()
            worker.join()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and owned.intersection(processes()):
                time.sleep(0.1)
            assert not owned.intersection(processes())


def build_model_stub(folder):
    """A console-subsystem model CLI and child to be cancelled mid-request."""
    src = folder / "Model.cs"
    binary = folder / "claude.exe"
    src.write_text(
        r"""
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

class Model {
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    static void Main(string[] args) {
        bool child = args.Length == 1 && args[0] == "child";
        var self = Process.GetCurrentProcess();
        string path = self.MainModule.FileName;
        if (!child) {
            if (Console.In.ReadToEnd().Length == 0) Environment.Exit(2);
            Process.Start(new ProcessStartInfo(path, "child") {
                UseShellExecute = false, CreateNoWindow = true
            });
        }
        File.WriteAllText(path + (child ? ".child" : ".model"),
                          self.Id + " " + GetConsoleWindow().ToInt64());
        System.Threading.Thread.Sleep(45000);
    }
}
""",
        encoding="utf-8",
    )
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319/csc.exe"
    subprocess.run(
        [compiler, "/nologo", "/target:exe", f"/out:{binary}", src],
        check=True,
        capture_output=True,
        creationflags=subprocess.CREATE_NO_WINDOW,
        timeout=25,
    )
    return binary


def start_model(exe, port, pid, owned):
    req = Request(
        f"http://127.0.0.1:{port}/api",
        data=b'{"action":"start","task":"test"}',
        headers={"Content-Type": "application/json"},
    )
    with build_opener(ProxyHandler({})).open(req, timeout=5) as response:
        assert json.load(response)["job"]
    deadline = time.monotonic() + 10
    markers = [exe.with_suffix(".exe." + role) for role in ("model", "child")]
    while time.monotonic() < deadline:
        owned.update(descendants(pid, processes()))
        assert not any(kind == "ConsoleWindowClass" for _, _, kind, _ in windows(owned))
        if all(path.is_file() and path.stat().st_size for path in markers):
            break
        time.sleep(0.04)
    model_tree = set()
    for marker in markers:
        model, console = map(int, marker.read_text().split())
        assert model in owned and model in processes()
        assert console == 0, console
        model_tree.add(model)
    print("Model CLI and child running without a console at window close")
    return model_tree


def smoke(exe, folder, *, check_cli=False):
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.upper().startswith(("NAIWA_COACH_", "CRAM_COACH_", "PYTHONPATH"))
    }
    for name in ("USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"):
        env[name] = str(folder)
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    if check_cli:
        model = build_model_stub(folder)
        env.update(NAIWA_COACH_CORE="claude", NAIWA_COACH_CLAUDE_PATH=str(model))
    with exe.open("rb") as stream:
        stream.seek(0x3C)
        pe = int.from_bytes(stream.read(4), "little")
        stream.seek(pe + 24 + 68)
        assert int.from_bytes(stream.read(2), "little") == 2  # WINDOWS_GUI
    cli = subprocess.run(
        [exe, "courses", "--json"],
        cwd=folder,
        env=env,
        capture_output=True,
        check=True,
        timeout=25,
    )
    assert json.loads(cli.stdout) == {"courses": []}
    proc = subprocess.Popen([exe], cwd=folder, env=env)  # No CREATE_NO_WINDOW.
    owned = {proc.pid}
    try:
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            assert proc.poll() is None, proc.returncode
            table = processes()
            owned.update(descendants(proc.pid, table))
            visible = windows(owned)
            names = [table[pid][1] for pid in owned if pid in table]
            assert not any(kind == "ConsoleWindowClass" for _, _, kind, _ in visible)
            ready = [
                hwnd
                for hwnd, pid, _, title in visible
                if title == "NaiWa Coach" and table[pid][1] == "naiwa.window.exe"
            ]
            if ready and "msedgewebview2.exe" in names:
                break
            time.sleep(0.1)
        else:
            raise AssertionError((visible, names))
        (hwnd,) = ready
        check_window(hwnd)
        port = listener(owned)
        assert port
        req = Request(
            f"http://127.0.0.1:{port}/api",
            data=b'{"action":"courses"}',
            headers={"Content-Type": "application/json"},
        )
        with build_opener(ProxyHandler({})).open(req, timeout=5) as response:
            assert json.load(response) == {"courses": []}
        background = start_model(model, port, proc.pid, owned) if check_cli else set()
        hide_window(hwnd)
        assert proc.poll() is None and listener(owned) == port
        with build_opener(ProxyHandler({})).open(req, timeout=5) as response:
            assert json.load(response) == {"courses": []}
        assert background.issubset(processes()), "Hiding interrupted the active model"
        subprocess.run([exe], cwd=folder, env=env, timeout=25, check=True)
        assert ct.windll.user32.IsWindowVisible(hwnd)
        assert not ct.windll.user32.IsIconic(hwnd)
        assert listener(owned) == port
        print("Close hid the window. Relaunch restored the same HWND and listener")
        hide_window(hwnd)
        owned.update(descendants(proc.pid, processes()))
        quit_window(hwnd)
        assert proc.wait(timeout=15) == 0
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and owned.intersection(processes()):
            time.sleep(0.1)
        assert not owned.intersection(processes())
        assert listener(owned) is None
        with closing(socket.socket()) as check:
            check.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            check.bind(("127.0.0.1", port))
            check.listen()
        db = folder / ".naiwa-coach" / "study.sqlite"
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
            conn.execute("BEGIN EXCLUSIVE")
            conn.rollback()
        db.rename(db.with_suffix(".unlocked"))
        print(
            "GUI subsystem, native frame/icon, PerMonitorV2, WebView2, redirected CLI OK"
        )
        print(
            f"Loopback :{port} closed, {len(owned)} processes exited, SQLite unlocked"
        )
    finally:
        if proc.poll() is None:
            # Scope recovery strictly to this test's still-live root PID.
            subprocess.run(
                ["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            proc.wait(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--check-picker", action="store_true")
    parser.add_argument("--check-cli", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="naiwa-window-") as tmp:
        if args.check_picker:
            check_picker(Path(tmp))
        smoke(args.exe.resolve(strict=True), Path(tmp), check_cli=args.check_cli)
