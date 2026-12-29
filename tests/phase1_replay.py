"""Run the actual job transport on both Windows engines with a deterministic loopback fixture.

From the project root after packaging/build_desktop.ps1:
    .venv/Scripts/python.exe tests/phase1_replay.py --rounds 30
"""

import argparse
from contextlib import nullcontext
import ctypes
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cram_coach import operations, web  # noqa: E402
from cram_coach.host_watchdog import monitor  # noqa: E402
from check_desktop import windows, quit_window  # noqa: E402


def model(data, cancel, fixture, on_delta=None, **kwargs):
    if fixture in ("cancel", "six", "otherCourse"):
        assert cancel.wait(8)
        return {}
    if fixture == "repeat":
        time.sleep(0.12)
        operations.begin_commit()
        return {"version": 1}
    if fixture == "drop":
        on_delta("首")
        time.sleep(0.1)
        on_delta("尾")
    else:
        time.sleep(0.24 if fixture == "slow" else 0.04)
        for _ in range(1600 if fixture == "long" else 1):
            on_delta("字")
    return {"ok": True}


def admin(data, action, **kw):
    assert action == "course_status"
    time.sleep(0.12)
    return {"ok": True}


def percentiles(samples):
    samples = sorted(samples)
    return [round(samples[math.ceil(q * len(samples))-1], 2) for q in (.5, .95, 1)]


class Replay(web.Handler):
    def do_GET(self):
        if self.path == "/":
            return self.send(b'<meta charset="utf-8"><title>NaiWa QA</title>'
                             b'<output></output><script src="/bench.js"></script>', mime="text/html")
        if self.path == "/bench.js":
            return self.send(self.server.script, mime="application/javascript")
        if self.path.startswith("/events/"):
            return super().do_GET()
        self.send({}, 404)

    def do_POST(self):
        if self.path == "/results" and self.allowed():
            self.server.report = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.send({})
            self.server.ready.set()
            return
        if self.path == "/api":
            return super().do_POST()
        self.send({}, 404)


def run(directory, script, host, rounds, report, *, handler=Replay, prepare=None, host_exe=None):
    profile = directory / ("host" if host else "browser")
    profile.mkdir()
    if prepare:
        prepare(profile)
    with web.server(profile, 0) as server:
        server.RequestHandlerClass = handler
        server.script = script
        server.ready = Event()
        server.jobs.log_path = profile / "job-events.jsonl"
        events = server.jobs.events

        def stream(job, **opts):
            for item in events(job, **opts):
                yield item
                if item.get("delta") == "首":
                    return  # clean TCP EOF, so the client must poll the same job

        server.jobs.events = stream
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{server.server_port}/#{rounds}"
        if prepare:
            url = url.replace("/#", "/?no_onboarding=1#")
        chrome = Path(os.environ["ProgramFiles"]) / "Google/Chrome/Application/chrome.exe"
        executable = host_exe or ROOT / "build/webview2/host/NaiWa.Window.exe"
        command = [executable, url, profile, "--wait-for-owner"] if host else [
            chrome, "--headless=new", "--window-size=1440,960", "--no-first-run", "--disable-background-networking",
            "--disable-sync", "--no-default-browser-check", f"--user-data-dir={profile}", url,
        ]
        proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE if host else subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        hung = checks = 0
        hwnd = None
        try:
            with monitor(proc, profile) if host else nullcontext():
                if host:
                    proc.stdin.write(b"start\n")
                    proc.stdin.flush()
                limit = time.monotonic() + 60 + rounds * 7
                while not server.ready.wait(0.22):
                    if host:
                        if not hwnd:
                            hwnd = next((h for h, _, _, title in windows({proc.pid})
                                         if title.startswith("NaiWa Coach")), None)
                        if hwnd:
                            owner = ctypes.c_ulong()
                            ctypes.windll.user32.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(owner))
                            assert owner.value == proc.pid
                            checks += 1
                            hung += bool(ctypes.windll.user32.IsHungAppWindow(ctypes.c_void_p(hwnd)))
                    if proc.poll() is not None or time.monotonic() > limit:
                        raise RuntimeError(f"Fixture stopped: exit={proc.poll()}, jobs={len(server.jobs.table)}")
                data = server.report
                if data.get("error"):
                    report.with_suffix(".failed.json").write_text(json.dumps(data, indent=2))
                    raise RuntimeError((data["error"], list(data["results"])))
                output = {"samples": data["results"], "engine": data["browser"], "rounds": rounds, "hung_samples": hung,
                          "p50_p95_max_ms": {k: percentiles(v) for k, v in data["results"].items()}}
                if host:
                    assert checks > 0
                    output.update(hwnd_checks=checks, host_pid=proc.pid)
                    events_path = profile / "host-events.jsonl"
                    rows = [json.loads(line) for line in events_path.read_text().splitlines()]
                    output["stalls"] = sum(row["phase"] == "ui_stall" for row in rows)
                    output["operations"] = len({r["operation_id"] for r in rows if r["operation_id"]})
                report.write_text(json.dumps(output, indent=2))
                print(report, flush=True)
                if data["results"].get("classroom.missedStreamTurn"):
                    raise RuntimeError("Missing partial display on turns " +
                                       str(data["results"]["classroom.missedStreamTurn"]))
        finally:
            if host:
                diagnostics = report.with_suffix(".events.jsonl")
                host_file = profile / "host-events.jsonl"
                if host_file.exists():
                    shutil.copyfile(host_file, diagnostics)
                if server.jobs.log_path.exists():
                    shutil.copyfile(server.jobs.log_path, report.with_suffix(".jobs.jsonl"))
            server.shutdown()
            worker.join()
            if host and hwnd and proc.poll() is None:
                quit_window(hwnd)
            elif proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=30)
    parser.add_argument("--only", choices=["host", "browser"])
    opts = parser.parse_args()
    with TemporaryDirectory(ignore_cleanup_errors=True) as tmp, patch.object(web, "model", model), \
            patch.object(web, "run_index", model), patch.object(web, "handle", admin):
        script = Path(tmp) / "bench.js"
        subprocess.run([shutil.which("bun"), "build", "tests/phase1Replay.ts", "--outfile", script],
                       cwd=ROOT / "web", check=True)
        for name in ("browser", "host"):
            if opts.only is None or opts.only == name:
                run(Path(tmp), script.read_bytes(), name == "host", opts.rounds,
                    ROOT / f"build/phase1-{name}-{opts.rounds}.json")
