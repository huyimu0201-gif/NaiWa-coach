import gzip
import sqlite3
from . import classroom, index_scope, operations, runtime_log
import hashlib
import json
import logging
import select
from ssl import SSLEOFError
import time
from datetime import date
import secrets
import re
from collections import OrderedDict
from contextlib import closing, contextmanager, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, parse_qs
from . import course_package, digest, manual, mobile, time_machine
from .lan import Pairing, TLSRequired
from .local_tools import McpCheck
from . import material_uploads
from threading import Thread, Event, Condition
from dataclasses import dataclass, field
from . import exam_kit, exports, media, mock_exam, snapshots, sprint
from .db import ConnectionPool, connect
from . import pdf_anchors
from .providers import RouteChanged, job_status
from .service import INDEX_TASKS, REUSE_ONLY_READS, DraftError, anki_package, handle, model, run_index
from .verification import ConsumedCheck, StaleCheck

STATIC = Path(__file__).with_name("static")
READ_ROUTES = {
    "/api/providers/presets": "provider_presets",
    "/api/backups/health": "backup_health",
    "/api/backups/snapshots": "snapshot_list",
    "/api/course/trash": "course_trash",
}
WRITE_ROUTES = {
    "/api/providers/identify": "provider_presets",
    "/api/providers/configure": "configure_provider",
    "/api/course/material-health": "material_health",
    "/api/course/erratum": "course_erratum",
    "/api/verification/start": "verification_start",
    "/api/verification/submit": "verification_submit",
    "/api/verification/blind": "blind_test",
    "/api/lessons/skip": "lesson_skip",
    "/api/remediation": "remediation_queue",
    "/api/errors/profile": "error_profile",
    "/api/errors/correct": "correct_error",
    "/api/study-cards": "study_cards",
    "/api/course/file-tier": "file_tier",
    "/api/course/status": "course_status",
    "/api/course/evergreen": "evergreen",
    "/api/course/rename": "course_rename",
    "/api/course/delete": "course_delete",
    "/api/course/undo": "course_undo",
    "/api/backups/create": "snapshot_create",
    "/api/backups/restore": "snapshot_restore",
}
TYPES = {
    ".webmanifest": "application/manifest+json",
    ".js": "text/javascript",
    ".txt": "text/plain",
    ".css": "text/css",
    ".html": "text/html",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


class JobsBusy(Exception):
    pass


@dataclass
class Job:
    course: str = ""
    task: str = ""
    exam_id: int | None = None
    session_id: int | None = None
    stop: Event = field(default_factory=Event)
    chunks: list = field(default_factory=list)
    blocks: list = field(default_factory=list)
    result: dict | None = None
    indexing: bool = False
    paused: bool = False
    pause_requested: bool = False
    progress: dict | None = None
    offset: int = 0
    listeners: int = 0
    operation_id: str = ""
    aliases: set[str] = field(default_factory=set)
    modern: bool = False
    signature: str = ""
    phase: str = "accepted"
    started: float = field(default_factory=time.monotonic)
    revision: int = 0
    operation: operations.Operation | None = None
    after_operation_id: str | None = None

    @property
    def cursor(self):
        return self.offset + len(self.chunks)

    def append(self, chunk):
        # Keep a short replay tail plus lossless text blocks. Never log prose.
        if len(self.chunks) >= 128:
            text = "".join(c for c in self.chunks[:64] if isinstance(c, str))
            if text:
                self.blocks.append(text)
            del self.chunks[:64]
            self.offset += 64
        self.chunks.append(chunk)

    def read(self, cursor):
        reset = cursor < self.offset or cursor > self.cursor
        return (tuple(self.blocks) if reset else (), self.chunks[0 if reset else cursor-self.offset:], reset)

    def state(self):
        phase = self.phase
        if not self.modern:
            if phase == "cancelled":
                return dict(state="cancelled")
            if phase in ("completed", "failed"):
                return dict(state="done", result=self.result)
            if phase in ("accepted", "committing"):
                phase = "running"
            if self.paused:
                phase = "paused"
            elif self.pause_requested:
                phase = "pause_requested"
        status = dict(state=phase, result=self.result)
        if self.modern:
            status.update(operation_id=self.operation_id, cursor=self.cursor,
                          paused=self.paused, pause_requested=self.pause_requested)
            if self.after_operation_id and self.phase == "accepted":
                status["after_operation_id"] = self.after_operation_id
        if self.progress:
            status["progress"] = self.progress
        return status


class Jobs:
    MAX_JOBS = 64
    MAX_ALIASES = 64
    MAX_EXPIRED = 4096
    MAX_WITHDRAWN = 1024

    def __init__(self, data, pool=None):
        from .desktop import _profile

        self.data = data
        self.pool = pool
        self.table = {}
        self.lock = Condition()
        self.ids = {}
        self.expired = OrderedDict()
        self.withdrawn = {}
        self.maintenance = set()
        self.requests = 0
        self.log_path = _profile(Path(data)) / "job-events.jsonl"

    def _retire(self, key):
        """Keep recent retries from starting work again after losing their stream."""
        job = self.table.pop(key, None)
        if job is None:
            return
        for op in (*job.aliases, job.operation_id):
            self.ids.pop(op, None)
            self.expired[op] = None
        while len(self.expired) > self.MAX_EXPIRED:
            self.expired.popitem(last=False)

    @contextmanager
    def request(self):
        """Prevent full restore from interleaving with ordinary service writes."""
        with self.lock:
            if None in self.maintenance:
                raise JobsBusy
            self.requests += 1
        try:
            yield
        finally:
            with self.lock:
                self.requests -= 1

    @contextmanager
    def exclusive(self, *courses):
        scope = set(courses) or {None}
        with self.lock:
            if None in self.maintenance or self.maintenance & scope or (
                None in scope and (self.maintenance or self.requests)
            ):
                raise JobsBusy
            related = [k for k, j in self.table.items() if None in scope or j.course in scope]
            if any(self.table[k].result is None for k in related):
                raise JobsBusy
            self.maintenance.update(scope)
        try:
            yield
            with self.lock:
                for key in related:
                    self._retire(key)
        finally:
            with self.lock:
                self.maintenance.difference_update(scope)

    def check(self, job, *, lookup=False):
        if job.course:
            with self.pool.lease() if self.pool else closing(connect(self.data)) as db:
                if job.task == "mock_create" and job.result and job.result.get("locked"):
                    return sprint.guard(db, job.course, "mock_get", job.result)
                sprint.guard(db, job.course, job.task, dict(exam_id=job.exam_id))
                if lookup and job.modern and job.indexing:
                    prior = db.execute(
                        "SELECT course,signature,result FROM index_receipts WHERE operation_id=?",
                        (job.operation_id,),
                    ).fetchone()
                    if prior:
                        if prior["course"] != job.course or prior["signature"] != job.signature:
                            raise ValueError("Operation parameters changed")
                        return json.loads(prior["result"])

    @staticmethod
    def _id(value):
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,96}", value):
            raise ValueError("Invalid operation_id")
        return value

    def start(self, params):
        params = dict(params)
        modern = "operation_id" in params
        operation_id = self._id(params.pop("operation_id", secrets.token_hex(16)))
        signature = hashlib.sha256(json.dumps(params, sort_keys=True, default=str).encode()).hexdigest()
        key = secrets.token_hex(16)
        job = Job(
            indexing=params.get("task") in INDEX_TASKS,
            course=params.get("course", ""),
            task=params["task"],
            exam_id=params.get("exam_id"),
            session_id=params.get("session_id"),
            operation_id=operation_id, signature=signature, modern=modern,
        )
        persisted = self.check(job, lookup=True)
        if job.task == "logic_canvas_generate":
            from . import logic_canvas

            if not modern or not job.course:
                raise ValueError("Missing canvas course or operation_id")
            logic_canvas.route(self.data, params)
        after = params.pop("after_operation_id", None)
        predecessor = None
        if after is not None:
            if (not modern or job.task != "tutor_live" or params.get("intent") != "ask"
                    or type(job.session_id) is not int or not params.get("scope_id")
                    or not params.get("check_id") or not (params.get("offline") or params.get("route_token"))):
                raise ValueError("Only scoped follow-up questions can queue")
            job.after_operation_id = self._id(after)

        def receipt(k, j):
            if modern:
                return dict(job=k, operation_id=j.operation_id, state=j.phase)
            return dict(job=k)

        with self.lock:
            if None in self.maintenance or job.course in self.maintenance:
                raise JobsBusy
            prior = self.ids.get(operation_id)
            if prior in self.table:
                if self.table[prior].signature != signature:
                    raise ValueError("Operation parameters changed")
                return receipt(prior, self.table[prior])
            if persisted is None and (prior or operation_id in self.expired):
                raise LookupError("Operation receipt expired")
            withdrawn = self.withdrawn.get(operation_id, 0) > time.monotonic()
            if after and not withdrawn:
                predecessor = self.table.get(self.ids.get(after))
                if (not predecessor or predecessor.operation_id != after or predecessor.task != job.task
                        or predecessor.course != job.course or predecessor.session_id != job.session_id):
                    raise ValueError("Unknown preceding question")
            # Insertion under this lock, not the clock sampled before database
            # checks, defines the tail. A cancelled or failed send can be retried.
            tail = None
            for prior, existing in self.table.items():
                if withdrawn or persisted is not None:
                    break
                if existing.stop.is_set() or existing.course != job.course:
                    continue
                # The idempotent receipt was handled above. Two independent
                # generations could otherwise publish to the same course out of order.
                if job.task == existing.task == "logic_canvas_generate" and existing.result is None:
                    raise JobsBusy
                if job.task == "index" and existing.result is None and signature == existing.signature:
                    if modern:
                        # Never evict an accepted alias while its owner is live.
                        if len(existing.aliases) >= self.MAX_ALIASES:
                            raise JobsBusy
                        existing.aliases.add(operation_id)
                        self.ids[operation_id] = prior
                    return receipt(prior, existing)
                if job.task == existing.task == "tutor_live" and existing.session_id == job.session_id:
                    if not predecessor and existing.result is None:
                        raise ValueError("A lesson turn is already running")
                    if existing.result is None or existing.phase == "completed":
                        tail = existing
            if predecessor and predecessor is not tail:
                raise ValueError("Refresh stale queued question")
            if len(self.table) >= self.MAX_JOBS:
                stale = next((k for k, v in self.table.items() if v.result is not None and not v.listeners), None)
                if stale is None:
                    raise JobsBusy
                self._retire(stale)
            self.expired.pop(operation_id, None)
            self.withdrawn.pop(operation_id, None)
            self.table[key] = job
            self.ids[operation_id] = key
            if persisted is not None:
                job.phase, job.result = "completed", persisted
                return receipt(key, job)
            if withdrawn:
                job.phase = "cancelled"
                job.stop.set()
                job.result = dict(cancelled=True)
                return receipt(key, job)
            accepted = receipt(key, job)

        sent_text = False

        def publish(chunk):
            nonlocal sent_text
            with self.lock:
                if not job.stop.is_set() and job.result is None:
                    if not sent_text and isinstance(chunk, str) and chunk.strip():
                        sent_text = True
                        operations.trace("first_delta", length=len(chunk))
                        operations.lesson_stage("receiving")
                    job.append(chunk)
                    self.lock.notify_all()

        last_update = 0.0

        def checkpoint(stage, current, total, file, **metrics):
            nonlocal last_update
            with self.lock:
                previous = job.progress
                changed = not previous or previous["stage"] != stage
                finished = total and current == total and (changed or previous["current"] != current)
                if changed and job.indexing and stage in ("scan", "map", "reduce", "publish"):
                    operations.trace("index_" + stage, total=total)
                job.progress = dict(stage=stage, current=current, total=total, file=file, **metrics)
                if job.pause_requested and job.phase == "running":
                    job.paused = True
                # Keep polling exact, but do not queue a DOM update, JSON frame
                # and permission lookup for every page in a fast local batch.
                now = time.monotonic()
                if (not job.indexing or changed or job.paused or stage not in ("scan", "map", "reduce")
                        or finished or now - last_update >= 0.1):
                    job.append(job.state())
                    last_update = now
                    self.lock.notify_all()
                self.lock.wait_for(lambda: not job.paused or job.stop.is_set())
                if job.stop.is_set():
                    raise ValueError("Cancelled")

        def committing():
            with self.lock:
                if job.stop.is_set():
                    raise ValueError("Cancelled")
                if job.phase != "running":
                    raise RuntimeError("Duplicate publication")
                job.phase = "committing"
                job.pause_requested = False
                job.revision += 1
                self.lock.notify_all()

        def work():
            operation = operations.Operation(
                operation_id, self.log_path, job.started, committing, checkpoint, signature=signature,
                live_lesson=modern and job.task == "tutor_live" and not params.get("offline"),
            )
            job.operation = operation
            with operations.running(operation):
                token = job_status.set(publish)
                try:
                    with self.lock:
                        if predecessor:
                            self.lock.wait_for(lambda: predecessor.result is not None
                                               or predecessor.stop.is_set() or job.stop.is_set())
                        if job.stop.is_set():
                            raise ValueError("Cancelled")
                        if predecessor and predecessor.stop.is_set():
                            raise ValueError("Refresh stale queued question")
                        job.phase = "running"
                        if predecessor:
                            job.revision += 1
                            self.lock.notify_all()
                    if predecessor:
                        prior = predecessor.result
                        if (predecessor.phase != "completed" or not prior.get("turns")
                                or prior.get("keep_draft") or prior.get("scope_id") != params["scope_id"]
                                or prior["live"]["check"]["check_id"] != params["check_id"]):
                            raise ValueError("Refresh stale queued question")
                        params["last_turn_id"] = prior["turns"][-1]["id"]
                    operations.trace("running")
                    operations.lesson_stage("preparing")
                    if job.indexing:
                        result = run_index(self.data, progress=checkpoint, cancel=job.stop, **params)
                    else:
                        result = model(self.data, cancel=job.stop, on_delta=publish, **params)
                        if isinstance(result, dict) and "prompt" in result and "turns" not in result:
                            prompt = result.pop("prompt")
                            if result.get("text") == prompt:
                                result["text"] = ""
                                result["warning"] = result.get("warning") or "离线模式，未调用模型。"
                except sprint.ExamLocked as exc:
                    result = dict(error="exam_locked", locked=True, exam=exc.lock)
                except Exception as exc:
                    runtime_log.failure("index" if job.indexing else "job", exc)
                    message = str(exc).lower()
                    if isinstance(exc, index_scope.Changed):
                        result = dict(code="index_preview_required", error="分章资料或模型已变化，请重新预览并确认。")
                    elif job.task == "cheatsheet" and isinstance(exc, RouteChanged):
                        result = dict(code="cheatsheet_preview_required", error="课程资料或模型已变化，请重新预览。")
                    elif job.task == "logic_canvas_generate" and isinstance(exc, RouteChanged):
                        result = dict(code="route_changed", error="老师服务或模型已变化，请重新确认。")
                    elif isinstance(exc, StaleCheck) or any(k in message for k in ("stale", "refresh", "changed")):
                        result = dict(code="stale_check", error="题源或学习进度已改变，请刷新后重试。")
                    elif isinstance(exc, sqlite3.OperationalError) and ("locked" in message or "busy" in message):
                        result = dict(code="database_busy", error="本地资料库正忙，请稍后重试。")
                    elif isinstance(exc, TimeoutError) or getattr(exc, "code", "") in ("timeout", "queue_timeout"):
                        result = dict(code=getattr(exc, "code", "timeout"), error="等待服务超时，请重试。")
                    else:
                        result = dict(error="Task unavailable. Check study step or provider.")
                finally:
                    job_status.reset(token)
                with self.lock:
                    if operation.receipt is not None and isinstance(result, dict) and result.get("error"):
                        result = operation.receipt
                    if job.stop.is_set() and job.phase != "committing":
                        job.phase, job.result = "cancelled", dict(cancelled=True)
                    else:
                        job.result = result if result is not None else dict(error="No job result")
                        job.phase = "failed" if isinstance(job.result, dict) and job.result.get("error") else "completed"
                    job.paused = job.pause_requested = False
                    self.lock.notify_all()
                operations.trace(job.phase)

        Thread(target=work, daemon=True, name=f"job-{operation_id[:12]}").start()
        return accepted

    def active(self, params):
        live = params.get("task") == "tutor_live"
        canvas = params.get("task") == "logic_canvas_generate"
        with self.lock:
            pending = [
                (key, job) for key, job in self.table.items()
                if job.result is None and not job.stop.is_set() and (
                    (not live and not canvas and job.indexing)
                    or (canvas and job.task == "logic_canvas_generate" and job.course == params.get("course"))
                    or (live and job.task == "tutor_live" and job.course == params.get("course")
                        and job.session_id == params.get("session_id"))
                )
            ]
        visible = []
        unchanged = None
        # Older clients reuse their start payload here, including last_turn_id.
        if live and {"last_turn_id", "check_id", "scope_id"} <= params.keys():
            from . import study_cards

            course = params.get("course")
            sid, last = params.get("session_id"), params["last_turn_id"]
            check_id = params.get("check_id")
            if type(sid) is not int or type(last) is not int or not isinstance(check_id, str):
                raise ValueError("Invalid lesson cursor")
            with self.pool.lease() if self.pool else closing(connect(self.data)) as db, db:
                db.execute("BEGIN")
                sprint.guard(db, course, "tutor_state", params)
                study_cards.check_scope(db, course, params)
                unchanged = bool(db.execute(
                    """SELECT 1 FROM tutor_sessions t JOIN concepts c ON c.id=t.concept_id
                       WHERE t.id=? AND t.course=? AND c.course=t.course AND c.active
                         AND (SELECT max(id) FROM tutor_turns WHERE session_id=t.id)=?
                         AND json_extract(t.lesson_json,'$.checks['||(t.current_step-1)||'].check_id')=?""",
                    (sid, course, last, check_id),
                ).fetchone())
        for key, job in pending:
            try:
                self.check(job)
            except (sprint.ExamLocked, ValueError):
                continue
            entry = dict(job=key, task=job.task, course=job.course)
            if job.modern:
                entry.update(operation_id=job.operation_id, state=job.phase)
                if job.after_operation_id and job.phase == "accepted":
                    entry["after_operation_id"] = job.after_operation_id
            visible.append(entry)
        if unchanged is not None and not visible:
            return dict(jobs=[], unchanged=unchanged)
        return dict(jobs=visible)

    def poll(self, key, cancel, action="poll", *, operation_id=None, cursor=None):
        with self.lock:
            if operation_id is not None:
                operation_id = self._id(operation_id)
                match = self.ids.get(operation_id)
                if key and key != match:
                    raise ValueError("Operation mismatch")
                key = match
                if operation_id in self.expired:
                    raise KeyError(operation_id)
                if cancel and not key:
                    now = time.monotonic()
                    self.withdrawn = {k: t for k, t in self.withdrawn.items() if t > now}
                    if operation_id not in self.withdrawn and len(self.withdrawn) >= self.MAX_WITHDRAWN:
                        raise JobsBusy
                    self.withdrawn[operation_id] = now + 300
                    return dict(operation_id=operation_id, state="cancel_requested")
            job = self.table[key]
            if cancel and operation_id and operation_id != job.operation_id:
                # A coalesced start has no independent work to withdraw. Its
                # pending ticket must never stop the original owner's job.
                return dict(job=key, operation_id=job.operation_id, state=job.phase, shared=True)
            if cancel and job.result is None:
                if job.phase != "committing":
                    job.phase = "cancel_requested"
                    job.stop.set()
                    job.chunks.clear()
                    job.blocks.clear()
                    job.pause_requested = job.paused = False
                    self.lock.notify_all()
                operations.emit(job.operation, "cancel_receipt", committing=int(job.phase == "committing"))
                return job.state()
        self.check(job)
        with self.lock:
            if action in ("pause", "resume"):
                if not job.indexing:
                    raise ValueError("Not an index job")
                if job.phase in ("accepted", "running"):
                    job.pause_requested = action == "pause"
                    if not job.pause_requested:
                        job.paused = False
                    job.append(job.state())
                    self.lock.notify_all()
            status = job.state()
            if job.modern:
                status["job"] = key
            if cursor is None or not job.modern or job.stop.is_set():
                return status
            prefix, tail, reset = job.read(_cursor(cursor))
        text = "".join(prefix) + "".join(c for c in tail if isinstance(c, str))
        if text or reset:
            status.update(delta=text, snapshot=reset)
        return status

    def detach(self, job):
        with self.lock:
            job.listeners = max(0, job.listeners - 1)

    def events(self, job, named=False, disconnected=None, cursor=0):
        pos = _cursor(cursor)
        if named:
            with self.lock:
                initial = dict(state="running", stage="start")
                if job.modern:
                    initial.update(operation_id=job.operation_id, cursor=pos)
                    if job.after_operation_id and job.phase == "accepted":
                        initial.update(state="accepted", after_operation_id=job.after_operation_id)
            yield initial
        heartbeat = time.monotonic() + 10
        revision = 0
        while True:
            with self.lock:
                ready = self.lock.wait_for(
                    lambda pos=pos, revision=revision: job.cursor != pos or job.result is not None
                    or (job.modern and job.revision != revision),
                    0.15 if disconnected else 10,
                )
                prefix, chunks, reset = job.read(pos)
                pos, revision = job.cursor, job.revision
                state = job.state()
                done = job.result is not None
            if disconnected and disconnected():
                return
            if not ready and time.monotonic() < heartbeat:
                continue
            heartbeat = time.monotonic() + 10
            if job.stop.is_set():
                if done:
                    yield state
                    return
                continue
            try:
                self.check(job)
            except sprint.ExamLocked:
                yield dict(state="failed", result=dict(error="exam_locked"))
                return
            if reset and not job.indexing:
                text = "".join(prefix) + "".join(c for c in chunks if isinstance(c, str))
                yield dict(delta=text, snapshot=True, cursor=pos)
            else:
                i = 0
                while i < len(chunks) and not job.stop.is_set():
                    chunk = chunks[i]
                    i += 1
                    if isinstance(chunk, dict):
                        if named or job.indexing:
                            yield dict(chunk, cursor=pos-len(chunks)+i) if job.modern else chunk
                    elif job.modern:
                        start = i - 1
                        while i < len(chunks) and isinstance(chunks[i], str):
                            i += 1
                        yield dict(delta="".join(chunks[start:i]), cursor=pos-len(chunks)+i)
                    else:
                        width = 32 if named and job.task != "tutor_live" else max(1, len(chunk))
                        for start in range(0, len(chunk), width):
                            yield dict(delta=chunk[start:start + width])
            if done or not chunks:
                yield state
            if done:
                return


