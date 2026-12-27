"""Check an already built wheel in an empty directory, with local runtime deps.

Run with the backend interpreter: python tests/check_wave3_wheel.py <wheel>
Only the supplied distribution is installed into a disposable target. No index,
user library, prior editable checkout or external provider is needed.
"""

import argparse
from base64 import b64encode
from contextlib import closing
from email.parser import BytesParser
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tomllib
from tempfile import TemporaryDirectory
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
VERSION = tomllib.loads((ROOT / "pyproject.toml").read_text("utf8"))["project"]["version"]
COMMANDS = ("naiwa-coach", "cram-coach")


def inspect_package(wheel):
    prefix = "cram_coach/static/"
    with ZipFile(wheel) as package:
        entries = package.namelist()
        assert len(entries) == len(set(entries)) and package.testzip() is None
        assert all(
            not n.startswith(("/", "\\"))
            and ".." not in n.split("/")
            and not n.endswith((".pyc", ".sqlite", ".db", ".env", "config.toml"))
            for n in entries
        )
        info = f"naiwa_coach-{VERSION}.dist-info/"
        metadata = BytesParser().parsebytes(package.read(info + "METADATA"))
        assert metadata["Version"] == VERSION and metadata["Name"] == "naiwa-coach"
        launchers = package.read(info + "entry_points.txt").decode()
        for name in COMMANDS:
            assert f"{name} = cram_coach.cli:main" in launchers
        sources = {
            p.relative_to(ROOT).as_posix()
            for p in (ROOT / "cram_coach/static").rglob("*")
            if p.is_file()
        }
        assert {n for n in entries if n.startswith(prefix)} == sources
        assert all(package.read(p) == (ROOT / p).read_bytes() for p in sources)
        assert prefix + "canvas-licenses.txt" in sources
        assert any(re.search(r"/konva-.*\.js$", n) for n in sources)
        assert any(re.search(r"/react-konva-.*\.js$", n) for n in sources)
        print(
            "Wheel",
            wheel.stat().st_size,
            "bytes,",
            len(entries),
            "entries,",
            len(sources),
            "static files matched",
        )


def exercise(url, target):
    http = build_opener(ProxyHandler({}))

    def fetch(route, **data):
        req = Request(url + route)
        if data:
            req.data = json.dumps(data).encode("utf8")
            req.add_header("Content-Type", "application/json")
        with http.open(req, timeout=20) as res:
            assert res.status == 200, route
            return res.read()

    def api(action, **args):
        return json.loads(fetch("/api", action=action, course="Orbit", **args))

    static = target / "cram_coach/static"
    html = fetch("/")
    assert html == (static / "index.html").read_bytes()
    worker = fetch("/sw.js").decode("utf8")
    assert "SHELL_VERSION" not in worker
    files = re.findall(
        r"""['"](/[^'"]*)['"]""", worker.split("const files = [")[1].split("];")[0]
    )
    assert files and "/" in files
    for route in files:
        assert fetch(route) == (static / (route[1:] or "index.html")).read_bytes()
    manifest = json.loads(fetch("/manifest.webmanifest"))
    assert manifest["display"] == "standalone"
    assert "MIT" in fetch("/canvas-licenses.txt").decode()
    scope = api("exam_lock")["scope_id"]
    assert api("graph", trace=True, scope_id=scope)["scope_id"] == scope
    assert api("audio_brief", scope_id=scope, lang="zh")["items"]
    hit = api("resolve_citation", filename="questions.md", num=3)["matches"][0]
    page = api("source_context", id=hit["id"])
    assert page["page_version"] and page["can_edit"]
    output = BytesIO()
    Image.new("RGB", (160, 100), "white").save(output, "PNG")
    ids = json.loads(
        fetch(
            "/api/study-cards",
            course="Orbit",
            scope_id=scope,
            mode="all",
            front="Name this region",
            mime="image/png",
            image=b64encode(output.getvalue()).decode("ascii"),
            masks=[
                dict(x=x, y=0.1, w=0.3, h=0.5, label=label)
                for x, label in [(0.1, "A"), (0.6, "B")]
            ],
        )
    )["card_ids"]
    assert len(ids) == 2
    card = api("review_queue", focus_card_id=ids[0])["cards"][0]
    result = api(
        "review",
        card_id=ids[0],
        scope_id=scope,
        mastery_level=4,
        card_version=card["anchor"]["version"],
        closed_book=True,
        recall_score=1,
    )
    assert result["card"]["reps"] == 1
    assert api("review_queue", focus_card_id=ids[1])["cards"][0]["reps"] == 0
    with (
        ZipFile(BytesIO(fetch("/export/anki/Orbit"))) as archive,
        closing(sqlite3.connect(":memory:")) as db,
    ):
        db.deserialize(archive.read("collection.anki2"))
        assert len(json.loads(archive.read("media"))) >= 2
        assert (
            db.execute(
                "SELECT count(*) FROM notes WHERE flds LIKE '%<img%'"
            ).fetchone()[0]
            >= 2
        )
    print(
        "Loopback OK,",
        len(files),
        "shell routes, source, graph, brief, occlusion, FSRS, Anki",
    )


