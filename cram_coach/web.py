import gzip
import hashlib
import json
import logging
import select
from ssl import SSLEOFError
import time
from datetime import date
import secrets
import re
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, parse_qs
from . import course_package, digest, manual, mobile, time_machine
from .lan import Pairing
from .local_tools import McpCheck
from . import material_uploads
from threading import Thread, Event, Condition
from dataclasses import dataclass, field
from . import exam_kit, exports, media, mock_exam, snapshots, sprint
from .db import ConnectionPool, connect
from .search import preview
from .providers import job_status
from .service import INDEX_TASKS, DraftError, anki_package, handle, model, run_index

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


@dataclass
class Job:
    course: str = ""
    task: str = ""
    exam_id: int | None = None
    session_id: int | None = None
    stop: Event = field(default_factory=Event)
    chunks: list = field(default_factory=list)
    result: dict | None = None
    indexing: bool = False
    paused: bool = False
    progress: dict | None = None
    offset: int = 0
    listeners: int = 0

    def snapshot(self):
        # Bound replay memory while keeping the cursor monotonic for live clients.
        if len(self.chunks) >= 512:
            del self.chunks[:128]
            self.offset += 128
        self.chunks.append(self.state())

    def state(self):
        if self.stop.is_set():
            return dict(state="cancelled")
        if self.result is not None:
            return dict(state="done", result=self.result)
        status = dict(state="paused" if self.paused else "running", result=None)
        if self.progress:
            status["progress"] = self.progress
        return status


