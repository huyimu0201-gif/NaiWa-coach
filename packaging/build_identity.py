"""Generate the identity shipped alongside the desktop executable and UI."""

import ast
from datetime import UTC, datetime
import hashlib
import json
from pathlib import Path
import subprocess
import tomllib
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]


def versions(root):
    version = tomllib.loads((root / "pyproject.toml").read_text("utf8"))["project"][
        "version"
    ]
    web = json.loads((root / "web/package.json").read_text("utf8"))["version"]
    native = (
        ElementTree.parse(root / "packaging/window.manifest")
        .getroot()[0]
        .get("version")
    )
    package = ast.parse((root / "cram_coach/__init__.py").read_text("utf8"))
    python = next(
        ast.literal_eval(stmt.value)
        for stmt in package.body
        if isinstance(stmt, ast.Assign)
        and getattr(stmt.targets[0], "id", None) == "__version__"
    )
    if not version == python == web or native != version + ".0":
        raise ValueError(
            f"Inconsistent version fields: {version}, {python}, {web}, {native}"
        )
    return version


def identity(root, host):
    version = versions(root)
    resources = hashlib.sha256()
    static = root / "cram_coach/static"
    if not (static / "index.html").is_file():
        raise ValueError("Missing built UI")
    for file in sorted(static.rglob("*")):
        if file.is_file():
            resources.update(file.relative_to(static).as_posix().encode() + b"\0")
            resources.update(hashlib.sha256(file.read_bytes()).digest())

    def git(*args):
        return subprocess.check_output(
            ["git", *args],
            cwd=root,
            text=True,
            encoding="utf8",
            stderr=subprocess.DEVNULL,
        ).strip()

    try:
        commit = git("rev-parse", "HEAD")
        dirty = bool(
            git(
                "status",
                "--porcelain",
                "--",
                "cram_coach",
                "packaging",
                "web",
                "pyproject.toml",
                "build_exe.ps1",
            )
        )
        tags = git("tag", "--points-at", "HEAD").splitlines()
        release = not dirty and (f"v{version}" in tags or f"v{version}-prism" in tags)
    except (OSError, subprocess.CalledProcessError):
        commit, dirty, release = "unknown", True, False
    return dict(
        version=version,
        commit=commit,
        dirty=dirty,
        channel="release" if release else "test",
        built_at=datetime.now(UTC).isoformat(timespec="seconds"),
        assets_sha256=resources.hexdigest(),
        host_sha256=hashlib.sha256(
            (host / "NaiWa.Window.exe").read_bytes()
        ).hexdigest(),
    )


if __name__ == "__main__":
    host = ROOT / "build/webview2/host"
    (host / "build-manifest.json").write_text(
        json.dumps(identity(ROOT, host), indent=2), "utf8"
    )
