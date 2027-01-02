"""Private local checkpoints. Keep the live database and its WAL in place."""

from contextlib import closing
from datetime import UTC, date, datetime, timedelta
import logging
import os
from pathlib import Path
import re
import secrets
import sqlite3
from tempfile import NamedTemporaryFile
from threading import Lock
from time import monotonic

RETENTION = timedelta(days=7)
_NAME = re.compile(
    r"study-([0-9]{4}-[0-9]{2}-[0-9]{2})(?:-(manual|undo|retry)-([0-9a-f]{16}))?\.sqlite"
)
_states = {}
_locks = tuple(Lock() for _ in range(32))
_log = logging.getLogger(__name__)
ACTIONS = {"backup_health", "snapshot_list", "snapshot_create", "snapshot_restore"}


def due(data, today):
    state = _states.get(data)
    return not state or state["day"] != today or monotonic() >= state["retry"]


def _folder(data):
    folder = data / "backups"
    if folder.is_symlink() or folder.resolve() != folder:
        raise ValueError("Invalid backup directory")
    folder.mkdir(mode=0o700, exist_ok=True)
    return folder


def _entries(folder):
    for path in folder.iterdir():
        match = _NAME.fullmatch(path.name)
        if not match or path.is_symlink() or not path.is_file():
            continue
        try:
            day = date.fromisoformat(match[1])
        except ValueError:
            continue
        yield path, day, "daily" if match[2] in (None, "retry") else match[2]


def _daily_target(folder, today):
    # A repaired snapshot gets a fresh id. Never redirect an old restore
    # request to different data, including after a process restart.
    return max(
        (p for p, day, kind in _entries(folder) if kind == "daily" and day == today),
        key=lambda p: (p.stat().st_mtime_ns, p.name),
        default=folder / f"study-{today}.sqlite",
    )


def _quarantine(path, signature, reason):
    folder = path.parent / "quarantine"
    if folder.is_symlink() or folder.resolve() != folder:
        raise ValueError("Invalid recovery directory")
    # Store only a redacted failure class alongside the original bytes.
    # No recovery file participates in rotation or in snapshot_restore.
    destination = folder / f"{reason}-{secrets.token_hex(8)}"
    folder.mkdir(mode=0o700, exist_ok=True)
    destination.mkdir(mode=0o700)
    if path.is_symlink() or path.resolve() != path or _signature(path) != signature:
        raise ValueError("Checkpoint changed during verification")
    path.rename(destination / path.name)
    _log.warning("Damaged backup preserved in backups/quarantine (%s)", reason)


def _describe(path, day, kind):
    stat = path.stat()
    return dict(
        snapshot_id=path.stem.removeprefix("study-"),
        day=day.isoformat(),
        kind=kind,
        bytes=stat.st_size,
        created_at=datetime.fromtimestamp(stat.st_mtime, UTC).isoformat(),
    )


def _open_snapshot(path):
    if path.is_symlink() or path.resolve() != path or not path.is_file():
        raise ValueError("Invalid checkpoint")
    # A checkpoint is self-contained, never replay foreign WAL or journal files.
    src = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        src.row_factory = sqlite3.Row
        src.execute("PRAGMA trusted_schema=OFF")
        src.execute("PRAGMA query_only=ON")
        return src
    except Exception:
        src.close()
        raise


def _signature(path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _verify(path):
    with closing(_open_snapshot(path)) as src:
        if (
            not src.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='courses'"
            ).fetchone()
            or src.execute("PRAGMA quick_check").fetchone()[0] != "ok"
        ):
            raise ValueError("Invalid daily backup")


def _publish(db, target, *, defer_day=None):
    if db.in_transaction:
        raise ValueError("Backup requires a free connection")
    with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        staging = Path(tmp.name)
    try:
        with closing(sqlite3.connect(staging)) as dest:
            db.backup(dest)
            dest.execute("PRAGMA journal_mode=DELETE")
            checked = _signature(staging) if defer_day else None
            if dest.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Invalid checkpoint")
        try:
            if os.name == "nt":
                staging.rename(target)
            else:
                os.link(staging, target)
        except FileExistsError:
            # Another process published the same day's snapshot first.
            if not target.is_file() or target.is_symlink():
                raise
        else:
            # Only our own checked file may be reopened asynchronously.
            # A concurrent winner or replacement must be verified here.
            if (checked and checked[1] and not target.is_symlink()
                    and _signature(target) == checked and date.today() == defer_day):
                return True
        # Verify the actual published path, including the concurrent winner.
        _verify(target)
        return False
    finally:
        staging.unlink(missing_ok=True)