class Jobs:
    def __init__(self, data, pool=None):
        self.data = data
        self.pool = pool
        self.table = {}
        self.lock = Condition()

    def check(self, job):
        if job.course:
            # Recheck exam permissions for every batch without reopening a
            # SQLite connection per token or holding one across network waits.
            with self.pool.lease() if self.pool else closing(connect(self.data)) as db:
                if (
                    job.task == "mock_create"
                    and job.result
                    and job.result.get("locked")
                ):
                    return sprint.guard(db, job.course, "mock_get", job.result)
                sprint.guard(db, job.course, job.task, dict(exam_id=job.exam_id))

    def start(self, params):
        key = secrets.token_hex(16)
        job = Job(
            indexing=params.get("task") in INDEX_TASKS,
            course=params.get("course", ""),
            task=params["task"],
            exam_id=params.get("exam_id"),
            session_id=params.get("session_id"),
        )
        self.check(job)
        with self.lock:
            if job.task == "tutor_live" and any(
                j.task == job.task
                and j.course == job.course
                and j.session_id == job.session_id
                and j.result is None
                and not j.stop.is_set()
                for j in self.table.values()
            ):
                raise ValueError("A lesson turn is already running")
            if len(self.table) >= 64:
                stale = next(
                    (k for k, v in self.table.items() if v.result is not None), None
                )
                if stale is None:
                    raise ValueError("Busy")
                del self.table[stale]
            self.table[key] = job

        def publish(chunk):
            with self.lock:
                if not job.stop.is_set() and job.result is None:
                    job.chunks.append(chunk)
                    self.lock.notify_all()

        def checkpoint(stage, current, total, file):
            with self.lock:
                job.progress = dict(
                    stage=stage, current=current, total=total, file=file
                )
                job.snapshot()
                self.lock.notify_all()
                self.lock.wait_for(lambda: not job.paused or job.stop.is_set())
                if job.stop.is_set():
                    raise ValueError("Cancelled")

        def work():
            token = job_status.set(publish)
            try:
                if job.indexing:
                    result = run_index(
                        self.data, progress=checkpoint, cancel=job.stop, **params
                    )
                else:
                    result = model(
                        self.data, cancel=job.stop, on_delta=publish, **params
                    )
                    if (
                        isinstance(result, dict)
                        and "prompt" in result
                        and "turns" not in result
                    ):
                        prompt = result.pop("prompt")
                        if result.get("text") == prompt:
                            result["text"] = ""
                            result["warning"] = (
                                result.get("warning") or "离线模式，未调用模型。"
                            )
            except sprint.ExamLocked as exc:
                result = dict(error="exam_locked", locked=True, exam=exc.lock)
            except Exception:
                result = {"error": "Task unavailable. Check study step or provider."}
            finally:
                job_status.reset(token)
            with self.lock:
                # A provider can finish after stop, even after a replacement
                # turn started. Never retain that payload for poll or replay.
                job.result = dict(cancelled=True) if job.stop.is_set() else result
                self.lock.notify_all()

        Thread(target=work, daemon=True).start()
        return dict(job=key)

    def active(self, params):
        """Discover resumable desktop jobs without replaying their input or result."""
        live = params.get("task") == "tutor_live"
        with self.lock:
            pending = [
                (key, job)
                for key, job in self.table.items()
                if job.result is None
                and not job.stop.is_set()
                and (
                    (not live and job.indexing)
                    or (
                        live
                        and job.task == "tutor_live"
                        and job.course == params.get("course")
                        and job.session_id == params.get("session_id")
                    )
                )
            ]
        visible = []
        for key, job in pending:
            try:
                self.check(job)
            except (sprint.ExamLocked, ValueError):
                continue
            visible.append(dict(job=key, task=job.task, course=job.course))
        return dict(jobs=visible)

    def poll(self, key, cancel, action="poll"):
        job = self.table[key]
        if cancel:
            with self.lock:
                if job.result is None:
                    self._stop(job)
                    return job.state()
        # No database I/O in the cancellation or publication critical section.
        self.check(job)
        with self.lock:
            if action in ("pause", "resume"):
                if not job.indexing:
                    raise ValueError("Not an index job")
                if job.result is None and not job.stop.is_set():
                    job.paused = action == "pause"
                    job.snapshot()
                    self.lock.notify_all()
            return job.state()

    def _stop(self, job):
        job.stop.set()
        job.chunks.clear()
        self.lock.notify_all()

    def detach(self, job):
        with self.lock:
            job.listeners -= 1
            if job.indexing or job.listeners or job.result is not None or job.stop.is_set():
                return
            # Reload may reconnect to the same turn. Only this departing
            # request thread waits, releasing the condition while it does.
            if job.task == "tutor_live" and self.lock.wait_for(
                lambda: job.listeners or job.result is not None or job.stop.is_set(), 0.5
            ):
                return
            self._stop(job)

    def events(self, job, named=False, disconnected=None):
        pos = 0
        if named:
            yield dict(state="running", stage="start")
        heartbeat = time.monotonic() + 10
        while True:
            with self.lock:
                ready = self.lock.wait_for(
                    lambda pos=pos: job.offset + len(job.chunks) > pos
                    or job.result is not None
                    or job.stop.is_set(),
                    0.15 if disconnected else 10,
                )
                chunks = job.chunks[max(0, pos - job.offset) :]
                pos = job.offset + len(job.chunks)
                state = job.state()
            if state["state"] == "cancelled":
                yield state
                return
            if disconnected and disconnected():
                return
            if not ready and time.monotonic() < heartbeat:
                continue
            heartbeat = time.monotonic() + 10
            try:
                self.check(job)
            except sprint.ExamLocked:
                yield dict(state="cancelled")
                return
            if chunks:
                if job.indexing:
                    yield from chunks
                else:
                    for chunk in chunks:
                        if isinstance(chunk, dict):
                            if named:
                                yield chunk
                            continue
                        # Preserve actual tutor deltas. Splitting a long CLI
                        # snapshot into hundreds of events stalls the renderer.
                        width = 32 if named and job.task != "tutor_live" else max(1, len(chunk))
                        for start in range(0, len(chunk), width):
                            if job.stop.is_set():
                                yield dict(state="cancelled")
                                return
                            yield dict(delta=chunk[start : start + width])
            if state["state"] == "done":
                yield state
                return
            if not chunks:
                yield state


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
    ):
        body = (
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
            tag = '"' + hashlib.sha256(body).hexdigest() + '"'
            validators = {
                x.strip().removeprefix("W/")
                for x in self.headers.get("If-None-Match", "").split(",")
            }
            if tag in validators or "*" in validators:
                status = 304
        self.send_response(status)
        if cookie:
            secure = "; Secure" if self.server.scheme == "https" else ""
            self.send_header(
                "Set-Cookie",
                f"cram_mobile={cookie}; HttpOnly; SameSite=Strict; Path=/api/mobile/{secure}",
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
            return True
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
            return self.send(manual.get(self.server.jobs.data, self.server.mcp_check))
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
                named = self.path.partition("?")[2] == "format=sse"
                for item in jobs.events(
                    job, named=named, disconnected=None if job.indexing else disconnected
                ):
                    prefix = ""
                    if named:
                        error = (item.get("result") or {}).get("error")
                        if item.get("state") == "cancelled" or error:
                            kind = "error"
                            item = dict(item, error=error or "Cancelled")
                        elif item.get("state") == "done":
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
            return self.upload()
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
                with self.server.pool.lease() as db:
                    return self.send(mobile.sync_events(db, p["events"]))
            if self.path == "/api/course/node-digest/summarize":
                return self.send(
                    digest.summarize(
                        self.server.jobs.data, p["course"], p["concept_id"]
                    )
                )
            if self.path != "/api":
                p["action"] = WRITE_ROUTES[self.path]
            action = p.pop("action")
            conditional = False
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
                    "_tier_batch",
                    "_scan_import",
                )
            ):
                raise ValueError("Reserved parameter")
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
                out = jobs.poll(p["job"], action == "cancel", action)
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
                with jobs.lock:
                    related = [
                        k
                        for k, j in jobs.table.items()
                        if action == "snapshot_restore" or j.course == p["course"]
                    ]
                    if any(jobs.table[k].result is None for k in related):
                        return self.send(dict(error="jobs_active"), 409)
                    out = handle(jobs.data, action, **p)
                    for key in related:
                        del jobs.table[key]
            elif action == "preview":
                with closing(connect(jobs.data)) as db:
                    db.execute("BEGIN")
                    sprint.guard(db, p["course"], action, p)
                    photo = preview(db, jobs.data, p["course"], int(p["id"]))
                if photo:
                    return self.send(photo[1], mime=photo[0])
                out = None
            elif action == "doctor":
                out = jobs.start(dict(p, task="doctor"))
            elif action == "home_summary":
                out = self.home_summary(p)
                conditional = True
            elif action in (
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
                out = handle(jobs.data, action, _pool=self.server.pool, **p)
            else:
                out = handle(jobs.data, action, **p)
            self.send(out, conditional=conditional)
        except (ConnectionError, SSLEOFError):
            self.close_connection = True
        except sprint.ExamLocked as exc:
            self.locked(exc)
        except DraftError as exc:
            self.send(exc.payload, 400)
        except KeyError:
            self.send(dict(error="Missing field"), 400)
        except LookupError:
            self.send(dict(error="未覆盖 / No coverage"), 404)
        except (ValueError, TypeError, AttributeError, OverflowError):
            self.send(
                dict(error="请检查输入和学习步骤 / Check input and study step"), 400
            )
        except Exception:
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
            with jobs.lock:
                if any(j.result is None for j in jobs.table.values()):
                    return self.send(dict(error="jobs_active"), 409)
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
                jobs.table.clear()
            self.send(result)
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
    def __init__(self, data, port, *, lan=False, tls=None):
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
            # Run migrations and the daily hot backup before accepting requests.
            with self.pool.lease() as db:
                mobile.ensure_scopes(db)
            self.jobs = Jobs(data, self.pool)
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
        if time_machine.due(self.pool.data, date.today()) and not (
            self._maintenance_thread and self._maintenance_thread.is_alive()
        ):
            self._maintenance_thread = Thread(target=self._maintain, daemon=True)
            self._maintenance_thread.start()

    def _maintain(self):
        try:
            with self.pool.lease():
                pass
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "Backup connection failed (%s)", type(exc).__name__
            )

    def server_close(self):
        self.mcp_check.close()
        self.materials.close()
        try:
            super().server_close()
        finally:
            self.pool.close()


def server(data, port=8765, *, lan=False, tls=None):
    return StudyServer(data, port, lan=lan, tls=tls)
