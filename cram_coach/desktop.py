"""Own one local HTTP service per desktop library, including time in the tray."""

import ctypes
import errno
import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from threading import Thread

from . import runtime_log
from .service import handle
from .web import StudyServer

DEFAULT_PORT = 8766


class AlreadyRunning(RuntimeError):
    """Another desktop process owns this library's native browser profile."""


class PumpStalled(RuntimeError):
    """The service is still reachable independently of WinForms."""


class _DesktopServer(StudyServer):
    # Windows' SO_REUSEADDR can bind a port already in use by another app.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        self.desktop_token = secrets.token_hex(32)
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _host():
    package = Path(__file__).resolve().parent
    if getattr(sys, "frozen", False):
        return package / "window" / "NaiWa.Window.exe"
    return package.parent / "build" / "webview2" / "host" / "NaiWa.Window.exe"


def _profile(data):
    # Each library has its own localStorage, IndexedDB drawings and PWA caches.
    key = hashlib.sha256(os.path.normcase(str(data.resolve())).encode()).hexdigest()
    return Path(os.environ.get("LOCALAPPDATA", data)) / "NaiWa-Coach" / key[:24]


def _restore_window(profile):
    """Ask this library's hidden or visible host to activate its live WebView."""
    from ctypes import wintypes as wt

    user = ctypes.WinDLL("user32", use_last_error=True)
    user.FindWindowExW.restype = wt.HWND
    user.FindWindowExW.argtypes = [wt.HWND, wt.HWND, wt.LPCWSTR, wt.LPCWSTR]
    caption = "NaiWa.Activate." + profile.name
    # The first launcher claims its job before starting the server and host.
    # Only a second launch needs to wait for that small startup race.
    deadline = time.monotonic() + 5
    while not (target := user.FindWindowExW(-3, None, None, caption)):  # HWND_MESSAGE
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.08)
    hwnd, pid = wt.HWND(target), wt.DWORD()
    if not user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid)):
        return None
    # Grant foreground permission only to a member of our own Windows job.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenJobObjectW.restype = kernel.OpenProcess.restype = wt.HANDLE
    job = wt.HANDLE(
        kernel.OpenJobObjectW(4, False, "Local\\NaiWa-" + profile.name)
    )  # JOB_OBJECT_QUERY
    proc = wt.HANDLE(
        kernel.OpenProcess(0x1000, False, pid)
    )  # PROCESS_QUERY_LIMITED_INFORMATION
    try:
        member = wt.BOOL()
        if not (
            job
            and proc
            and kernel.IsProcessInJob(proc, job, ctypes.byref(member))
            and member.value
        ):
            return None
        # Read HWND properties without entering the other thread's message
        # loop. In particular, activation never waits behind a WebView callback.
        user.GetPropW.restype = wt.HANDLE
        user.GetPropW.argtypes = [wt.HWND, wt.LPCWSTR]
        reply = user.GetPropW(hwnd, "NaiWa.Origin") or 0
        pulse = user.GetPropW(hwnd, "NaiWa.Pump") or 0
        port = reply & 0xFFFF
        if not port or reply >= 0x20000:
            return None
        scheme = "https" if reply & 0x10000 else "http"
        origin = f"{scheme}://127.0.0.1:{port}"
        elapsed = ((kernel.GetTickCount() | 1) - pulse) & 0xFFFFFFFF
        if not pulse or elapsed >= 1500:
            raise PumpStalled(origin)
        user.AllowSetForegroundWindow(pid)
        if not user.PostMessageW(hwnd, 0x8001, 0, 0):
            raise PumpStalled(origin)
        return origin
    finally:
        if proc:
            kernel.CloseHandle(proc)
        if job:
            kernel.CloseHandle(job)