def abandon_check(data, pending):
    """Let the next connection retry if the worker never obtained its handle."""
    with _locks[hash(data) % len(_locks)]:
        if _states.get(data) is pending:
            _states.pop(data)


def _remember(data, state):
    if data not in _states and len(_states) >= 512:
        for key, value in list(_states.items()):
            if not value.get("checking"):
                _states.pop(key, None)
                break
    _states[data] = state


def daily_backup(db, data, today, *, force=False, defer=None, pending=None):
    """Fail visibly and retry later, without blocking study on a disk error."""
    data = Path(data).resolve()
    lock = _locks[hash(data) % len(_locks)]
    # If today's file is missing, no concurrent opener may publish a study
    # write ahead of the first recovery point. During background verification
    # due() is false, so ordinary readers don't need to take this lock at all.
    with lock:
        if pending is not None:
            if _states.get(data) is not pending:
                return False
        elif not force and not due(data, today):
            state = _states[data]
            return state["error_code"] is None and not state.get("checking")
        now = datetime.now(UTC)
        error = None
        signature = None
        try:
            if db.in_transaction:
                raise ValueError("Backup requires a free connection")
            folder = _folder(data)
            target = _daily_target(folder, today)
            can_defer = defer is not None and not force and pending is None and today == date.today()
            if not target.exists():
                if pending is not None:
                    raise ValueError("Missing daily backup")
                # Keep first-run setup synchronous for an empty library. For
                # existing courses, finish the copy and check before opening.
                defer_day = (
                    today if can_defer and db.execute("SELECT 1 FROM courses LIMIT 1").fetchone()
                    else None
                )
                queued = _publish(db, target, defer_day=defer_day)
            elif can_defer and not target.is_symlink() and target.is_file():
                queued = True
            else:
                queued = False
                before = _signature(target)
                try:
                    _verify(target)
                    if _signature(target) != before:
                        raise ValueError("Checkpoint changed during verification")
                except (ValueError, sqlite3.DatabaseError) as exc:
                    # An automatic check must not move user files. Reserve
                    # quarantine for an explicit retry and a damaged archive.
                    if not force or isinstance(exc, sqlite3.OperationalError):
                        raise
                    _quarantine(target, before, type(exc).__name__)
                if force:
                    target = folder / f"study-{today}-retry-{secrets.token_hex(8)}.sqlite"
                    _publish(db, target)
            if queued:
                state = dict(
                    day=today, checking=True, error_code=None,
                    last_attempt_at=now.isoformat(), retry=float("inf"),
                )
                _remember(data, state)
                defer(state)
                return False
            signature = _signature(target)
            for path, day, _ in _entries(folder):
                if day <= today - RETENTION:
                    path.unlink(missing_ok=True)
            if db.execute(
                "SELECT 1 FROM course_trash WHERE expires_at<=? LIMIT 1",
                (now.isoformat(),),
            ).fetchone():
                with db:
                    db.execute(
                        "DELETE FROM course_trash WHERE expires_at<=?",
                        (now.isoformat(),),
                    )
        except Exception as exc:
            error = type(exc).__name__
            _log.warning(
                "NaiWa Coach daily backup failed (%s). Retrying in 60s.", error,
                extra={"stage": "daily_backup", "failure": error},
            )
        _remember(data, dict(
            day=today,
            last_attempt_at=now.isoformat(),
            signature=signature,
            error_code=error,
            retry=monotonic() + 60 if error else float("inf"),
        ))
        return error is None


def refresh_after_writes(db, data, today):
    """Keep the original daily ID immutable and bound extra copies to two per day."""
    data = Path(data).resolve()
    with _locks[hash(data) % len(_locks)]:
        state = _states.get(data)
        if (not state or state["day"] != today or state.get("checking")
                or state.get("error_code") or db.in_transaction):
            return
        try:
            folder = _folder(data)
            target = _daily_target(folder, today)
            if _signature(target) != state["signature"]:
                raise ValueError("Daily snapshot changed")
            count = sum(day == today and kind == "daily" for _, day, kind in _entries(folder))
            if count >= 3:
                return
            # Indexed high-water marks, independent of WAL file size and mtime.
            query = """SELECT (SELECT count(*) FROM courses), (SELECT max(id) FROM pages),
                       (SELECT max(id) FROM attempts), (SELECT max(id) FROM review_logs)"""
            current = tuple(db.execute(query).fetchone())
            # Creating an empty course must not use the first-import slot.
            if not current[0] or not any(current[1:]):
                return
            with closing(_open_snapshot(target)) as snapshot:
                saved = tuple(snapshot.execute(query).fetchone())
            if current == saved:
                return
            first = any(not old and new for old, new in zip(saved, current))
            age = datetime.now(UTC).timestamp() - target.stat().st_mtime
            if not first and age < 4 * 3600:
                return
            fresh = folder / f"study-{today}-retry-{secrets.token_hex(8)}.sqlite"
            _publish(db, fresh)
            state.update(signature=_signature(fresh), last_attempt_at=datetime.now(UTC).isoformat())
        except (OSError, sqlite3.Error, ValueError) as exc:
            error = type(exc).__name__
            state.update(error_code=error, retry=monotonic() + 60)
            _log.warning("Snapshot refresh failed (%s)", error,
                         extra={"stage": "backup_refresh", "failure": error})


