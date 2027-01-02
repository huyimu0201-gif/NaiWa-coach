"""Exercise the actual one-file release with a loopback streaming fixture, never a user profile."""
import argparse
import ctypes as ct
from ctypes import wintypes as wt
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic, sleep

from urllib.request import Request, build_opener, ProxyHandler
from check_desktop import descendants, listener, processes, quit_window, windows

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "build/phase3"


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/api/chat" or not body.get("stream"):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        self.server.turns += 1
        parts = ["光帆。\n\n", *(["先列出每排的方格数，再数排数。"] * 96), "\n\n看清边界再相乘。"]
        try:
            for part in parts:
                line = dict(message=dict(role="assistant", content=part), model="fixture", done=False)
                self.wfile.write((json.dumps(line) + "\n").encode())
                self.wfile.flush()
                sleep(.008)
            self.wfile.write(b'{"done":true}\n')
        except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
            return


def check_events(folder, count):
    def read(name):
        [file] = (folder / "NaiWa-Coach").glob("*/" + name)
        data = file.read_text("utf8")
        assert all(term not in data for term in ("光帆", "方格", "fixture", "api_key", "prompt"))
        (OUT / name).write_text(data, encoding="utf8")
        return [json.loads(line) for line in data.splitlines()]

    host = read("host-events.jsonl")
    jobs = read("job-events.jsonl")
    assert host[0]["phase"] == "host_started" and any(row["phase"] == "host_exit" for row in host)
    assert not any(row["phase"] in ("ui_stall", "webview_failed") for row in host)
    ids = [row["operation_id"] for row in host if row["phase"] == "start"]
    assert len(set(ids)) == len(ids) == count, ids
    for key in ids:
        for rows, name, ordered in (
            (host, "phase", ["start", "accepted", "visible", "completed"]),
            (jobs, "stage", ["accepted", "running", "first_raw_byte", "first_delta",
                             "committing", "db_commit", "completed"]),
        ):
            chain = [r[name] for r in rows if r["operation_id"] == key]
            pos = 0
            for stage in ordered:
                assert stage in chain[pos:], (key, chain, stage)
                pos = chain.index(stage, pos) + 1
            assert chain.count("completed") == 1
    return dict(operations=len(ids), stalls=0, host_events=len(host), job_events=len(jobs),
                shutdown_waits=sum(row["phase"] == "shutdown_wait" for row in host),
                frame_gaps=sum(row["phase"] == "frame_gap" for row in host),
                slow_dispatches=sum(row["phase"] == "slow_dispatch" for row in host),
                renderer_long_tasks=sum(row["phase"] == "long_task" for row in host))