@contextmanager
def _window_job(profile):
    """A per-library instance guard and a last resort for abandoned WebView workers."""
    from ctypes import wintypes

    class Limits(ctypes.Structure):
        _fields_ = [
            ("times", ctypes.c_longlong * 2),
            ("flags", wintypes.DWORD),
            ("working_set", ctypes.c_size_t * 2),
            ("process_limit", wintypes.DWORD),
            ("affinity", ctypes.c_size_t),
            ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", Limits),
            ("io", ctypes.c_ulonglong * 6),
            ("memory", ctypes.c_size_t * 4),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    ctypes.set_last_error(0)
    job = wintypes.HANDLE(kernel.CreateJobObjectW(None, "Local\\NaiWa-" + profile.name))
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            raise AlreadyRunning("This library already has a desktop window")
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel.SetInformationJobObject(
            job, 9, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            raise ctypes.WinError(ctypes.get_last_error())

        def supervise(proc):
            if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(proc._handle)):
                raise ctypes.WinError(ctypes.get_last_error())

        yield supervise
    finally:
        kernel.CloseHandle(job)


def _show(host, url, profile, supervise, token):
    from .host_watchdog import monitor

    with subprocess.Popen(
        [str(host), url, str(profile), "--wait-for-owner"],
        cwd=host.parent,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    ) as proc:
        try:
            supervise(proc)
            # The host cannot start browser subprocesses until it belongs to
            # the job. EOF before the signal means its owner exited early.
            with proc.stdin as gate:
                gate.write(b"start " + token.encode("ascii") + b"\n")
                gate.flush()
            with monitor(proc, profile):
                return proc.wait()
        finally:
            if proc.poll() is None:
                proc.terminate()


@contextmanager
def _serving(data, *, port, lan, tls, demo):
    # Prefer a stable origin across launches so IndexedDB stays available.
    try:
        srv = _DesktopServer(
            data, DEFAULT_PORT if port is None else port, lan=lan, tls=tls
        )
    except OSError as exc:
        # Winsock reports exclusive and reserved ports as WSAEACCES.
        busy = exc.errno == errno.EADDRINUSE or getattr(exc, "winerror", None) in (
            10013,
            10048,
        )
        if port is not None or not busy:
            raise
        srv = _DesktopServer(data, 0, lan=lan, tls=tls)
    with srv:
        if tls:
            # An idle phone may open a TCP connection without sending its
            # TLS handshake. Do the handshake on the request thread so it
            # cannot block shutdown of the accept loop.
            srv.socket.do_handshake_on_connect = False
        if demo:
            handle(data, "demo")
        thread = Thread(target=srv.serve_forever, args=(0.1,), daemon=True)
        thread.start()
        try:
            yield srv
        finally:
            srv.shutdown()
            thread.join()
            # Wake paused indexers as well as streaming model jobs. Providers
            # own their sockets and subprocess trees and honor this stop event.
            jobs = srv.jobs
            with jobs.lock:
                for job in jobs.table.values():
                    if job.result is None and job.phase != "committing":
                        job.stop.set()
                jobs.lock.notify_all()
                jobs.lock.wait_for(
                    lambda: all(j.result is not None for j in jobs.table.values()),
                    timeout=3,
                )
            if srv._maintenance_thread:
                srv._maintenance_thread.join(timeout=2)
            if not srv._maintenance_thread or not srv._maintenance_thread.is_alive():
                srv._maintain()
            # StudyServer.__exit__ now closes the listener and SQLite pool.


def run(data, *, port=None, demo=False, lan=False, tls=None, machine=False):
    host = _host()
    if sys.platform != "win32" or not host.is_file():
        if not machine and sys.stderr:
            print(
                "Windows only. Run build_exe.ps1 -DesktopOnly or use --web.",
                file=sys.stderr,
            )
        raise RuntimeError("Windows desktop host unavailable")
    profile = _profile(data)
    with ExitStack() as owner:
        try:
            supervise = owner.enter_context(_window_job(profile))
        except AlreadyRunning:
            try:
                url = _restore_window(profile)
            except PumpStalled as exc:
                url = str(exc)
                if machine:
                    print(json.dumps(dict(url=url, desktop=True, restored=False, recovery=True)), flush=True)
                else:
                    # A browser has no native session header. Do not open a broken
                    # fallback or disclose the session to a second process.
                    ctypes.windll.user32.MessageBoxW(
                        None, "桌面窗口暂无响应。请稍后重新打开，或从托盘退出后重启。", "NaiWa Coach", 0x30
                    )
                return 0
            if url:
                if machine:
                    print(
                        json.dumps(dict(url=url, desktop=True, restored=True)),
                        flush=True,
                    )
                return 0
            # Quit may have retired the host just as this copy started.
            # Reacquire once, always before touching the library or listener.
            supervise = owner.enter_context(_window_job(profile))
        owner.enter_context(runtime_log.capture(data))
        with _serving(data, port=port, lan=lan, tls=tls, demo=demo) as srv:
            url = f"{srv.scheme}://127.0.0.1:{srv.server_port}"
            if machine:
                print(json.dumps({"url": url, "desktop": True}), flush=True)
            runtime_log.desktop_started()
            result = _show(host, url, profile, supervise, srv.desktop_token)
            if result:
                runtime_log.failure("window_exit", RuntimeError())
            return result
