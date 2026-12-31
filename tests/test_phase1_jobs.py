"""Deterministic gates for receipt ordering, registry isolation and SSE replay."""
from contextlib import ExitStack
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Thread
from urllib.request import Request, urlopen
import json

import pytest

from cram_coach import index_scope, operations, web


def wait(jobs, key):
    with jobs.lock:
        assert jobs.lock.wait_for(lambda: jobs.table[key].result is not None, timeout=4)
    return jobs.poll(key, False)


def test_tutor_detach_poll_and_cursor_resume_are_lossless(tmp_path, monkeypatch):
    ready, release = Event(), Event()

    def model(data, cancel, on_delta, **kwargs):
        for _ in range(1600):
            on_delta("字")
        ready.set()
        assert release.wait(5)
        assert not cancel.is_set()
        on_delta("尾")
        return {"text": "字" * 1600 + "尾"}

    monkeypatch.setattr(web, "model", model)
    jobs = web.Jobs(tmp_path)
    req = dict(task="tutor_live", operation_id="tutor-operation-001")
    key = jobs.start(req)["job"]
    job = jobs.table[key]
    assert ready.wait(3)
    assert len(job.chunks) <= 128
    job.listeners = 1
    jobs.detach(job)
    snap = jobs.poll(None, False, operation_id=req["operation_id"], cursor=0)
    assert snap["snapshot"] and snap["delta"] == "字" * 1600 and snap["job"] == key
    assert not job.stop.wait(0.6)
    release.set()
    final = wait(jobs, key)
    assert final["state"] == "completed"
    tail = list(jobs.events(job, named=True, cursor=snap["cursor"]))
    assert [x["delta"] for x in tail if "delta" in x] == ["尾"]
    assert all("delta" not in x for x in jobs.events(job, cursor=tail[-1]["cursor"]))
    assert snap["delta"] + tail[1]["delta"] == final["result"]["text"]


def test_six_sse_and_course_io_cannot_block_cancel_receipt(tmp_path, monkeypatch):
    writing, release, worker = Event(), Event(), Event()

    def manage(data, action, **params):
        assert action == "course_status" and params["course"] == "B"
        writing.set()
        assert release.wait(8)
        return {"ok": True}

    def model(data, cancel, **kw):
        assert cancel.wait(8)
        assert worker.wait(8)
        return {"text": "must not leak"}

    monkeypatch.setattr(web, "handle", manage)
    monkeypatch.setattr(web, "model", model)
    with web.server(tmp_path, 0) as server, ExitStack() as stack:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        stack.callback(thread.join, 2)
        stack.callback(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}"

        def post(action, **args):
            data = json.dumps(dict(action=action, **args)).encode()
            with urlopen(Request(url + "/api", data, {"Content-Type": "application/json"}), timeout=5) as response:
                return json.load(response)

        key = post("start", course="A", task="tutor_live", operation_id="test-sse-io-1")["job"]
        for _ in range(6):
            stream = stack.enter_context(urlopen(f"{url}/events/{key}?format=sse", timeout=4))
            assert stream.readline() == b"event: status\n"
        with ThreadPoolExecutor(2) as pool:
            manage_request = pool.submit(post, "course_status", course="B")
            try:
                assert writing.wait(3)
                cancel = pool.submit(post, "cancel", job=key)
                assert cancel.result(timeout=1)["state"] == "cancel_requested"
                assert not manage_request.done()
            finally:
                release.set()
                worker.set()
            assert manage_request.result()["ok"]
        assert wait(server.jobs, key)["state"] == "cancelled"


def test_single_operation_commit_wins_late_cancel_and_duplicate_start(tmp_path, monkeypatch):
    started, release = Event(), Event()
    calls = []

    def run(data, **kwargs):
        calls.append(1)
        operations.begin_commit()
        started.set()
        assert release.wait(4)
        return {"version": 42}

    monkeypatch.setattr(web, "run_index", run)
    jobs = web.Jobs(tmp_path)
    args = dict(task="index", course="A", operation_id="same-operation")
    receipt = jobs.start(args)
    assert receipt["state"] == "accepted" and started.wait(3)
    key = receipt["job"]
    assert jobs.start(args)["job"] == jobs.start(args | dict(operation_id="second-operation"))["job"] == key
    with pytest.raises(ValueError):
        jobs.start(args | dict(course="B"))
    assert jobs.poll(key, True)["state"] == "committing"
    release.set()
    assert wait(jobs, key)["state"] == "completed"
    assert jobs.poll(key, True)["result"]["version"] == 42
    assert jobs.start(args)["job"] == key and calls == [1]


@pytest.mark.parametrize("before_start", [True, False])
def test_pending_duplicate_withdrawal_does_not_cancel_original(tmp_path, monkeypatch, before_start):
    started, release = Event(), Event()
    calls = []

    def index(data, **kwargs):
        calls.append(1)
        started.set()
        assert release.wait(5)
        operations.begin_commit()
        return {"version": 1}

    monkeypatch.setattr(web, "run_index", index)
    jobs = web.Jobs(tmp_path)
    owner = jobs.start(dict(task="index", operation_id="owner-request"))
    key = owner["job"]
    try:
        assert started.wait(3)
        alias = "duplicate-request"
        if before_start:
            assert jobs.poll(None, True, operation_id=alias)["state"] == "cancel_requested"
        duplicate = jobs.start(dict(task="index", operation_id=alias))
        if before_start:
            assert duplicate["state"] == "cancelled" and duplicate["job"] != key
        else:
            assert duplicate["job"] == key and duplicate["operation_id"] == "owner-request"
            assert jobs.poll(None, True, operation_id=alias)["shared"]
        assert jobs.poll(key, False)["state"] == "running"
        assert not jobs.table[key].stop.is_set()
    finally:
        release.set()
    assert wait(jobs, key)["result"] == {"version": 1} and calls == [1]