def exercise(hwnd, folder, count, origin):
    user = ct.windll.user32
    manifest = json.loads((ROOT / "build/webview2/host/build-manifest.json").read_text("utf8"))
    request = Request(origin + "/api", data=b'{"action":"settings"}',
                      headers={"Content-Type": "application/json"})
    with build_opener(ProxyHandler({})).open(request, timeout=8) as reply:
        settings = json.load(reply)
    assert settings["current_version"] == manifest["version"] == "7.2.1"
    assert settings["build_identity"] == manifest

    framework = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319"
    probe = folder / "ClassroomProbe.exe"
    subprocess.run([framework / "csc.exe", "/nologo", "/codepage:65001", f"/out:{probe}",
                    *[f"/reference:{framework / 'WPF' / (dll + '.dll')}" for dll in
                      ("WindowsBase", "UIAutomationClient", "UIAutomationTypes")],
                    ROOT / "tests/ClassroomProbe.cs"], check=True, cwd=folder)
    rect = wt.RECT()
    assert user.GetWindowRect(hwnd, ct.byref(rect))
    width, height = rect.right - rect.left, rect.bottom - rect.top
    motions = 0
    with subprocess.Popen([probe, str(hwnd), str(count)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          encoding="utf8", errors="replace", cwd=folder) as actor:
        try:
            for i in range(count):
                assert actor.stdout.readline().strip() == "sent"
                deadline = monotonic() + 16
                moved = False
                while monotonic() < deadline:
                    files = list((folder / "NaiWa-Coach").glob("*/host-events.jsonl"))
                    if files:
                        log = files[0].read_text("utf8")
                        if log.count('"phase": "visible"') > i and i % 3 == 0 and not moved:
                            moved = True
                            # Drive actual Win32 position/size messages, never take the user's pointer.
                            for step in (1, 2, 3, 2, 1, 0):
                                x, y = rect.left + 4 * step, rect.top + 3 * step
                                w, h = width - 12 * step, height - 7 * step
                                assert user.SetWindowPos(hwnd, 0, x, y, w, h, 0x14)
                                current = wt.RECT()
                                assert user.GetWindowRect(hwnd, ct.byref(current))
                                assert (current.left, current.top, current.right-x, current.bottom-y) == (x, y, w, h)
                                # Confirm the resized top edge still accepts native sizing.
                                point = ((y + 1) & 0xffff) << 16 | ((x + w // 2) & 0xffff)
                                hit = ct.c_size_t()
                                assert user.SendMessageTimeoutW(hwnd, 0x84, 0, point, 2, 1000, ct.byref(hit))
                                assert hit.value == 12, hit.value  # WM_NCHITTEST -> HTTOP
                                motions += 1
                                sleep(.045)
                        if log.count('"phase": "completed"') > i:
                            break
                    sleep(.065)
                else:
                    raise AssertionError(f"Missing host receipt on turn {i + 1}")
                actor.stdin.write("committed\n")
                actor.stdin.flush()
            assert actor.wait(25) == 0, actor.stdout.read()
            print(actor.stdout.read())
        finally:
            if actor.poll() is None:
                actor.terminate()
    assert motions >= count
    return motions


def run(exe, folder, srv, count):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("NAIWA_COACH_", "CRAM_COACH_", "PYTHONPATH"))}
    for name in ("USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"):
        env[name] = str(folder)
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    subprocess.run([ROOT / ".venv/Scripts/python.exe", "-c", """
from cram_coach import service
from cram_coach.db import DEFAULT
import sys
from pathlib import Path
assert DEFAULT.resolve().is_relative_to(Path(sys.argv[1]))
service.handle(DEFAULT, "demo")
service.handle(DEFAULT, "save", values=dict(local_url=sys.argv[2], reasoning_provider="local",
    reasoning_model="fixture", index_provider="local", index_model="fixture"))
""", folder, f"http://127.0.0.1:{srv.server_port}/api"], env=env, cwd=ROOT, check=True)
    proc = subprocess.Popen([exe], cwd=folder, env=dict(sorted(env.items(), key=lambda row: row[0].upper())))
    hwnd = None
    checks = []
    stop = Event()
    try:
        deadline = monotonic() + 45
        while monotonic() < deadline and proc.poll() is None:
            table = processes()
            owned = descendants(proc.pid, table)
            hwnd = next((h for h,pid,_,title in windows(owned)
                         if title == "NaiWa Coach" and table[pid][1] == "naiwa.window.exe"), None)
            if hwnd:
                break
            sleep(.1)
        assert hwnd

        def monitor():
            while not stop.wait(.10):
                checks.append(bool(ct.windll.user32.IsHungAppWindow(wt.HWND(hwnd))))

        observer = Thread(target=monitor, daemon=True)
        observer.start()
        app = listener({pid for pid in owned if table[pid][1] == "naiwa-coach.exe"})
        assert app
        motions = exercise(hwnd, folder, count, f"http://127.0.0.1:{app}")
        stop.set()
        observer.join()
        assert len(checks) > count and not any(checks) and srv.turns == count
        quit_window(hwnd)
        assert proc.wait(20) == 0
        result = dict(sha256=sha256(exe.read_bytes()).hexdigest(), hwnd_checks=len(checks),
                      hung_samples=sum(checks), moves_and_resizes=motions, turns=srv.turns,
                      **check_events(folder, count))
        print(result)
        (OUT / "desktop.json").write_text(json.dumps(result, indent=2))
    finally:
        stop.set()
        if proc.poll() is None and hwnd:
            quit_window(hwnd)
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            subprocess.run(["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"], check=True)


if __name__ == "__main__":
    ct.windll.user32.SetProcessDpiAwarenessContext(wt.HANDLE(-4))
    parser = argparse.ArgumentParser()
    parser.add_argument("exe", type=Path)
    parser.add_argument("--rounds", type=int, default=30)
    args = parser.parse_args()
    with TemporaryDirectory(ignore_cleanup_errors=True) as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as srv:
        srv.turns = 0
        Thread(target=srv.serve_forever, daemon=True).start()
        try:
            run(args.exe.resolve(strict=True), Path(tmp), srv, args.rounds)
        finally:
            srv.shutdown()