def _list(data, today):
    return sorted(
        (
            _describe(path, day, kind)
            for path, day, kind in _entries(_folder(data))
            if today - RETENTION < day <= today
        ),
        key=lambda row: row["created_at"],
        reverse=True,
    )


def health(data, today=None):
    data = Path(data).resolve()
    today = today or date.today()
    state = _states.get(data, {})
    checking = state.get("checking", False)
    error = state.get("error_code")
    try:
        items = _list(data, today)
    except (OSError, ValueError) as exc:
        items = []
        error = error or type(exc).__name__
    daily = [row for row in items if row["kind"] == "daily" and row["bytes"] > 0]
    if not error and not checking:
        try:
            target = _daily_target(data / "backups", today)
            if not any(row["day"] == today.isoformat() for row in daily):
                error = "missing_daily"
            elif state.get("signature") != _signature(target):
                _verify(target)
        except (OSError, sqlite3.Error, ValueError):
            error = "invalid_daily"
        if error and state and _states.get(data) is state:
            _states[data] = dict(state, error_code=error, retry=monotonic())
    return dict(
        healthy=not error and not checking,
        checking=checking,
        error_code=error,
        retention_days=RETENTION.days,
        last_attempt_at=state.get("last_attempt_at"),
        latest_daily=max((item["day"] for item in daily), default=None),
        snapshots=items,
    )


def _checkpoint(db, data, kind):
    day = date.today()
    target = _folder(data) / f"study-{day}-{kind}-{secrets.token_hex(8)}.sqlite"
    _publish(db, target)
    return _describe(target, day, kind)


def undo_checkpoint(db, data):
    """Copy the committed library while the restoring writer holds its reservation."""
    if not db.in_transaction:
        raise ValueError("Missing restore transaction")
    data = Path(data).resolve()
    # SQLite's backup API needs a separate reader during BEGIN IMMEDIATE.
    live = (data / "study.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(live, uri=True)) as reader:
        return _checkpoint(reader, data, "undo")["snapshot_id"]


def _restore(db, data, snapshot_id):
    from . import snapshots

    # Bind the selection to the local inventory. Never interpret a client path.
    today = date.today()
    selected = next(
        (
            path
            for path, day, _ in _entries(_folder(data))
            if today - RETENTION < day <= today and path.stem[6:] == snapshot_id
        ),
        None,
    )
    if selected is None:
        raise LookupError("Unknown or expired snapshot")
    db.execute("BEGIN IMMEDIATE")
    snapshots._check_scope(db, None)
    try:
        with closing(_open_snapshot(selected)) as src:
            if not src.execute(
                "SELECT 1 FROM sqlite_master WHERE name='courses' AND type='table'"
            ).fetchone():
                raise ValueError("Invalid snapshot")
            undo = undo_checkpoint(db, data)
            # Only copy known rows, in one transaction. Existing readers and pool
            # handles keep the same database file and see the commit atomically.
            result = snapshots._replace(src, db, None, None, True, False)
    except sqlite3.Error as exc:
        raise ValueError("Unable to restore snapshot") from exc
    return result | dict(snapshot_id=snapshot_id, undo_snapshot_id=undo)


def dispatch(db, data, action, args):
    data = Path(data).resolve()
    if action == "snapshot_restore":
        if args.get("confirm") is not True:
            raise ValueError("Explicit confirmation required")
        return _restore(db, data, args["snapshot_id"])
    if action == "snapshot_create":
        return dict(ok=True, snapshot=_checkpoint(db, data, "manual"))
    if action == "backup_health" and args.get("retry") is True:
        daily_backup(db, data, date.today(), force=True)
    return health(data)
