"""Live WinForms/WebView2 regression. Build the web assets and native host first.

    .venv/Scripts/python.exe tests/prism_desktop_replay.py

Use an isolated Windows desktop, a disposable profile and loopback Ollama fixture.
The script never switches desktops or sends keyboard/mouse input.
"""

import argparse
import ctypes as ct
from ctypes import wintypes as wt
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import perf_counter, sleep, time_ns
import traceback
from uuid import uuid4

from check_desktop import windows, quit_window


ROOT = Path(__file__).resolve().parents[1]
COURSE = "Prism"
FILES = 32
PAGES = 96
TOPICS = 48


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == "/api/chat" and request["model"] == "fixture"
        payload = json.loads(request["messages"][-1]["content"].split("\n")[-2])
        pages = payload["pages"]
        if payload["protocol"] == "merge-v1":
            assert payload["stage"] == "map" and len(payload["skeleton"]) == TOPICS
            assert len(pages) == 1 and "弧长" in pages[0]["text"] and "矩形" not in str(payload)
            self.server.calls.append(("merge", 1))
            response = dict(concepts=[dict(chapter="微积分", title="曲线积分", stars=2,
                                           prereqs=[], pages=[pages[0]["id"]])])
            sleep(1)
        elif payload["stage"] == "map":
            self.server.calls.append(("map", len(pages)))
            self.server.maps += 1
            response = dict(concepts=[
                dict(chapter=f"几何原理{i // 6}", title=f"测量方法{self.server.maps}组{i}", stars=2)
                for i in range(TOPICS)
            ])
        else:
            assert payload["stage"] == "reduce" and len(payload["catalog"]) == TOPICS
            self.server.calls.append(("reduce", len(pages)))
            response = dict(assign=[[p["id"], (p["id"] - 1) % TOPICS + 1] for p in pages])
        sleep(.20)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        packet = dict(model="fixture", message=dict(role="assistant", content=json.dumps(response)), done=True)
        self.wfile.write((json.dumps(packet) + "\n").encode())


# Exercise the real controls in the packaged UI and wait for new rows, not just
# the API receipt. Inject the driver only in the private server's test page.
DRIVER = r"""
(async () => {
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const el = id => document.querySelector('[data-testid="' + id + '"]');
  const report = data => fetch('/replay', {method:'POST',body:JSON.stringify(data)});
  async function wait(check, label) {
    const end = performance.now() + 30000;
    while (!check()) {
      if (performance.now() > end) throw Error('timeout ' + label);
      await delay(50);
    }
  }
  async function click(id) {
    await wait(() => el(id)?.getClientRects().length && !el(id).disabled, id);
    el(id).click();
  }
  async function addFile() {
    const upload = await fetch('/api/materials?name=arc.md', {
      method:'POST', headers:{'Content-Type':'application/octet-stream'},
      body:'Anchor: 弧长\n由参数方程计算曲线的弧长。'
    }).then(r => r.json());
    const post = data => fetch('/api', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
    }).then(r => r.json());
    const {job} = await post({action:'start', task:'ingest', course:'Prism', path:upload.path});
    if (!job) throw Error('upload did not start');
    const end = performance.now() + 10000;
    while (performance.now() < end) {
      const receipt = await post({action:'poll', job});
      if (receipt.state === 'done') {
        if (receipt.result?.index?.pages !== 1) throw Error('upload did not index exactly one page');
        return;
      }
      await delay(50);
    }
    throw Error('upload did not finish');
  }
  try {
    await click('nav-tutor');
    await wait(() => el('tutor-outline-toggle'), 'classroom');
    for (let round = 1; round <= TOTAL; ++round) {
      // First click while the automatic local lesson is still loading.
      // Baselines predating preview coordination need a settled classroom.
      if (round !== 1 || BASELINE) await wait(() => el('studio-turn-teach'), 'initial local lesson');
      const merge = round > FULL;
      if (merge) await addFile();
      if (!el('outline-reindex-ai')) await click('tutor-outline-toggle');
      let frames = 0, lastTime = performance.now(), done = false, phase = 'preview';
      let lastTimer = lastTime, timerGap = 0;
      const gaps = {preview:0, organize:0};
      const timer = setInterval(() => {
        const now = performance.now();
        timerGap = Math.max(timerGap, now - lastTimer);
        lastTimer = now;
      }, 40);
      function tick() {
        const now = performance.now();
        ++frames;
        gaps[phase] = Math.max(gaps[phase], Math.round(now - lastTime));
        lastTime = now;
        if (!done) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
      await click('outline-reindex-ai');
      const force = !merge && (BASELINE || round > 1);
      if (force) await click('reindex-mode-recompute');
      const mode = force ? 'reindex-mode-recompute' : 'reindex-mode-incremental';
      await wait(() => el(mode)?.getAttribute('aria-selected') === 'true', 'scope');
      await wait(() => el('reoutline-confirm-btn') && !el('reoutline-confirm-btn').disabled, 'preview');
      if (!BASELINE && el('index-scope')?.dataset.scope !== (merge ? 'incremental' : 'full'))
        throw Error('preview does not match the requested operation');
      phase = 'organize';
      await click('reoutline-confirm-btn');
      const target = merge ? '曲线积分' : '测量方法' + round + '组';
      await wait(() => document.querySelector('.study-tree-list')?.textContent.includes(target), 'published tree');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      done = true;
      clearInterval(timer);
      await report({round, force, merge, frames, gaps, timerGap:Math.round(timerGap), hidden:document.hidden});
      await delay(500);
    }
  } catch(e) {
    await report({error:String(e),ui:document.body.innerText.slice(-600)});
  }
})();
"""


