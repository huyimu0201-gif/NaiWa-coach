"""Check the locally built test EXE and recorded timing gates without launching it."""
import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
from runpy import run_path

from PyInstaller.archive.readers import CArchiveReader

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"


def check_package(path):
    archive = CArchiveReader(str(path))
    names = {name.replace("\\", "/"): name for name in archive.toc}
    manifest = json.loads(archive.extract(names["cram_coach/window/build-manifest.json"]))
    host = BUILD / "webview2/host"
    assert manifest == json.loads((host / "build-manifest.json").read_text("utf8"))
    identify = run_path(str(ROOT / "packaging/build_identity.py"))["identity"]
    identity = identify(ROOT, host)
    if manifest["channel"] == "release" and identity["commit"] != manifest["commit"]:
        # Local releases may have a private, tagged snapshot to avoid staging
        # the user's work. Require every input byte and the tag in that case.
        source = BUILD / "phase3" / ("source-" + manifest["version"])
        validate = run_path(str(ROOT / "packaging/release_snapshot.py"))["validate"]
        validate(ROOT, source, manifest["commit"], manifest["version"])
        identity = identify(source, host)
    for field, value in identity.items():
        if field != "built_at":
            assert manifest[field] == value, field
    assert not any("astra-total-audit" in key or "新手全功能体检" in key for key in names)
    native = archive.extract(names["cram_coach/window/NaiWa.Window.exe"])
    assert hashlib.sha256(native).hexdigest() == manifest["host_sha256"]
    assets = {file.relative_to(ROOT).as_posix(): file for file in (ROOT / "cram_coach/static").rglob("*")
              if file.is_file()}
    assert set(assets) == {key for key in names if key.startswith("cram_coach/static/")}
    for key, source in assets.items():
        assert archive.extract(names[key]) == source.read_bytes(), key
    print(manifest["version"], manifest["channel"], "Matched UI assets:", len(assets))
    print("EXE SHA-256", hashlib.sha256(path.read_bytes()).hexdigest())


def check_samples(stem, rounds):
    data = json.loads((BUILD / f"phase1-{stem}-{rounds}.json").read_text())
    assert rounds >= 30 and data["rounds"] == rounds
    ui = stem.startswith(("classroom-", "stress-"))
    stages = ["classroom"] if ui else [
        "short", "long", "slow", "drop", "switch", "repeat", "otherCourse", "cancel", "six"
    ]
    if stem.endswith("host"):
        assert data["hwnd_checks"] >= rounds and data["host_pid"] > 0, stem
        assert not data["hung_samples"] and not data["stalls"], stem
        assert data["operations"] == len(stages) * rounds, stem
    samples = data["samples"]
    assert not samples.get("classroom.missedStreamTurn")
    limits = {"feedback": 100, "accept": 300, "receipt": 500}
    worst = Counter()
    for stage in stages:
        keys = ["feedback", "first", "completed"] if ui else ["feedback", "accept"]
        if stage in ("otherCourse", "six", "cancel"):
            keys.extend(["receipt", "settled"])
        for key in keys:
            values = samples[stage + "." + key]
            assert len(values) == rounds and all(math.isfinite(v) and v >= 0 for v in values)
            p95 = sorted(values)[math.ceil(0.95 * rounds) - 1]
            worst[key] = max(worst[key], round(p95, 2))
            if key in limits:
                assert p95 <= limits[key], (stem, stage, key, p95)
    print(stem, "worst P95 ms", dict(worst))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("exe", type=Path)
    parser.add_argument("--rounds", type=int, default=30)
    args = parser.parse_args()
    check_package(args.exe)
    for name in ("browser", "host", "classroom-browser", "classroom-host", "stress-host"):
        check_samples(name, args.rounds)