def stop_test_server(server):
    """Release the temporary library before its directory is removed."""
    if server.poll() is None:
        if os.name == "nt":
            # Both venv and PyInstaller can run the server in a child.
            subprocess.run(
                ["taskkill", "/PID", str(server.pid), "/T", "/F"],
                check=True,
                stdout=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        else:
            server.terminate()
    server.wait(timeout=20)


def smoke(wheel, folder):
    target = folder / "site"
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.upper().startswith(("CRAM_COACH_", "NAIWA_COACH_", "PYTHONPATH"))
    }
    env.update(PYTHONUTF8="1", NAIWA_COACH_EMBEDDING_PROVIDER="offline")
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "--disable-pip-version-check",
            "--isolated",
            "install",
            "--no-index",
            "--no-deps",
            "--no-compile",
            "--target",
            str(target),
            str(wheel),
        ],
        check=True,
        cwd=folder,
        env=env,
        stdout=subprocess.DEVNULL,
    )
    env.update(PYTHONPATH=str(target), HOME=str(folder), USERPROFILE=str(folder))
    check = """import cram_coach, sys
from pathlib import Path
assert cram_coach.__version__ == sys.argv[2]
assert Path(cram_coach.__file__).resolve().is_relative_to(Path(sys.argv[1]).resolve())
"""
    subprocess.run(
        [sys.executable, "-c", check, str(target), VERSION],
        cwd=folder,
        env=env,
        check=True,
    )
    # pip --target may use bin even for Windows executable launchers.
    scripts = target / ("bin" if (target / "bin").is_dir() else "Scripts")

    def cmd(name, *args):
        launcher = scripts / (name + (".exe" if os.name == "nt" else ""))
        assert launcher.is_file(), name
        return [str(launcher), "--data-dir", "library", "--json", *args]

    def run(name, *args):
        out = subprocess.check_output(cmd(name, *args), cwd=folder, env=env, timeout=45)
        return json.loads(out)

    run(COMMANDS[0], "demo")
    statuses = [run(n, "status", "-c", "Orbit") for n in COMMANDS]
    assert all("error" not in r for r in statuses)
    assert run(COMMANDS[1], "priority_queue", "-c", "Orbit", "--energy", "rescue")
    run(COMMANDS[0], "audio_brief", "-c", "Orbit", "-o", "audio_brief.md")
    assert "出处索引" in (folder / "audio_brief.md").read_text("utf8")
    print("Both launchers, temporary demo, status, rescue and UTF-8 script OK")
    with subprocess.Popen(
        [
            sys.executable,
            "-m",
            "cram_coach",
            "--data-dir",
            "library",
            "--json",
            "serve",
            "--no-open",
            "--port",
            "0",
        ],
        cwd=folder,
        env=env,
        stdout=subprocess.PIPE,
    ) as server:
        try:
            url = json.loads(server.stdout.readline())["url"]
            assert re.fullmatch(r"http://127\.0\.0\.1:\d+", url)
            exercise(url, target)
        finally:
            stop_test_server(server)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wheel", type=Path)
    wheel = parser.parse_args().wheel.resolve(strict=True)
    inspect_package(wheel)
    with TemporaryDirectory(prefix="naiwa-wheel-") as temp:
        smoke(wheel, Path(temp))
