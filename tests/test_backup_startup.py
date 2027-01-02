"""Daily recovery points and nonblocking startup use disposable libraries only."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, timedelta
import sqlite3
from threading import Event
from unittest.mock import patch

import pytest

from cram_coach import db, service, time_machine, web


def restart(data):
    db._migrated.pop(data.resolve(), None)
    time_machine._states.pop(data.resolve(), None)


def test_followup_after_first_import_and_grade_preserves_restore_ids(tmp_path):
    today = date.today()
    with closing(db.connect(tmp_path)) as conn:
        original = tmp_path / "backups" / f"study-{today}.sqlite"
        initial = original.read_bytes()
        time_machine.refresh_after_writes(conn, tmp_path, today)
        assert len(time_machine.health(tmp_path)["snapshots"]) == 1
        with conn:
            conn.execute("INSERT INTO courses(name) VALUES('Lab')")
        time_machine.refresh_after_writes(conn, tmp_path, today)
        assert len(time_machine.health(tmp_path)["snapshots"]) == 1
        with conn:
            conn.execute("INSERT INTO pages(course,filename,num,title,body) VALUES('Lab','a',1,'A','ok')")
            conn.execute("INSERT INTO questions(course,page_id,stem,answer) VALUES('Lab',1,'1+1','2')")
        time_machine.refresh_after_writes(conn, tmp_path, today)
        time_machine.refresh_after_writes(conn, tmp_path, today)
        assert len(time_machine.health(tmp_path)["snapshots"]) == 2
        with conn:
            conn.execute("INSERT INTO attempts(course,qid,response,score) VALUES('Lab',1,'2',100)")
        time_machine.refresh_after_writes(conn, tmp_path, today)
        report = time_machine.health(tmp_path)
        assert report["healthy"] and len(report["snapshots"]) == 3
        latest = original.parent / ("study-" + report["snapshots"][0]["snapshot_id"] + ".sqlite")
        with closing(sqlite3.connect(latest)) as saved:
            assert saved.execute("SELECT score FROM attempts").fetchone() == (100,)
        assert original.read_bytes() == initial


def test_today_verification_overlaps_reads_once_and_close_waits(tmp_path, monkeypatch):
    service.handle(tmp_path, "setup", "Before")
    restart(tmp_path)
    entered, resume, closing = Event(), Event(), Event()
    paths = []
    verify = time_machine._verify

    def slow_check(path):
        paths.append(path)
        entered.set()
        assert resume.wait(10)
        verify(path)

    monkeypatch.setattr(time_machine, "_verify", slow_check)

    def shutdown(server):
        closing.set()
        server.server_close()

    with ThreadPoolExecutor(3) as executor:
        startup = executor.submit(web.server, tmp_path, 0)
        close = None
        try:
            assert entered.wait(5)
            server = startup.result(timeout=2)
            reading = executor.submit(service.handle, tmp_path, "courses", _pool=server.pool)
            assert reading.result(timeout=2)["courses"][0]["name"] == "Before"
            for action in ("backup_health", "snapshot_list"):
                state = service.handle(tmp_path, action, _pool=server.pool)
                assert state["checking"] and not state["healthy"] and not state["error_code"]
            server.service_actions()
            with pytest.raises(web.JobsBusy), server.jobs.exclusive():
                pytest.fail("restore admitted during verification")
            close = executor.submit(shutdown, server)
            assert closing.wait(3) and not close.done()
        finally:
            resume.set()
            if close:
                close.result(timeout=5)
            else:
                startup.result(timeout=5).server_close()
    assert len(paths) == 1
    assert time_machine.health(tmp_path)["healthy"]


def test_first_snapshot_blocks_concurrent_writer_and_restores_before_write(tmp_path, monkeypatch):
    service.handle(tmp_path, "setup", "Before")
    day = date.today() + timedelta(days=1)
    with patch.object(db, "date") as clock, patch.object(time_machine, "date", wraps=date) as backup_clock:
        clock.today.return_value = backup_clock.today.return_value = day
        publish = time_machine._publish
        backup = db.daily_backup
        entered, resume, waiting = Event(), Event(), Event()

        def slow_publish(connection, path, **kwargs):
            entered.set()
            assert resume.wait(10)
            return publish(connection, path, **kwargs)

        def backup_requested(*args, **kwargs):
            if entered.is_set():
                waiting.set()
            return backup(*args, **kwargs)

        with monkeypatch.context() as changes, ThreadPoolExecutor(2) as executor:
            changes.setattr(time_machine, "_publish", slow_publish)
            changes.setattr(db, "daily_backup", backup_requested)
            startup = executor.submit(web.server, tmp_path, 0)
            try:
                assert entered.wait(5)
                task = executor.submit(service.handle, tmp_path, "setup", "After")
                assert waiting.wait(5)
                assert not task.done()
            finally:
                resume.set()
                startup.result(timeout=5).server_close()
            task.result(timeout=5)
        assert len(service.handle(tmp_path, "courses")["courses"]) == 2
        restored = service.handle(tmp_path, "snapshot_restore", snapshot_id=str(day), confirm=True)
        assert restored["undo_snapshot_id"]
        assert [row["name"] for row in service.handle(tmp_path, "courses")["courses"]] == ["Before"]


def test_readback_follows_durable_publication_and_keeps_first_write_out(tmp_path, monkeypatch):
    service.handle(tmp_path, "setup", "Before")
    target = tmp_path / "backups" / f"study-{date.today()}.sqlite"
    target.unlink()
    restart(tmp_path)
    verify = time_machine._verify
    entered, allow = Event(), Event()
    verified = []

    def slow_readback(path):
        verified.append(path)
        entered.set()
        assert allow.wait(10)
        verify(path)

    monkeypatch.setattr(time_machine, "_verify", slow_readback)
    with ThreadPoolExecutor(1) as executor:
        startup = executor.submit(web.server, tmp_path, 0)
        try:
            assert entered.wait(5)
            server = startup.result(timeout=2)
            assert time_machine.health(tmp_path)["checking"]
            service.handle(tmp_path, "setup", "After", _pool=server.pool)
            with closing(sqlite3.connect(target.as_uri() + "?mode=ro", uri=True)) as backup:
                assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                assert backup.execute("SELECT name FROM courses").fetchall() == [("Before",)]
        finally:
            allow.set()
            startup.result(timeout=5).server_close()
    assert verified == [target]
    assert time_machine.health(tmp_path)["healthy"]


@pytest.mark.parametrize("case", ["concurrent", "changed", "midnight"])
def test_publish_falls_back_to_blocking_readback(tmp_path, monkeypatch, case):
    service.handle(tmp_path, "setup", "Course")
    today = date.today()
    path = tmp_path / "backups" / f"study-{today}.sqlite"
    if case != "concurrent":
        path.unlink()
    signature = time_machine._signature

    def simulate_replacement(candidate):
        values = signature(candidate)
        if case == "changed" and candidate == path:
            return (*values[:-1], values[-1] + 1)
        return values

    monkeypatch.setattr(time_machine, "_signature", simulate_replacement)
    with closing(db.connect(tmp_path)) as conn, patch.object(
        time_machine, "_verify", wraps=time_machine._verify
    ) as verify:
        day = today - timedelta(days=1) if case == "midnight" else today
        assert not time_machine._publish(conn, path, defer_day=day)
        verify.assert_called_once_with(path)


def test_corrupt_existing_backup_stays_visible_and_repairable(tmp_path):
    service.handle(tmp_path, "setup", "Before")
    path = tmp_path / "backups" / f"study-{date.today()}.sqlite"
    path.write_bytes(b"corrupt")
    restart(tmp_path)
    with web.server(tmp_path, 0):
        pass
    report = time_machine.health(tmp_path)
    assert not report["healthy"] and report["error_code"] and not report.get("checking")
    assert path.read_bytes() == b"corrupt"
    assert service.handle(tmp_path, "backup_health", retry=True)["healthy"]


def test_changed_archive_never_inherits_previous_verification(tmp_path, monkeypatch):
    service.handle(tmp_path, "setup", "Before")
    restart(tmp_path)
    verify = time_machine._verify

    def replace_after_check(path):
        verify(path)
        path.write_bytes(b"changed after quick_check")

    monkeypatch.setattr(time_machine, "_verify", replace_after_check)
    with web.server(tmp_path, 0):
        pass
    report = time_machine.health(tmp_path)
    assert not report["healthy"] and report["error_code"] and not report["checking"]


def test_startup_worker_failure_is_visible_and_retryable(tmp_path, monkeypatch):
    service.handle(tmp_path, "setup", "Before")
    restart(tmp_path)

    def cannot_start(*args):
        raise RuntimeError("worker unavailable")

    monkeypatch.setattr(web.StudyServer, "_schedule_maintenance", cannot_start)
    with web.server(tmp_path, 0):
        report = time_machine.health(tmp_path)
        assert not report["checking"] and not report["healthy"]
        assert report["error_code"] == "RuntimeError"
        assert service.handle(tmp_path, "backup_health", retry=True)["healthy"]
