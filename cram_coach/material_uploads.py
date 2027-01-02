"""Private source copies for files selected or dropped in the local workspace."""

from pathlib import Path, PureWindowsPath
import re
import secrets
import threading

from . import ingest

PREFIX = "naiwa-files:"
FILE_LIMIT = 50 * 1024**2
BATCH_LIMIT = 512 * 1024**2
MAX_FILES = 256
_TOKEN = re.compile(r"[0-9a-f]{32}")


def folder(data, token):
    if not _TOKEN.fullmatch(token):
        raise ValueError("Invalid upload batch")
    return data / "materials" / token / "Files"


def managed(data, root):
    return bool(
        isinstance(root, Path)
        and _TOKEN.fullmatch(root.parent.name)
        and root == folder(data, root.parent.name)
    )


def _regular(root):
    if any(
        ingest.linked(path) or not path.is_dir()
        for path in (root.parent.parent, root.parent, root)
    ):
        raise ValueError("Expected a private material folder")


def _filename(name):
    path = Path(name)
    # Windows accepts both separators inside a filename. Keep its original spelling.
    printable = name.replace("\u3000", " ").replace("\u00a0", " ")
    if (
        not printable.isprintable()
        or name != name.strip()
        or name.startswith((".", "~$"))
        or len(name.encode("utf8")) > 230
        or re.search(r'[<>:"/\\|?*]', name)
        or PureWindowsPath(name).is_reserved()
        or name.lower() in ingest.SKIP_FILES
        or path.suffix.lower() not in ingest.TEXT | ingest.DOCUMENT
    ):
        raise ValueError("Invalid material name")
    return path


class Uploads:
    """An upload token allows appending only until the first import starts."""

    def __init__(self, data):
        self.data = Path(data).expanduser().resolve()
        self.lock = threading.Lock()
        self.pending = {}
        self.closed = False

    def add(self, name, payload, batch=None):
        path = _filename(name)
        if not 0 < len(payload) <= FILE_LIMIT:
            raise ValueError("Invalid file size")
        with self.lock:
            if self.closed:
                raise ValueError("Upload closed")
            if batch is None:
                batch = secrets.token_hex(16)
                dest = folder(self.data, batch)
                base = dest.parent.parent
                base.mkdir(mode=0o700, exist_ok=True)
                if ingest.linked(base):
                    raise ValueError("Expected a private material folder")
                dest.parent.mkdir(mode=0o700)
                dest.mkdir(mode=0o700)
                self.pending[batch] = {}
            if batch not in self.pending:
                raise ValueError("Unknown upload batch")
            dest = folder(self.data, batch)
            _regular(dest)
            files = self.pending[batch]
            if (
                len(files) >= MAX_FILES
                or sum(files.values()) + len(payload) > BATCH_LIMIT
            ):
                raise ValueError("Too many materials")
            # Different source directories can legitimately have identical names.
            for number in range(1, MAX_FILES + 1):
                candidate = (
                    name if number == 1 else f"{path.stem} ({number}){path.suffix}"
                )
                target = dest / candidate
                try:
                    stream = target.open("xb")
                except FileExistsError:
                    continue
                try:
                    with stream:
                        stream.write(payload)
                except OSError:
                    target.unlink(missing_ok=True)
                    raise
                files[candidate] = len(payload)
                return dict(batch=batch, path=PREFIX + batch, name=candidate)
            raise ValueError("Too many duplicate names")

    def claim(self, params):
        paths = params.get("paths", [params.get("path")])
        if not isinstance(paths, list):
            return
        with self.lock:
            for value in paths:
                if isinstance(value, str) and value.startswith(PREFIX):
                    self.pending.pop(value[len(PREFIX) :], None)

    def close(self):
        # An interrupted selection has no binding. Delete only the specific
        # unclaimed files created by this instance, never a whole source tree.
        with self.lock:
            self.closed = True
            for token, files in self.pending.items():
                root = folder(self.data, token)
                try:
                    _regular(root)
                    for name in files:
                        (root / name).unlink(missing_ok=True)
                    root.rmdir()
                    root.parent.rmdir()
                except (OSError, ValueError):
                    pass
            self.pending.clear()