def seed(folder, url):
    from cram_coach import db, service

    assert db.DEFAULT.resolve().is_relative_to(folder)
    source = folder / "PPT"
    source.mkdir()
    for i in range(FILES):
        (source / f"{i}.md").write_text("\n".join(
            f"## Page {j+1}\nAnchor: 课堂例题{i}组{j}\n第{i}组第{j}题，" + "由长和宽推导矩形面积。" * 16
            for j in range(PAGES)
        ), encoding="utf8")
    report = service.handle(db.DEFAULT, "ingest", COURSE, path=source, offline=True)
    assert report["files"] == FILES and report["pages"] == FILES * PAGES
    service.handle(db.DEFAULT, "save", values=dict(
        local_url=url, reasoning_provider="local", reasoning_model="fixture",
        index_provider="local", index_model="fixture"))
    return db.DEFAULT


def replay(folder, model, rounds, full_only):
    from cram_coach import desktop, web

    data = seed(folder, f"http://127.0.0.1:{model.server_port}/api")
    profile = desktop._profile(data)
    assert profile.is_relative_to(folder)
    reports, probes = [], []
    finished = Event()
    total = rounds if full_only else rounds + 1
    driver = (DRIVER.replace("FULL", str(rounds)).replace("TOTAL", str(total))
              .replace("BASELINE", json.dumps(full_only))).encode()

    class Driver(web.Handler):
        def do_GET(self):
            if self.path == "/":
                html = (web.STATIC / "index.html").read_bytes()
                return self.send(html.replace(b"</body>", b'<script src="/driver.js"></script></body>'),
                                 mime="text/html; charset=utf-8")
            if self.path == "/driver.js":
                return self.send(driver, mime="text/javascript; charset=utf-8")
            return super().do_GET()

        def do_POST(self):
            if self.path != "/replay":
                return super().do_POST()
            row = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            reports.append(dict(row, timestamp_ns=time_ns()))
            self.send({})
            if row.get("error") or len(reports) == total:
                sleep(.30)
                finished.set()

    with desktop._serving(data, port=0, lan=False, tls=None, demo=False) as srv, desktop._window_job(profile) as supervise:
        srv.RequestHandlerClass = Driver

        def observe(proc):
            end = perf_counter() + 30
            while perf_counter() < end:
                hwnd = next((h for h, _, _, name in windows({proc.pid}) if name.startswith("NaiWa Coach")), None)
                if hwnd:
                    break
                sleep(.05)
            else:
                proc.terminate()
                return
            user = ct.windll.user32
            result = ct.c_size_t()
            deadline = perf_counter() + 40 * total + 30
            while not finished.is_set() and perf_counter() < deadline:
                now = time_ns()
                hung = bool(user.IsHungAppWindow(wt.HWND(hwnd)))
                start = perf_counter()
                # WM_NULL + SMTO_ABORTIFHUNG, independent of the host's WM_TIMER.
                ok = user.SendMessageTimeoutW(wt.HWND(hwnd), 0, 0, 0, 2, 1000, ct.byref(result))
                probes.append((now, hung, bool(ok), (perf_counter() - start) * 1000))
                sleep(.05)
            quit_window(hwnd)

        observer = None

        def start(proc):
            nonlocal observer
            supervise(proc)
            observer = Thread(target=observe, args=(proc,), daemon=True)
            observer.start()

        rc = desktop._show(desktop._host(), f"http://127.0.0.1:{srv.server_port}", profile, start)
        observer.join(2)
        assert rc == 0 and not observer.is_alive()
        jobs = [job for job in srv.jobs.table.values() if job.task == "index"]

    def read(name):
        return [json.loads(line) for line in (profile / name).read_text("utf8").splitlines()]

    host, events = read("host-events.jsonl"), read("job-events.jsonl")
    print("UI", reports, "requests", len(model.calls), flush=True)
    print("result", [job.result.get("error", "ok") if job.result else job.phase for job in jobs], flush=True)
    print("host", [(row["phase"], row["duration_ms"]) for row in host], flush=True)
    assert host[0]["phase"] == "host_started" and any(e["phase"] == "navigation_ready" for e in host)
    assert len(reports) == len(jobs) == total and model.maps == rounds
    assert sum(n for stage, n in model.calls if stage == "reduce") == rounds * FILES * PAGES
    assert sum(n for stage, n in model.calls if stage == "merge") == total - rounds
    for number, (job, report) in enumerate(zip(jobs, reports, strict=True), 1):
        assert report.get("round") == number and not report["hidden"]
        pages = 1 if report["merge"] else FILES * PAGES
        assert job.result["index"]["published"] and job.result["index"]["pages"] == pages
        phases = [e for e in host if e["operation_id"] == job.operation_id]
        assert [e["phase"] for e in phases if e["phase"] in ("start", "accepted", "completed")] == [
            "start", "accepted", "completed"
        ]
        trace = [e for e in events if e["operation_id"] == job.operation_id]
        stages = [e["stage"] for e in trace]
        pos = 0
        for stage in ("accepted", "running", "first_raw_byte", "committing", "db_commit", "published", "completed"):
            assert stage in stages[pos:], (stage, stages)
            pos = stages.index(stage, pos) + 1
        first, last = phases[0]["timestamp_ns"], report["timestamp_ns"]
        assert probes[0][0] < first < trace[pos - 1]["timestamp_ns"] <= last < probes[-1][0]
        checks = [p for p in probes if first <= p[0] <= last]
        assert len(checks) >= 10
        print(dict(round=number, files=1 if report["merge"] else FILES, pages=pages, start_to_render_ms=(last-first)//1_000_000,
                   checks=len(checks), hung=sum(p[1] for p in checks), timeouts=sum(not p[2] for p in checks),
                   max_response_ms=round(max(p[3] for p in checks), 1)), flush=True)
    assert all(row["frames"] >= 10 and max(row["gaps"].values()) < 1000
               and 0 < row["timerGap"] < 1000 for row in reports)
    assert all(b[0] - a[0] < 1_000_000_000 for a, b in zip(probes, probes[1:]))
    assert not any(p[1] or not p[2] for p in probes)
    assert not any(row["phase"] in ("ui_stall", "webview_failed") for row in host)


