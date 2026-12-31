"""Run the built React classroom on the local Orbit demo with a loopback fixture.
No model credentials, prior user profiles or real library are needed.
"""
import argparse
import json
import os
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest.mock import patch

from phase1_replay import ROOT, Replay, run, web
from cram_coach import operations, providers, service


class Classroom(Replay):
    def do_GET(self):
        if self.path == "/?no_onboarding=1":
            html = (web.STATIC / "index.html").read_bytes()
            return self.send(html.replace(b"<head>", b'<head><script src="/bench.js"></script>'), mime="text/html")
        if self.path == "/bench.js":
            return super().do_GET()
        if self.path == "/fixture-clock":
            operations._records.join()
            rows = self.server.jobs.log_path.read_text("utf8").splitlines()
            return self.send({"answers": [row["timestamp_ns"] / 1e6 for row in map(json.loads, rows)
                                          if row["stage"] == "fixture_answer"]})
        return web.Handler.do_GET(self)

    def do_POST(self):
        if self.path == "/results":
            return super().do_POST()
        return web.Handler.do_POST(self)


def prepare(profile):
    service.handle(profile, "demo")
    service.handle(profile, "save", values=dict(local_url="http://127.0.0.1:1/api",
                   reasoning_provider="local", reasoning_model="fixture",
                   index_provider="local", index_model="fixture"))


def generate(data, task, material, cancel, *, on_delta, **kwargs):
    assert task == "tutor_live"
    chunks = ["方格纸上的光帆。\n\n", *(["先列出每排的方格数，再数排数。"] * 96), "\n\n看清边界再相乘。"]
    for index, text in enumerate(chunks):
        if cancel.wait(0.006):
            return {}
        if not index:
            operations.trace("fixture_answer")
        on_delta(text)
    return dict(provider="local", text="".join(chunks))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--only", choices=["host", "browser"])
    parser.add_argument("--stress", action="store_true", help="Immediately repeat after reading all rendered history")
    parser.add_argument("--history", action="store_true", help="Stay scrolled up and verify the new-answer link")
    parser.add_argument("--control-host", type=Path, help="Compare a previously built local desktop host")
    args = parser.parse_args()
    if args.control_host:
        args.only = "host"
        args.control_host = args.control_host.resolve(strict=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CRAM_COACH_", "NAIWA_COACH_"))}
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    with patch.dict(os.environ, env, clear=True), patch.object(providers, "run", generate), \
            TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        for name in ("browser", "host"):
            if args.only is None or args.only == name:
                script = (ROOT / "web/tests/phase1Classroom.js").read_bytes()
                variant = "stress" if args.stress else "classroom"
                if args.history:
                    variant += "-history"
                    script = b"window.readHistory = true;\n" + script
                if args.control_host:
                    variant += "-control"
                if args.stress:
                    script = b"window.stress = true;\n" + script
                run(Path(tmp), script, name == "host", args.rounds,
                    ROOT / f"build/phase1-{variant}-{name}-{args.rounds}.json", handler=Classroom,
                    prepare=prepare, host_exe=args.control_host)
