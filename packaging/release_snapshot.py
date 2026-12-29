"""Create a local, tagged source tree without touching the developer index.

Only the supplied project inputs enter this tree. Build outputs, user profiles,
audit notes and the fallback distribution are never inputs to the snapshot.
"""

from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
INPUTS = (
    "cram_coach", "web", "packaging", "tests", "build_exe.ps1", "pyproject.toml",
    "docs/assets/app-icon.ico", "docs/assets/github-hero.webp", "README.md", "LICENSE", "NOTICE", ".gitignore",
    "start.bat", "start.ps1",
)


def git(root, *args):
    return subprocess.check_output(
        ["git", "-c", "core.autocrlf=false", *args], cwd=root, encoding="utf8"
    ).strip()


def inputs(root):
    paths = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *INPUTS)
    return {path for path in paths.split("\0") if path and (root / path).is_file()}


def validate(root, source, commit, version):
    if not (source / ".git").is_dir() or git(source, "rev-parse", "HEAD") != commit:
        raise ValueError("Missing release commit")
    if git(source, "rev-parse", "refs/tags/v" + version) != commit or git(source, "status", "--porcelain"):
        raise ValueError("The release snapshot must be clean and tagged")
    files = inputs(root)
    if files != inputs(source) or files != set(git(source, "ls-files", "-z").rstrip("\0").split("\0")):
        raise ValueError("Source inventory differs from release")
    for path in sorted(files):
        if (root / path).read_bytes() != (source / path).read_bytes():
            raise ValueError(f"Source mismatch: {path}")
    print("Verified release inputs:", len(files))


def main():
    from build_identity import versions

    version = versions(ROOT)
    source = ROOT / "build" / "phase3" / ("source-" + version)
    source.mkdir(parents=True, exist_ok=False)
    for path in sorted(inputs(ROOT)):
        original = ROOT / path
        if original.is_symlink() or not original.resolve().is_relative_to(ROOT):
            raise ValueError(path)
        target = source / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original, target)
    git(source, "init", "--quiet")
    git(source, "add", "--", *INPUTS)
    git(source, "-c", "user.name=NaiWa Local Build", "-c", "user.email=build@localhost",
        "commit", "-m", "NaiWa Coach " + version + " source snapshot from " + git(ROOT, "rev-parse", "HEAD"))
    git(source, "tag", "v" + version)
    commit = git(source, "rev-parse", "HEAD")
    validate(ROOT, source, commit, version)
    print("Isolated local source:", source, commit)


if __name__ == "__main__":
    main()
