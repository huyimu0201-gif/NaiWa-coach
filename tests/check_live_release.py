"""Run the same isolated, offline acceptance checks against a wheel and/or a Windows exe.

Use the local runtime dependencies and a throwaway demo library. No pip, system
configuration changes, external models or production course data are needed.
"""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile

from check_wave3_wheel import ROOT, VERSION, exercise, inspect_package, stop_test_server


def check_live(url):
    http = build_opener(ProxyHandler({}))

    def api(action, **kwargs):
        req = Request(
            url + "/api",
            data=json.dumps(dict(course="Orbit", action=action, **kwargs)).encode(),
            headers={"Content-Type": "application/json"},
        )
        with http.open(req, timeout=20) as response:
            result = json.load(response)
            assert "error" not in result, (action, result)
            return result

    assert api("settings")["current_version"] == VERSION
    assert not api("active_jobs")["jobs"]
    assert not api("review_queue")["cards"]
    assert not api("panorama")["postponed_count"]
    assert api("study_settings")["study_mode"] == "cram"
    assert len(api("tutor_live", id=1)["live"]["sections"]) == 1
    api("study_settings", study_mode="deep")
    lesson = api("tutor_live", id=1)
    assert lesson["live"]["check"]["stem"] == "3 × 4 = ?"
    assert lesson["live"]["sources"][0]["cite"] == "(questions.md p.3)"
    assert "answer" not in lesson["live"]["check"]
    sid = lesson["session"]["id"]

    def run(intent, message=""):
        nonlocal lesson
        recall = lesson["live"].get("recall")
        lesson = api(
            "tutor_live",
            intent=intent,
            message=message,
            check_id=lesson["live"]["check"]["check_id"],
            **({"recall_id": recall["id"]} if recall else {}),
            session_id=sid,
            last_turn_id=lesson["turns"][-1]["id"],
        )

    run("answer", "7")
    assert lesson["turns"][-1]["kind"] == "hint"
    assert "12" not in lesson["turns"][-1]["content"]
    assert api("tutor_state", session_id=sid)["turns"] == lesson["turns"]
    for answer in ("12", "数出每排格数；乘以排数", "a × b"):
        assert not api("review_queue")["cards"]
        run("answer", answer)
        if lesson["live"]["phase"] == "passed":
            run("next")
            if answer == "12":
                assert lesson["live"]["recall"]["stem"] == "3 × 4 = ?"
                run("recall_answer", "12")
                assert not lesson["live"]["recall"]
                assert not lesson["live"]["verified_mastery"]
    assert lesson["live"]["phase"] == "complete"
    assert api("review_queue")["cards"]
    static = ROOT / "cram_coach/static"
    files = [f for f in static.rglob("*") if f.is_file()]
    for path in files:
        route = path.relative_to(static).as_posix()
        private = route in {"assets/asset-manifest.json", "vendor/katex/LICENSE"}
        try:
            with http.open(url + "/" + route, timeout=20) as res:
                assert not private and res.read() == path.read_bytes(), route
        except HTTPError as exc:
            assert private and exc.code == 404, route
    print(VERSION, "live check, resume, FSRS and", len(files), "static routes OK")


def smoke(artifact, folder):
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.upper().startswith(("CRAM_COACH_", "NAIWA_COACH_", "PYTHONPATH"))
    }
    env.update(
        PYTHONUTF8="1",
        PYTHONNOUSERSITE="1",
        NAIWA_COACH_EMBEDDING_PROVIDER="offline",
        HOME=str(folder),
        USERPROFILE=str(folder),
        # Keep the one-file launcher extraction inside this disposable test.
        TMP=str(folder),
        TEMP=str(folder),
    )
    if artifact.suffix == ".whl":
        inspect_package(artifact)
        target = folder / "site"
        with ZipFile(artifact) as package:
            package.extractall(target)
        env["PYTHONPATH"] = str(target)
        code = """import cram_coach, runpy, sys
from pathlib import Path
assert Path(cram_coach.__file__).resolve().is_relative_to(Path('site').resolve())
runpy.run_module('cram_coach', run_name='__main__')
"""
        cmd = [sys.executable, "-c", code]
    else:
        assert artifact.suffix.lower() == ".exe"
        from PyInstaller.archive.readers import CArchiveReader

        archive = CArchiveReader(str(artifact))
        prefix = "cram_coach/static/"
        files = {
            Path(k).as_posix(): k
            for k in archive.toc
            if Path(k).as_posix().startswith(prefix)
        }
        actual = {
            p.relative_to(ROOT).as_posix()
            for p in (ROOT / prefix).rglob("*")
            if p.is_file()
        }
        assert files.keys() == actual
        for rel, key in files.items():
            assert archive.extract(key) == (ROOT / rel).read_bytes(), rel
        print(
            "EXE", artifact.stat().st_size, "bytes,", len(files), "static files matched"
        )
        cmd = [str(artifact)]
    cmd.extend(
        [
            "--data-dir",
            "library",
            "--json",
            "serve",
            "--demo",
            "--no-open",
            "--port",
            "0",
        ]
    )
    print("Testing", artifact.name, flush=True)
    with subprocess.Popen(
        cmd,
        cwd=folder,
        env=env,
        stdout=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as server:
        try:
            url = json.loads(server.stdout.readline())["url"]
            assert re.fullmatch(r"http://127\.0\.0\.1:\d+", url)
            check_live(url)
            exercise(url, ROOT)
        finally:
            stop_test_server(server)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifacts", type=Path, nargs="+")
    for artifact in parser.parse_args().artifacts:
        with TemporaryDirectory(prefix="naiwa-release-") as folder:
            smoke(artifact.resolve(strict=True), Path(folder))
