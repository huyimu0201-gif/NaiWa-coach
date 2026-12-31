"""Per-worker correlation and the cancellation/commit linearization point."""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import json
from pathlib import Path
from queue import Queue, Full
from threading import Thread, get_native_id
import time


@dataclass
class Operation:
    operation_id: str
    path: Path
    started: float
    commit: object
    progress: object
    receipt: dict | None = None
    signature: str = ""
    live_lesson: bool = False


_current = ContextVar("operation", default=None)
_records = Queue(maxsize=4096)


def _write():
    while True:
        path, record = _records.get()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists() and path.stat().st_size > 4 * 1024 * 1024:
                path.replace(path.with_suffix(".previous.jsonl"))
            with path.open("a", encoding="utf-8") as stream:
                print(json.dumps(record, separators=(",", ":")), file=stream)
        except OSError:
            pass  # Diagnostics must never change publication or cancellation.
        finally:
            _records.task_done()


def trace(stage, **metrics):
    op = _current.get()
    if op:
        emit(op, stage, **metrics)


def emit(op, stage, **metrics):
    if op:
        record = dict(operation_id=op.operation_id, stage=stage,
                      timestamp_ns=time.time_ns(), thread=get_native_id(),
                      elapsed_ms=round(1000 * (time.monotonic() - op.started), 3))
        record.update({k: v for k, v in metrics.items() if type(v) in (float, int)})
        try:
            _records.put_nowait((op.path, record))
        except Full:
            pass


@contextmanager
def running(operation):
    token = _current.set(operation)
    try:
        trace("accepted")
        yield
    finally:
        _current.reset(token)


def progress(stage, current, total, file, **metrics):
    if op := _current.get():
        op.progress(stage, current, total, file, **metrics)


def lesson_stage(stage):
    op = current()
    if op and op.live_lesson:
        trace(stage)
        op.progress(stage, 0, 0, "")


def current():
    return _current.get()


def begin_commit():
    """Called after validation, immediately before the definitive write commits."""
    if op := _current.get():
        op.commit()
        trace("committing")


def publish_index(db, course, result):
    """Store the non-content receipt in the same transaction as the new outline."""
    import secrets

    if not db.in_transaction:
        raise RuntimeError("Missing publication transaction")
    op = current()
    if op:
        begin_commit()
        if result.get("published", True):
            result["published_version"] = secrets.token_hex(16)
        receipt = {"index": {key: result[key] for key in (
            "mode", "published", "published_version", "concepts", "pages", "id_map",
            "paused", "batches", "new_batches", "reused_batches", "undo_id", "pending_ids"
        ) if key in result}}
        db.execute(
            "INSERT INTO index_receipts(operation_id,course,signature,result) VALUES(?,?,?,?)",
            (op.operation_id, course, op.signature, json.dumps(receipt)),
        )
    db.commit()
    if op:
        op.receipt = receipt
        trace("published" if "published_version" in result else "retained")


Thread(target=_write, name="job-telemetry", daemon=True).start()