def isolated(folder, rounds, full_only):
    # subprocess.STARTUPINFO cannot target a desktop. Give the child and its
    # descendants their own noninteractive desktop without ever switching to it.
    class Startup(ct.Structure):
        _fields_ = [("size", wt.DWORD), ("reserved", wt.LPWSTR), ("desktop", wt.LPWSTR),
                    ("title", wt.LPWSTR), ("options", wt.DWORD * 8), ("show", wt.WORD * 2),
                    ("handles", wt.HANDLE * 4)]

    class Process(ct.Structure):
        _fields_ = [("proc", wt.HANDLE), ("thread", wt.HANDLE), ("pid", wt.DWORD), ("tid", wt.DWORD)]

    user, kernel = ct.windll.user32, ct.windll.kernel32
    user.CreateDesktopW.restype = wt.HANDLE
    name = "PrismReplay" + uuid4().hex
    desktop = wt.HANDLE(user.CreateDesktopW(name, None, None, 0, 0x1FF, None))
    assert desktop
    info = Startup(size=ct.sizeof(Startup), desktop=name)
    child = Process()
    command = ct.create_unicode_buffer(subprocess.list2cmdline([
        sys.executable, "-B", str(Path(__file__).resolve()), "--child", str(folder), name, "--rounds", str(rounds),
        *(["--full-only"] if full_only else [])
    ]))
    try:
        assert kernel.CreateProcessW(None, command, None, None, False, subprocess.CREATE_NO_WINDOW,
                                     None, str(ROOT), ct.byref(info), ct.byref(child))
        proc = wt.HANDLE(child.proc)
        kernel.CloseHandle(wt.HANDLE(child.thread))
        try:
            if kernel.WaitForSingleObject(proc, (90 + rounds * 40) * 1000) != 0:
                kernel.TerminateProcess(proc, 1)
                raise TimeoutError("Desktop replay timed out")
            code = wt.DWORD()
            assert kernel.GetExitCodeProcess(proc, ct.byref(code))
            assert code.value == 0, code.value
        finally:
            kernel.CloseHandle(proc)
    finally:
        user.CloseDesktop(desktop)
        if (folder / "replay.log").exists():
            print((folder / "replay.log").read_text("utf8"))