def _cursor(value):
    if type(value) is not int or value < 0:
        raise ValueError("Invalid cursor")
    return value


def accepts_gzip(value):
    encodings = {}
    for item in value.lower().split(","):
        coding, _, options = item.strip().partition(";")
        try:
            encodings[coding.strip()] = (
                float(options.strip().removeprefix("q=")) if options else 1
            )
        except ValueError:
            encodings[coding.strip()] = 0
    return 0 < encodings.get("gzip", encodings.get("*", 0)) <= 1


class ConditionalRead:
    """A ticket for one authorized read, including its negotiated encoding."""

    def __init__(self, headers):
        self.gzip = accepts_gzip(headers.get("Accept-Encoding", ""))
        self.validators = {s.strip().removeprefix("W/") for s in headers.get("If-None-Match", "").split(",")}
        self.tags = None
        self.cached = None

    def matches(self, tag):
        return tag in self.validators or "*" in self.validators

    def __call__(self, tags):
        self.tags = tags
        previous = tags.get(self.gzip)
        if previous and self.matches(previous[0]):
            self.cached = previous
            return True
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = "NaiWa-Coach"
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 20

    def log_message(self, *args):
        pass

    def handle_one_request(self):
        # Offline switches can reset an idle browser preconnect/keep-alive.
        # Only ignore a reset before the next HTTP request has even arrived.
        self.raw_requestline = b""
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, SSLEOFError):
            if self.raw_requestline:
                raise
            self.close_connection = True

    def send(
        self,
        obj,
        status=200,
        mime="application/json",
        *,
        kit=False,
        conditional=False,
        cookie=None,
        validation=None,
    ):
        body = (
            b"" if validation and validation.cached else
            obj
            if isinstance(obj, bytes)
            else json.dumps(obj, ensure_ascii=False).encode()
        )
        asset = (
            self.path.startswith("/assets/") and status == 200 and self.command == "GET"
        )
        conditional = conditional and status == 200
        compress = len(body) > 1024 and accepts_gzip(
            self.headers.get("Accept-Encoding", "")
        )
        if compress:
            body = gzip.compress(body, compresslevel=3, mtime=0)
        if conditional:
            validation = validation or ConditionalRead(self.headers)
            if validation.cached:
                tag, compress = validation.cached
            else:
                tag = '"' + hashlib.sha256(body).hexdigest() + '"'
                # The live exam countdown changes even without a write.
                if validation.tags is not None and not obj.get("active_exam"):
                    validation.tags[validation.gzip] = tag, compress
            if validation.matches(tag):
                status = 304
        self.send_response(status)
        if cookie:
            self.send_header(
                "Set-Cookie",
                f"cram_mobile={cookie}; HttpOnly; SameSite=Strict; Path=/api/mobile/; Secure",
            )
        self.send_header("Vary", "Accept-Encoding")
        if conditional:
            self.send_header("ETag", tag)
        if compress:
            self.send_header("Content-Encoding", "gzip")
        if status >= 400 or self.close_connection:
            self.send_header("Connection", "close")
        self.send_header("Content-Type", mime)
        if kit:
            self.send_header(
                "Content-Disposition", 'attachment; filename="exam-kit.html"'
            )
        elif mime == "application/vnd.naiwa.course+zip":
            self.send_header("Content-Disposition", 'attachment; filename="course.naiwa"')
        elif mime == "application/octet-stream":
            self.send_header(
                "Content-Disposition", 'attachment; filename="naiwa-coach.apkg"'
            )
        elif mime == "application/zip":
            name = (
                "obsidian" if self.path.startswith("/export/obsidian/") else "snapshot"
            )
            self.send_header(
                "Content-Disposition",
                'attachment; filename="course.cram.zip"'
                if self.path.startswith("/export/course/")
                else f'attachment; filename="naiwa-coach-{name}.zip"',
            )
        # A 304 has no body. Advertising a payload length here can stall
        # subsequent requests on persistent connections on Windows.
        if status != 304:
            self.send_header("Content-Length", str(len(body)))
        self.send_header(
            "Cache-Control",
            "public, max-age=31536000, immutable"
            if asset
            else "private, no-cache"
            if conditional
            else "no-store",
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            exam_kit.CSP + "; frame-ancestors 'none'"
            if kit
            else "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        )
        try:
            self.end_headers()
            if status != 304:
                self.wfile.write(body)
        except (ConnectionError, SSLEOFError):
            # Reloading or switching views can abandon an in-flight preview.
            # The peer is gone, so a second response cannot be delivered.
            self.close_connection = True

    def desktop(self):
        return self.client_address[0] == "127.0.0.1" and self.headers.get("Host") in {
            f"{name}:{self.server.server_port}" for name in ("127.0.0.1", "localhost")
        }

    def allowed(self):
        host = self.headers.get("Host", "")
        origin = self.server.scheme + "://" + host
        if (
            len(self.headers.get_all("Host", [])) != 1
            or self.headers.get("Origin", origin) != origin
        ):
            return False
        if self.desktop():
            token = self.server.desktop_token
            if token is None or (self.command == "GET" and self.path.partition("?")[0] == "/"):
                return True
            headers = self.headers.get_all("X-NaiWa-Desktop", [])
            return len(headers) == 1 and secrets.compare_digest(headers[0].encode(), token.encode())
        pairing = self.server.pairing
        if not pairing or host not in {
            f"{ip}:{self.server.server_port}" for ip in pairing.ips
        }:
            return False
        path = self.path.partition("?")[0]
        if self.command == "GET":
            if not path.startswith(("/api/", "/events/", "/export/", "/media/")):
                return True
            if path != "/api/mobile/courses" and not path.startswith(
                "/api/mobile/snapshot/"
            ):
                return False
        elif path == "/api/lan/pair":
            return True
        elif path != "/api/mobile/sync-events":
            return False
        return pairing.authenticated(self.headers.get("Cookie", ""))

    def do_GET(self):
        if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length"):
            return self.send({}, 400)
        if not self.allowed():
            return self.send({}, 403)
        path = self.path.split("?")[0]
        if path == "/api/manual":
            language = parse_qs(self.path.partition("?")[2]).get("lang", ["zh"])[0]
            return self.send(manual.get(self.server.jobs.data, self.server.mcp_check, language))
        if path in READ_ROUTES:
            return self.send(
                handle(self.server.jobs.data, READ_ROUTES[path], _pool=self.server.pool)
            )
        if path == "/api/lan/info":
            if not self.server.pairing:
                return self.send(dict(enabled=False, urls=[], qr_svg="", pin=None))
            return self.send(
                dict(
                    enabled=True,
                    **self.server.pairing.info(
                        self.server.scheme, self.server.server_port
                    ),
                )
            )
        if path == "/api/mobile/courses":
            # The desktop RPC includes course metadata and is not a LAN route.
            # A paired device needs only active names and the closed-exam gate.
            with self.server.pool.lease() as db:
                return self.send(mobile.courses(db))
        snap = re.fullmatch(r"/api/mobile/snapshot/([^/]+)", path)
        if snap or path == "/api/course/node-digest":
            try:
                with self.server.pool.lease() as db:
                    if snap:
                        query = parse_qs(self.path.partition("?")[2])
                        out = mobile.snapshot(
                            db,
                            unquote(snap[1], errors="strict"),
                            timezone=query.get("timezone", [None])[0],
                            scoped=True,
                        )
                    else:
                        query = parse_qs(self.path.partition("?")[2])
                        db.execute("BEGIN")
                        out = digest.node_digest(
                            db, query["course"][0], int(query["concept_id"][0])
                        )
                return self.send(out)
            except sprint.ExamLocked as exc:
                return self.locked(exc)
            except (ValueError, KeyError, OverflowError):
                return self.send({}, 400)
            except LookupError:
                return self.send({}, 404)
        if path == "/api/home-summary":
            return self.send(self.home_summary({}), conditional=True)
        package = re.fullmatch(
            r"/export/(obsidian|snapshot|exam-kit|course|naiwa)(?:/([^/]+))?", path
        )
        if package:
            try:
                course = unquote(package[2], errors="strict") if package[2] else None
                if package[1] in ("obsidian", "exam-kit", "course", "naiwa"):
                    if not course:
                        return self.send({}, 404)
                    if package[1] == "naiwa":
                        params = parse_qs(self.path.partition("?")[2], keep_blank_values=True)
                        if params.keys() - {"private", "version_notes"} or params.get("private", ["0"]) not in (["0"], ["1"]):
                            raise ValueError("Invalid export options")
                        payload = course_package.export_course(
                            self.server.jobs.data, course,
                            include_private=params.get("private") == ["1"],
                            version_notes=params.get("version_notes", [""])[0],
                        )
                        return self.send(payload, mime="application/vnd.naiwa.course+zip")
                    if package[1] == "course":
                        return self.send(
                            snapshots.export_course(self.server.jobs.data, course),
                            mime="application/zip",
                        )
                    if package[1] == "exam-kit":
                        raw = exam_kit.render(self.server.jobs.data, course)
                        return self.send(raw, mime="text/html; charset=utf-8", kit=True)
                    raw = exports.obsidian(self.server.jobs.data, course)
                else:
                    raw = snapshots.backup(self.server.jobs.data, course)
                return self.send(raw, mime="application/zip")
            except sprint.ExamLocked as exc:
                return self.locked(exc)
            except LookupError:
                return self.send({}, 404)
            except ValueError:
                return self.send(dict(error="Invalid export"), 400)
            except Exception:
                return self.send(dict(error="Export failed"), 500)
        if path.startswith("/media/"):
            match = re.fullmatch(r"/media/([^/]+)/([1-9][0-9]{0,18})", path)
            if not match:
                return self.send({}, 404)
            try:
                with closing(connect(self.server.jobs.data)) as db:
                    db.execute("BEGIN")
                    course, mid = unquote(match[1], errors="strict"), int(match[2])
                    query = parse_qs(
                        self.path.partition("?")[2], keep_blank_values=True
                    )
                    if "scope" in query or "version" in query:
                        sprint.guard(db, course, "study_media", {})
                        if not db.execute(
                            """SELECT 1 FROM media m JOIN mobile_scopes s ON s.name=m.course
                               WHERE m.id=? AND m.course=? AND m.digest=? AND s.scope_id=?""",
                            (
                                mid,
                                course,
                                query.get("version", [""])[0],
                                query.get("scope", [""])[0],
                            ),
                        ).fetchone():
                            raise LookupError("Media changed")
                    lock = mock_exam.closed_lock(db, course)
                    if lock and not (
                        (
                            media.is_upload(db, course, mid)
                            and not db.execute(
                                "SELECT 1 FROM card_anchors WHERE media_id=?", (mid,)
                            ).fetchone()
                        )
                        or mock_exam.can_view_media(db, course, lock["exam_id"], mid)
                    ):
                        raise sprint.ExamLocked(lock)
                    mime, raw = media.read(db, course, mid)
            except sprint.ExamLocked as exc:
                return self.locked(exc)
            except (LookupError, ValueError, OverflowError):
                return self.send({}, 404)
            return self.send(raw, mime=mime)
        if path.startswith("/export/anki/"):
            try:
                course = unquote(path.removeprefix("/export/anki/"), errors="strict")
                package = anki_package(self.server.jobs.data, course)
            except sprint.ExamLocked as exc:
                return self.locked(exc)
            except LookupError:
                return self.send(dict(error="No cards"), 404)
            except ValueError:
                return self.send(dict(error="Invalid course"), 400)
            except Exception:
                return self.send(dict(error="Operation failed"), 500)
            return self.send(package, mime="application/octet-stream")
        if path.startswith("/events/"):
            jobs = self.server.jobs
            with jobs.lock:
                job = jobs.table.get(path[8:])
            if not job:
                return self.send({}, 404)
            try:
                jobs.check(job)
            except sprint.ExamLocked as exc:
                return self.locked(exc)
            options = parse_qs(self.path.partition("?")[2])
            try:
                cursor = _cursor(int(options.get("cursor", [self.headers.get("Last-Event-ID", "0")])[0]))
            except ValueError:
                return self.send(dict(error="Invalid cursor"), 400)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.close_connection = True
            with jobs.lock:
                job.listeners += 1
                jobs.lock.notify_all()

            def disconnected():
                # This is a one-way, Connection: close response. EOF is
                # readable even when the provider hasn't sent a first token.
                return bool(select.select([self.connection], [], [], 0)[0])

            try:
                self.end_headers()
                named = options.get("format") == ["sse"]
                for item in jobs.events(
                    job, named=named, disconnected=None if job.indexing else disconnected, cursor=cursor
                ):
                    prefix = ""
                    if named:
                        error = (item.get("result") or {}).get("error")
                        if item.get("state") == "cancelled" or error:
                            kind = "error"
                            item = dict(item, error=error or "Cancelled")
                        elif item.get("state") in ("done", "completed"):
                            kind = "done"
                        else:
                            kind = "delta" if "delta" in item else "status"
                        prefix = f"event: {kind}\n"
                    self.wfile.write(
                        (
                            prefix
                            + "data: "
                            + json.dumps(item, ensure_ascii=False)
                            + "\n\n"
                        ).encode()
                    )
                    self.wfile.flush()
            except OSError:
                pass
            finally:
                jobs.detach(job)
            return
        name = "index.html" if path == "/" else path[1:]
        if not re.fullmatch(
            r"manifest\.webmanifest|favicon\.ico|canvas-licenses\.txt|[\w-]+\.(?:js|html|css|svg)|"
            r"assets/(?!.*\.\.)[\w.-]+\.(?:js|css|webp|svg|woff2|png)|"
            r"vendor/katex/(?:katex\.min\.(?:css|js)|fonts/[\w-]+\.woff2)",
            name,
            re.ASCII,
        ):
            return self.send({}, 404)
        f = STATIC / name
        if not f.is_file() or f.is_symlink() or f.resolve() != STATIC.resolve() / name:
            return self.send({}, 404)
        charset = (
            "" if f.suffix in (".woff2", ".webp", ".ico", ".png") else "; charset=utf-8"
        )
        self.send(f.read_bytes(), mime=TYPES[f.suffix] + charset)

    def locked(self, exc):
        return self.send(dict(error="exam_locked", locked=True, exam=exc.lock), 423)

    def reject_post(self):
        # On Windows, closing a socket with an unread request body can reset
        # the connection before the client receives the HTTP error. Discard
        # only a bounded, explicitly sized body, without parsing or storing it.
        try:
            length = int(self.headers.get("Content-Length", 0))
            if 0 < length <= media.MAX_BYTES and not self.headers.get(
                "Transfer-Encoding"
            ):
                self.connection.settimeout(0.5)
                self.rfile.read(length)
        except (OSError, ValueError):
            pass
        self.close_connection = True
        return self.send({}, 403)

    def home_summary(self, params):
        jobs = self.server.jobs
        result = handle(jobs.data, "home_summary", _pool=self.server.pool, **params)
        with jobs.lock:
            latest = next(
                (
                    job.result
                    for job in reversed(jobs.table.values())
                    if job.task == "doctor"
                    and job.result
                    and "recommendation" in job.result
                    and not job.stop.is_set()
                ),
                None,
            )
            if latest:
                result["doctor"].update(
                    checked=True,
                    available=[
                        name
                        for name in ("codex", "agy", "claude", "ollama", "doubao",
                                     "gemini", "qwen", "opencode", "aider", "kimi")
                        if latest.get(name, {}).get("available")
                    ],
                )
        result["lan_enabled"] = bool(self.server.pairing)
        return result

    def do_POST(self):
        if (
            self.headers.get("Transfer-Encoding")
            or len(self.headers.get_all("Content-Length", [])) > 1
        ):
            return self.reject_post()
        if self.allowed() and self.path.startswith(
            ("/restore/snapshot", "/restore/course/", "/restore/naiwa/")
        ):
            return self.restore()
        if self.allowed() and self.path.startswith("/upload/"):
            try:
                with self.server.jobs.request():
                    return self.upload()
            except JobsBusy:
                return self.send(dict(error="jobs_active", scope="library"), 409)
        if self.allowed() and self.desktop() and self.path.startswith("/api/materials?"):
            return self.upload_material()
        if (
            not self.allowed()
            or self.headers.get_content_type() != "application/json"
            or self.path
            not in (
                "/api",
                *WRITE_ROUTES,
                "/api/lan/pair",
                "/api/mobile/sync-events",
                "/api/course/node-digest/summarize",
            )
        ):
            return self.reject_post()
        action = None
        try:
            n = int(self.headers.get("Content-Length", 0))
            # One atomic, scoped write for a 6 MiB image plus the mask list.
            limit = 9 * 1024**2 if self.path == "/api/study-cards" else 1000000
            if not 0 < n <= limit:
                raise ValueError()
            p = json.loads(self.rfile.read(n))
            if not isinstance(p, dict):
                raise ValueError("Expected an object")
            if self.path == "/api/lan/pair":
                token = self.server.pairing and self.server.pairing.pair(p.get("pin"))
                return self.send(
                    dict(ok=bool(token)), 200 if token else 403, cookie=token
                )
            if self.path == "/api/mobile/sync-events":
                with self.server.jobs.request(), self.server.pool.lease() as db:
                    return self.send(mobile.sync_events(db, p["events"]))
            if self.path == "/api/course/node-digest/summarize":
                with self.server.jobs.request():
                    summary = digest.summarize(self.server.jobs.data, p["course"], p["concept_id"])
                return self.send(summary)
            if self.path != "/api":
                p["action"] = WRITE_ROUTES[self.path]
            action = p.pop("action")
            if action in {"lens_restore", "lens_export", "outline_undo", "index_preview", "cheatsheet_preview"} and not self.desktop():
                return self.reject_post()
            task = p.get("task") if action == "start" else action
            if task == "cheatsheet" and (p.get("preview_token") or p.get("regenerate")
                                        or action == "start" and p.get("offline") is not True):
                if not self.desktop() or not p.get("preview_token"):
                    return self.send(dict(error="cheatsheet_preview_required"), 409)
            if task == "index" and p.get("index_mode") == "ai" and p.get("offline") is not True:
                if not self.desktop() or not p.get("preview_token"):
                    return self.send(dict(error="index_preview_required"), 409)
            conditional = False
            validation = None
            jobs = self.server.jobs
            if any(
                k in p
                for k in (
                    "progress",
                    "background",
                    "cancel",
                    "on_delta",
                    "data",
                    "_pool",
                    "_validate",
                    "_tier_batch",
                    "_incremental",
                    "_scan_import",
                )
            ):
                raise ValueError("Reserved parameter")
            control = action in {
                "cancel", "pause", "resume", "active_jobs", "poll", "course_status",
                "course_rename", "course_delete", "course_undo", "demo_clear", "snapshot_restore",
            }
            with nullcontext() if control else jobs.request():
                if action == "ingest" or (action == "start" and p.get("task") == "ingest"):
                    self.server.materials.claim(p)
                if action == "start":
                    out = jobs.start(p)
                elif action == "mcp_test":
                    if p.keys() - {"course"}:
                        raise ValueError("This check takes no parameters")
                    out = self.server.mcp_check.run(jobs.data)
                elif action == "active_jobs":
                    out = jobs.active(p)
                elif action in ("poll", "cancel", "pause", "resume"):
                    out = jobs.poll(p.get("job"), action == "cancel", action,
                                    operation_id=p.get("operation_id"), cursor=p.get("cursor"))
                elif action in ("ingest", "sync"):
                    out = run_index(jobs.data, task=action, background=jobs.start, **p)
                elif action == "paper_split" or (
                    action == "index" and p.get("index_mode") == "ai"
                ):
                    out = jobs.start(dict(p, task=action))
                elif action in (
                    "demo_clear",
                    "course_status",
                    "course_rename",
                    "course_delete",
                    "course_undo",
                    "snapshot_restore",
                ):
                    scope = [] if action == "snapshot_restore" else [p["course"]]
                    if action == "course_rename":
                        scope.append(p["new_name"])
                    with jobs.exclusive(*scope):
                        out = handle(jobs.data, action, **p)
                elif action == "preview":
                    with closing(connect(jobs.data)) as db:
                        db.execute("BEGIN")
                        sprint.guard(db, p["course"], action, p)
                        photo = pdf_anchors.dispatch(db, jobs.data, p["course"], action, p)
                    if photo:
                        return self.send(photo[1], mime=photo[0])
                    out = None
                elif action == "doctor":
                    out = jobs.start(dict(p, task="doctor"))
                elif action == "home_summary":
                    out = self.home_summary(p)
                    conditional = True
                elif action in REUSE_ONLY_READS or action in (
                    "status",
                    "concept",
                    "search",
                    "search_evidence",
                    "backup_health",
                    "snapshot_list",
                    "course_trash",
                    "panorama",
                    "mistake_radar",
                ):
                    # Share prepared statements and page caches without replaying
                    # private payloads or stale exam permissions from an HTTP cache.
                    out = handle(jobs.data, action, _pool=self.server.pool, **p)
                elif action in {
                    "file_tiers",
                    "materials",
                    "pages",
                    "questions",
                    "question_bank",
                    "t0_mastery",
                    "courses",
                    "overview",
                    "dashboard",
                    "tree",
                    "graph",
                    "logic_canvas",
                    "outline",
                    "lesson_start",
                    "tutor_state",
                    "exam_lock",
                    "review_queue",
                    "exam_readiness",
                    "priority_queue",
                    "lens_list",
                }:
                    conditional = action not in ("lesson_start",)
                    if action in {"outline", "tree", "dashboard"}:
                        validation = ConditionalRead(self.headers)
                    out = handle(jobs.data, action, _pool=self.server.pool, _validate=validation, **p)
                else:
                    out = handle(jobs.data, action, **p)
            self.send(out, conditional=conditional, validation=validation)
        except (ConnectionError, SSLEOFError):
            self.close_connection = True
        except sprint.ExamLocked as exc:
            self.locked(exc)
        except JobsBusy:
            self.send(dict(error="jobs_active"), 409)
        except DraftError as exc:
            self.send(exc.payload, 400)
        except classroom.StaleDraft:
            self.send(dict(error="stale_draft", recoverable=True), 409)
        except (StaleCheck, ConsumedCheck) as exc:
            self.send(dict(error="stale_check", reason=str(exc), recoverable=True), 409)
        except RouteChanged:
            self.send(dict(error="cheatsheet_preview_required" if action == "cheatsheet" else "route_changed"), 409)
        except KeyError:
            self.send(dict(error="Missing field"), 400)
        except LookupError:
            self.send(dict(error="未覆盖 / No coverage"), 404)
        except (ValueError, TypeError, AttributeError, OverflowError):
            if action == "submit-intuition":
                return self.send(dict(error="请在第 3 步写出思路，例如「先算 3 × 5」，或输入起始公式。 / Describe your approach or enter a starting formula in step 3."), 400)
            self.send(
                dict(error="请检查输入和学习步骤 / Check input and study step"), 400
            )
        except Exception as exc:
            runtime_log.failure("api", exc)
            self.send(dict(error="Operation failed"), 500)

    def restore(self):
        naiwa = re.fullmatch(r"/restore/naiwa/([^/?]+)(?:\?private=([01]))?", self.path)
        route = re.fullmatch(
            r"/restore/(?:snapshot|course)(?:/([^/?]+))?(\?replace=1)?", self.path
        )
        if naiwa:
            route = naiwa
        if not route or not (
            self.headers.get_content_type() == "application/zip"
            or naiwa and self.headers.get_content_type() == "application/vnd.naiwa.course+zip"
        ):
            return self.reject_post()
        try:
            length = int(self.headers.get("Content-Length", 0))
            limit = course_package.MAX_BYTES if naiwa else snapshots.MAX_BYTES
            if not 0 < length <= limit or self.headers.get(
                "Transfer-Encoding"
            ):
                raise ValueError("Invalid length")
            payload = self.rfile.read(length)
            if len(payload) != length:
                raise ValueError("Incomplete archive")
            course = unquote(route[1], errors="strict") if route[1] else None
            jobs = self.server.jobs
            with jobs.exclusive():
                restore = (
                    snapshots.import_course
                    if self.path.startswith("/restore/course/")
                    else snapshots.restore
                )
                if naiwa:
                    result = course_package.import_course(
                        jobs.data, payload, course, include_private=naiwa[2] == "1"
                    )
                else:
                    result = restore(jobs.data, payload, course, replace=bool(route[2]))
            self.send(result)
        except JobsBusy:
            self.send(dict(error="jobs_active"), 409)
        except sprint.ExamLocked as exc:
            self.locked(exc)
        except (ValueError, TypeError, KeyError, OverflowError):
            if naiwa:
                return self.send(dict(error="Invalid course package or destination"), 400)
            self.send(dict(error="Check snapshot, scope and replace flag"), 400)
        except Exception:
            self.send(dict(error="Restore failed"), 500)

    def upload_material(self):
        if self.headers.get_content_type() != "application/octet-stream":
            return self.reject_post()
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= material_uploads.FILE_LIMIT:
                self.close_connection = True
                return self.send(dict(error="material_size"), 413)
            payload = self.rfile.read(length)
            if len(payload) != length:
                raise ValueError("Incomplete file")
            params = parse_qs(
                self.path.partition("?")[2], keep_blank_values=True,
                strict_parsing=True, errors="strict", max_num_fields=2,
            )
            if (
                "name" not in params
                or params.keys() - {"name", "batch"}
                or any(len(v) != 1 for v in params.values())
            ):
                raise ValueError("Invalid material fields")
            result = self.server.materials.add(
                params["name"][0], payload, params.get("batch", [None])[0]
            )
        except (TypeError, ValueError):
            return self.send(dict(error="invalid_material"), 400)
        except OSError:
            return self.send(dict(error="material_storage"), 500)
        return self.send(result)

    def upload(self):
        match = re.fullmatch(r"/upload/([^/?]+)", self.path)
        mime = self.headers.get_content_type()
        if not match or mime not in ("image/jpeg", "image/png"):
            return self.reject_post()
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= media.MAX_BYTES or self.headers.get(
                "Transfer-Encoding"
            ):
                raise ValueError("Invalid length")
            course = unquote(match[1], errors="strict")
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("Incomplete upload")
            with closing(connect(self.server.jobs.data)) as db, db:
                info = media.upload(db, course, mime, raw)
        except LookupError:
            return self.send({}, 404)
        except (ValueError, TypeError):
            return self.send(dict(error="Invalid image"), 400)
        except media.PillowUnavailable as exc:
            return self.send(dict(error=str(exc)), 500)
        except Exception:
            return self.send(dict(error="Upload failed"), 500)
        return self.send(info)


class StudyServer(ThreadingHTTPServer):
    desktop_token = None

    def __init__(self, data, port, *, lan=False, tls=None):
        if lan and tls is None:
            raise TLSRequired("LAN pairing requires --cert and --key")
        self.pairing = Pairing() if lan else None
        self.scheme = "https" if tls else "http"
        self.pool = ConnectionPool(data)
        self.mcp_check = McpCheck()
        self.materials = material_uploads.Uploads(data)
        self._maintenance_at = 0
        self._maintenance_thread = None
        super().__init__(
            ("0.0.0.0" if lan else "127.0.0.1", port), Handler, bind_and_activate=False
        )
        try:
            self.server_bind()
            self.jobs = Jobs(data, self.pool)
            # A new day's recovery point and scope migrations must precede
            # requests. An existing archive can be checked on a separate lease.
            with self.pool.lease(defer_verification=self._schedule_maintenance) as db:
                mobile.ensure_scopes(db)
            self.server_activate()
            if tls:
                self.socket = tls.wrap_socket(self.socket, server_side=True)
        except BaseException:
            self.server_close()
            raise

    def service_actions(self):
        # The HTTP loop also wakes on idle desktops. Never copy a database on
        # the accept thread or run concurrent housekeeping for this server.
        if time.monotonic() < self._maintenance_at:
            return
        self._maintenance_at = time.monotonic() + 60
        if (self.desktop_token or time_machine.due(self.pool.data, date.today())) and not (
            self._maintenance_thread and self._maintenance_thread.is_alive()
        ):
            self._schedule_maintenance()

    def _schedule_maintenance(self, pending=None):
        worker = Thread(target=self._maintain, args=(pending,), daemon=True, name="daily-backup")
        worker.start()
        self._maintenance_thread = worker

    def _maintain(self, pending=None):
        try:
            with self.jobs.request(), self.pool.lease() as db:
                if pending is not None:
                    time_machine.daily_backup(db, self.pool.data, pending["day"], pending=pending)
                elif self.desktop_token:
                    time_machine.refresh_after_writes(db, self.pool.data, date.today())
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "Backup connection failed (%s)", type(exc).__name__
            )
            if pending is not None:
                time_machine.abandon_check(self.pool.data, pending)

    def server_close(self):
        self.mcp_check.close()
        self.materials.close()
        try:
            super().server_close()
        finally:
            if self._maintenance_thread:
                self._maintenance_thread.join()
            self.pool.close()


def server(data, port=8765, *, lan=False, tls=None):
    return StudyServer(data, port, lan=lan, tls=tls)
