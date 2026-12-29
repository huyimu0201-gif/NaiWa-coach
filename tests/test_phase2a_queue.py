"""Exercise queued classroom sends through the job registry and offline tutor."""

from threading import Event
import time

import pytest

from cram_coach import service, web


@pytest.fixture
def queue(tmp_path, monkeypatch):
    state = service.handle(tmp_path, "sample_trial")
    jobs = web.Jobs(tmp_path)
    jobs.log_path = tmp_path / "events.jsonl"
    first = dict(task="tutor_live", course=state["session"]["course"], intent="ask",
                 session_id=state["session"]["id"], scope_id=state["scope_id"],
                 check_id=state["live"]["check"]["check_id"], last_turn_id=state["turns"][-1]["id"],
                 offline=True, message="first", operation_id="queue-first")
    entered, release = Event(), Event()
    calls = []
    # Multiple sends can start in one clock tick. The registry must serialize
    # them even if their timestamps are indistinguishable.
    original, tick = web.Job, time.monotonic()
    monkeypatch.setattr(web, "Job", lambda **kw: original(started=tick, **kw))

    def hold_first(*args, **kwargs):
        calls.append((kwargs["message"], kwargs["last_turn_id"]))
        if kwargs["message"] == "first":
            entered.set()
            assert release.wait(10)
        return service.model(*args, **kwargs)

    monkeypatch.setattr(web, "model", hold_first)
    jobs.start(first)
    try:
        assert entered.wait(5)
        yield jobs, first, release, calls
    finally:
        release.set()
        with jobs.lock:
            assert jobs.lock.wait_for(lambda: all(j.result is not None for j in jobs.table.values()), 10)


def after(parent, text):
    return parent | dict(operation_id="queue-" + text, message=text, after_operation_id=parent["operation_id"])


def finished(jobs, request):
    with jobs.lock:
        job = jobs.table[jobs.ids[request["operation_id"]]]
        assert jobs.lock.wait_for(lambda: job.result is not None, 10)
        return job.state()


def test_one_successor_per_turn_and_idempotent_reconnect(queue):
    jobs, first, release, calls = queue
    second = after(first, "second")
    third = after(second, "third")
    receipt = jobs.start(second)
    assert jobs.start(second) == receipt
    with pytest.raises(ValueError, match="parameters changed"):
        jobs.start(second | dict(message="changed"))
    with pytest.raises(ValueError, match="stale queued"):
        jobs.start(after(first, "duplicate"))
    jobs.start(third)
    pending = jobs.active(first)["jobs"]
    assert [j.get("after_operation_id") for j in pending] == [None, "queue-first", "queue-second"]
    assert jobs.poll(receipt["job"], False)["after_operation_id"] == "queue-first"
    initial = next(jobs.events(jobs.table[receipt["job"]], named=True))
    assert initial["state"] == "accepted" and initial["after_operation_id"] == "queue-first"
    assert calls == [("first", first["last_turn_id"])]
    release.set()
    results = [finished(jobs, request) for request in (first, second, third)]
    assert all(r["state"] == "completed" for r in results)
    assert calls == [("first", first["last_turn_id"]),
                     ("second", results[0]["result"]["turns"][-1]["id"]),
                     ("third", results[1]["result"]["turns"][-1]["id"])]
    assert [t["content"] for t in results[-1]["result"]["turns"] if t["role"] == "user"] == [
        "first", "second", "third"
    ]
    assert jobs.start(second)["job"] == receipt["job"]
    with pytest.raises(ValueError, match="stale queued"):
        jobs.start(after(second, "late-duplicate"))


def test_cancel_waiting_question_does_not_reparent_its_successor(queue):
    jobs, first, release, calls = queue
    second = after(first, "second")
    third = after(second, "third")
    jobs.start(second)
    jobs.start(third)
    assert jobs.poll(None, True, operation_id=second["operation_id"])["state"] == "cancel_requested"
    assert finished(jobs, second)["state"] == "cancelled"
    assert finished(jobs, third)["result"]["code"] == "stale_check"
    assert jobs.poll(None, False, operation_id=first["operation_id"])["state"] == "running"
    replacement = after(first, "replacement")
    jobs.start(replacement)
    release.set()
    assert finished(jobs, replacement)["state"] == "completed"
    assert [name for name, _ in calls] == ["first", "replacement"]


def test_cancel_running_question_releases_queue_before_worker_returns(queue):
    jobs, first, release, calls = queue
    second = after(first, "second")
    jobs.start(second)
    assert jobs.poll(None, True, operation_id=first["operation_id"])["state"] == "cancel_requested"
    assert finished(jobs, second)["result"]["code"] == "stale_check"
    # The old worker is still blocked and cannot publish over the replacement.
    replacement = first | dict(message="replacement", operation_id="queue-replacement")
    jobs.start(replacement)
    assert finished(jobs, replacement)["state"] == "completed"
    release.set()
    assert finished(jobs, first)["state"] == "cancelled"
    assert [name for name, _ in calls] == ["first", "replacement"]


def test_changed_scope_or_check_never_sends_the_queued_text(queue):
    jobs, first, release, calls = queue
    second = after(first, "second")
    for changed in (dict(course="Other"), dict(session_id=first["session_id"] + 1)):
        with pytest.raises(ValueError, match="preceding"):
            jobs.start(second | changed)
    jobs.start(second | dict(scope_id="different"))
    release.set()
    assert finished(jobs, second)["result"]["code"] == "stale_check"
    third = after(first, "third") | dict(check_id="changed")
    jobs.start(third)
    assert finished(jobs, third)["result"]["code"] == "stale_check"
    assert calls == [("first", first["last_turn_id"])]