def test_early_withdrawal_and_pause_require_actual_confirmation(tmp_path, monkeypatch):
    start, checkpoint, calls = Event(), Event(), []

    def index(data, progress, **kwargs):
        calls.append(1)
        start.set()
        assert checkpoint.wait(5)
        progress("map", 2, 4, "")
        operations.begin_commit()
        return {"published": True}

    monkeypatch.setattr(web, "run_index", index)
    jobs = web.Jobs(tmp_path)
    args = dict(task="index", operation_id="test-pause-01")
    assert jobs.poll(None, True, operation_id=args["operation_id"])["state"] == "cancel_requested"
    assert jobs.start(args)["state"] == "cancelled" and not calls
    key = jobs.start(args | dict(operation_id="test-pause-02"))["job"]
    assert start.wait(3)
    pending = jobs.poll(key, False, "pause")
    assert pending["pause_requested"] and not pending["paused"]
    checkpoint.set()
    with jobs.lock:
        assert jobs.lock.wait_for(lambda: jobs.table[key].paused, 3)
    assert jobs.poll(key, False)["paused"]
    assert jobs.poll(key, True)["state"] == "cancel_requested"
    assert wait(jobs, key)["state"] == "cancelled" and calls == [1]


@pytest.mark.parametrize("exc,code", [(ValueError("Refresh stale check"), "stale_check"),
                                      (index_scope.Changed(), "index_preview_required"),
                                      (TimeoutError(), "timeout")])
def test_job_failures_are_actionable_without_exposing_input(tmp_path, monkeypatch, exc, code):
    def fail(data, **kw):
        raise exc

    monkeypatch.setattr(web, "model", fail)
    jobs = web.Jobs(tmp_path)
    jobs.log_path = tmp_path / "events.jsonl"
    key = jobs.start(dict(task="test", message="PRIVATE", operation_id="failure-test-01"))["job"]
    result = wait(jobs, key)
    assert result["state"] == "failed" and result["result"]["code"] == code
    operations._records.join()
    events = jobs.log_path.read_text()
    assert "PRIVATE" not in events and "failure-test-01" in events


def test_long_session_retires_old_receipts_but_protects_attached_jobs(tmp_path):
    jobs = web.Jobs(tmp_path)
    jobs.MAX_JOBS = 3
    jobs.MAX_EXPIRED = 8

    def withdrawn(op):
        jobs.poll(None, True, operation_id=op)
        return jobs.start(dict(task="test", operation_id=op))["job"]

    attached = withdrawn("attached-1")
    jobs.table[attached].listeners = 1
    for n in range(40):
        withdrawn(f"operation-{n}")
    assert len(jobs.ids) == len(jobs.table) == 3
    assert len(jobs.expired) == 8
    assert jobs.poll(None, False, operation_id="attached-1")["job"] == attached
    with pytest.raises(LookupError, match="expired"):
        jobs.start(dict(task="test", operation_id="operation-37"))
    jobs.detach(jobs.table[attached])
    with jobs.exclusive():
        pass
    assert not jobs.ids and not jobs.table
    with pytest.raises(LookupError, match="expired"):
        jobs.start(dict(task="test", operation_id="attached-1"))


def test_alias_pressure_preserves_active_owner_and_accepted_withdrawals(tmp_path, monkeypatch):
    release = Event()

    def index(data, **kwargs):
        assert release.wait(5)
        return {"ok": True}

    monkeypatch.setattr(web, "run_index", index)
    jobs = web.Jobs(tmp_path)
    jobs.MAX_ALIASES = jobs.MAX_WITHDRAWN = jobs.MAX_JOBS = 1
    owner = jobs.start(dict(task="index", operation_id="owner-ticket"))
    key = owner["job"]
    alias = dict(task="index", operation_id="alias-ticket")
    try:
        assert jobs.start(alias)["job"] == key
        with pytest.raises(web.JobsBusy):
            jobs.start(dict(task="index", operation_id="more-aliases"))
        assert jobs.start(alias)["job"] == key
        assert jobs.poll(None, True, operation_id="alias-ticket")["shared"]
        assert not jobs.table[key].stop.is_set()
        for _ in range(2):
            jobs.poll(None, True, operation_id="withdraw-ticket")
        with pytest.raises(web.JobsBusy):
            jobs.poll(None, True, operation_id="more-cancels")
        with pytest.raises(web.JobsBusy):
            jobs.start(dict(task="test", operation_id="withdraw-ticket"))
    finally:
        release.set()
    assert wait(jobs, key)["state"] == "completed"
    assert jobs.start(dict(task="test", operation_id="withdraw-ticket"))["state"] == "cancelled"
    assert not jobs.withdrawn and set(jobs.ids) == {"withdraw-ticket"}
    with pytest.raises(LookupError, match="expired"):
        jobs.start(alias)