def child_main(folder, name, rounds, full_only):
    user = ct.windll.user32
    user.GetThreadDesktop.restype = wt.HANDLE
    current = wt.HANDLE(user.GetThreadDesktop(ct.windll.kernel32.GetCurrentThreadId()))
    label = ct.create_unicode_buffer(256)
    assert user.GetUserObjectInformationW(current, 2, label, ct.sizeof(label), None) and label.value == name
    for key in list(os.environ):
        if key.startswith(("NAIWA_COACH_", "CRAM_COACH_", "WEBVIEW2_")):
            del os.environ[key]
    for key in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"):
        os.environ[key] = str(folder)
    os.environ["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    sys.path.insert(0, str(ROOT))
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        model.calls, model.maps = [], 0
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            replay(folder, model, rounds, full_only)
        finally:
            model.shutdown()


if __name__ == "__main__":
    if not __debug__ or sys.platform != "win32":
        raise SystemExit("Use a Windows Python with assertions enabled.")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--full-only", action="store_true", help="Skip append + incremental for baseline comparison")
    parser.add_argument("--child", nargs=2, help=argparse.SUPPRESS)
    args = parser.parse_args()
    assert args.rounds > 0
    if args.child:
        path = Path(args.child[0])
        with (path / "replay.log").open("x", encoding="utf8") as stream:
            sys.stdout = sys.stderr = stream
            try:
                child_main(path, args.child[1], args.rounds, args.full_only)
            except Exception:
                traceback.print_exc()
                sys.exit(1)
    else:
        with TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            isolated(Path(tmp), args.rounds, args.full_only)
