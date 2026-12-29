"""Exercise the live classroom against the real tutor storage, guards and grading."""

from contextlib import closing
from datetime import date, timedelta
from threading import Event
import json

import pytest

from cram_coach import providers, service, web
from cram_coach.db import connect


@pytest.fixture
def course(tmp_path):
    service.handle(tmp_path, "demo")
    # This suite exercises the original three-section lecture and live stream.
    service.handle(tmp_path, "study_settings", "Orbit", study_mode="deep")
    return tmp_path


def start(path, name="Orbit", cid=1):
    return service.handle(path, "tutor_live", name, id=cid)


def send(path, state, intent, message="", *, online=False, **options):
    session = state["session"]
    run = service.model if online else service.handle
    return run(
        path,
        "tutor_live",
        session["course"],
        session_id=session["id"],
        last_turn_id=state["turns"][-1]["id"],
        intent=intent,
        message=message,
        **options,
    )


def test_local_bank_exhaustion_keeps_original_without_model(course, monkeypatch):
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("unexpected AI"))
    initial = start(course, "Atlas", 3)
    assert initial["live"]["bank_size"] == 1
    for online in (False, True):
        out = send(course, initial, "bank", online=online)
        assert out["local_exhausted"] is True and out["pool_count"] == 1
        assert out["provider"] == "offline"
        assert out["live"]["bank_remaining"] == 0 and not out["live"]["can_draw_bank"]
        assert out["turns"] == initial["turns"]
        assert out["live"]["check"] == initial["live"]["check"]
    assert start(course, "Atlas", 3) == initial


def test_local_rotation_never_recycles_retired_checks(course, monkeypatch):
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("unexpected AI"))
    service.handle(course, "study_settings", "Orbit", study_mode="cram")
    with closing(connect(course)) as db, db:
        db.executemany(
            """INSERT INTO questions(course,concept_id,page_id,stem,answer)
               VALUES('Orbit',1,1,?,?)""",
            [(f"3 × {i} = ?", str(3 * i)) for i in range(10, 21)],
        )
    state = start(course)
    size = state["live"]["bank_size"]
    assert size > 5
    seen = {state["live"]["check"]["question_id"]}
    for remaining in reversed(range(size - 1)):
        state = send(course, state, "bank", online=True)
        assert state["pool_count"] == size and not state["local_exhausted"]
        assert state["live"]["bank_remaining"] == remaining
        assert state["live"]["can_draw_bank"] == bool(remaining)
        qid = state["live"]["check"]["question_id"]
        assert qid not in seen
        seen.add(qid)
    out = send(course, start(course), "bank")
    assert out["local_exhausted"] and out["pool_count"] == len(seen)
    assert out["turns"] == state["turns"]


def test_stop_drops_late_prose_and_allows_immediate_replacement(course, monkeypatch):
    jobs = web.Jobs(course)
    initial = start(course)
    entered, release = Event(), Event()

    def slow(data, task, material, cancel, *, instruction, on_delta):
        if material["student"] == "old":
            on_delta("early")
            entered.set()
            assert release.wait(5)
            on_delta("late")
            return dict(provider="agy", text="earlylate", partial=True)
        on_delta("replacement")
        return dict(provider="agy", text="replacement")

    monkeypatch.setattr(providers, "run", slow)
    req = dict(task="tutor_live", course="Orbit", intent="ask", message="old",
               session_id=initial["session"]["id"], last_turn_id=initial["turns"][-1]["id"])
    key = jobs.start(req)["job"]
    old = jobs.table[key]
    try:
        assert entered.wait(3)
        assert jobs.poll(key, True)["state"] == "cancel_requested"
        new = jobs.start(req | dict(message="new"))["job"]
        with jobs.lock:
            assert jobs.lock.wait_for(lambda: jobs.table[new].result is not None, 3)
        assert jobs.poll(new, False)["state"] == "done"
    finally:
        release.set()
    with jobs.lock:
        assert jobs.lock.wait_for(lambda: old.result is not None, 3)
    assert not old.chunks and old.result == {"cancelled": True}
    assert list(jobs.events(old)) == [{"state": "cancelled"}]
    saved = start(course)
    assert saved["turns"][-1]["content"].startswith("replacement")
    assert saved["turns"][:-2] == initial["turns"]
    assert saved["live"]["check"] == initial["live"]["check"]


def test_open_checks_before_writing_and_legacy_isolation(course):
    service.handle(course, "coach_mode", "Orbit", coach_mode="strict")
    initial = start(course)
    assert initial == start(course)
    assert "乘法" in initial["turns"][0]["content"]
    assert initial["live"]["sources"][0]["cite"] == "(questions.md p.3)"
    assert initial["live"]["check"]["stem"] == "3 × 4 = ?"
    assert initial["live"]["check"]["kind"] == "bank"
    assert "answer" not in initial["live"]["check"]
    assert "12" not in initial["turns"][0]["content"]
    assert not initial["practice_unlocked"]
    assert not service.handle(course, "review_queue", "Orbit")["cards"]
    for invalid in ("skip", "next", "reveal", "retry"):
        with pytest.raises(ValueError):
            send(course, initial, invalid)
    for name in ("tutor_reply", "tutor_next", "tutor_followup"):
        with pytest.raises(ValueError):
            service.handle(
                course, name, "Orbit", session_id=initial["session"]["id"], message="12"
            )
    with pytest.raises(LookupError):
        service.handle(
            course,
            "tutor_live",
            "Harbor",
            session_id=initial["session"]["id"],
            intent="next",
        )
    assert start(course)["turns"] == initial["turns"]


def test_wrong_retry_persist_and_release_cards_once(course):
    state = start(course)
    mistake = send(course, state, "answer", "7")
    assert (
        mistake["turns"][-1]["kind"] == "hint"
        and "12" not in mistake["turns"][-1]["content"]
    )
    with pytest.raises(ValueError):
        send(course, state, "answer", "12")
    state = send(course, mistake, "answer", "11")
    assert state["live"]["can_reveal"]
    state = send(course, state, "reveal")
    assert "12" in state["turns"][-1]["content"] and state["live"]["phase"] == "check"
    assert not service.handle(course, "review_queue", "Orbit")["cards"]
    for response in ("12", "数出每排格数；乘以排数", "a × b"):
        state = send(course, state, "answer", response)
        if state["live"]["phase"] == "passed":
            assert not service.handle(course, "review_queue", "Orbit")["cards"]
            state = send(course, state, "next")
            assert state["live"]["phase"] == "check"
    saved = start(course)
    assert saved["session"]["status"] == "completed"
    assert saved["live"]["phase"] == "complete"
    assert saved["turns"] == state["turns"] and saved["practice_unlocked"]
    with closing(connect(course)) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM attempts WHERE qid=1 AND score=0 AND assisted"
            ).fetchone()[0]
            == 1
        )
        assert db.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 0
        assert (
            db.execute("SELECT lesson_passed FROM concepts WHERE id=1").fetchone()[0]
            == 1
        )
        before = list(
            db.execute("SELECT id,card_type FROM scheduled_cards WHERE course='Orbit'")
        )
        assert {r[1] for r in before} >= {"lesson_core", "lesson_pitfall", "question"}
        send(course, saved, "ask", "思路呢？")
        assert before == list(
            db.execute("SELECT id,card_type FROM scheduled_cards WHERE course='Orbit'")
        )


def test_free_listening_then_makeup_without_invented_success(course):
    service.handle(course, "coach_mode", "Orbit", coach_mode="free")
    state = start(course)
    for _ in range(3):
        state = send(course, state, "skip")
    assert state["live"]["phase"] == "listened" and state["live"]["skipped"] == [
        1,
        2,
        3,
    ]
    assert state["session"]["status"] == "active"
    assert not service.handle(course, "review_queue", "Orbit")["cards"]
    service.handle(course, "coach_mode", "Orbit", coach_mode="strict")
    for answer in ("12", "数出每排格数；乘以排数", "a × b"):
        state = send(course, state, "retry")
        state = send(course, state, "answer", answer)
    assert state["live"]["phase"] == "complete" and state["live"]["skipped"] == []


def test_live_stream_before_commit_scope_reteach_and_cancel(course, monkeypatch):
    state = send(course, start(course), "answer", "7")
    service.handle(course, "note", "Orbit", id=1, note="PRIVATE NOTE")
    service.handle(
        course, "setup", "Orbit", exam=(date.today() + timedelta(days=2)).isoformat()
    )
    events, calls = [], []

    def fake(data, task, material, cancel, *, instruction, on_delta):
        calls.append((material, instruction))
        assert task == "tutor_live" and material["depth"] == "deep"
        assert material["recent_mistakes"][0]["response"] == "7"
        assert material["current_check"]["stem"] == "3 × 4 = ?"
        assert "PRIVATE NOTE" not in str(material) and "Harbor" not in str(material)
        assert "answer" not in material["current_check"]
        on_delta("分成两排。")
        assert events[-1] == "分成两排。"
        with closing(connect(data)) as db:
            db.execute("BEGIN IMMEDIATE")
            assert (
                db.execute("SELECT max(id) FROM tutor_turns").fetchone()[0]
                == state["turns"][-1]["id"]
            )
        if material["student"] == "停止":
            cancel.set()
        on_delta("每排一样多。")
        return dict(provider="doubao", text="⚠️ 分成两排。每排一样多。")

    monkeypatch.setattr(providers, "run", fake)
    for intent in ("teach", "simplify", "example", "ask"):
        state = send(
            course, state, intent, "为什么", online=True, on_delta=events.append
        )
        assert (
            state["provider"] == "doubao"
            and "questions.md p." in state["turns"][-1]["content"]
        )
        assert events[-2:] == ["分成两排。", "每排一样多。"]
        assert state["session"]["current_step"] == 1
    assert len({x[1] for x in calls}) == 4
    assert "分成两排" in str(calls[-1][0]["previous"])
    assert (
        send(course, state, "ask", "停止", online=True, on_delta=events.append)["error"]
        == "Cancelled"
    )
    assert start(course)["turns"] == state["turns"]
    assert events[-1] == "分成两排。"


def test_hints_never_stream_split_answer_or_bridge_prompt(course, monkeypatch):
    events = []

    def fake(data, task, material, cancel, *, instruction, on_delta):
        if material["request"] == "hint":
            for part in ("先圈出排数。", "结果是 1", "2。"):
                on_delta(part)
            return dict(provider="codex", text="先圈出排数。结果是 12。")
        return dict(provider="offline", text="PRIVATE PROMPT", warning="No connection")

    monkeypatch.setattr(providers, "run", fake)
    state = send(
        course, start(course), "answer", "9", online=True, on_delta=events.append
    )
    assert "12" not in "".join(events) and "12" not in state["turns"][-1]["content"]
    assert state["live"]["phase"] == "check"
    state = send(course, state, "simplify", online=True, on_delta=events.append)
    assert state["provider"] == "offline"
    assert "PRIVATE PROMPT" not in str(state) + "".join(events)


def test_reconnect_job_scoped_and_pause(course, monkeypatch):
    jobs = web.Jobs(course)
    state = start(course)
    entered, release = Event(), Event()

    def fake(data, task, material, cancel, *, instruction, on_delta=None):
        if material["request"] == "generate_check":
            assert on_delta is None
            return dict(provider="claude", text="{}")
        on_delta("第一段")
        entered.set()
        assert release.wait(10)
        return dict(provider="claude", text="第一段")

    monkeypatch.setattr(providers, "run", fake)
    req = dict(
        task="tutor_live",
        course="Orbit",
        session_id=state["session"]["id"],
        last_turn_id=state["turns"][-1]["id"],
        intent="teach",
    )
    key = jobs.start(req)["job"]
    try:
        assert entered.wait(10)
        assert jobs.active({}) == {"jobs": []}
        assert jobs.active(req | {"course": "Harbor"}) == {"jobs": []}
        assert jobs.active(req)["jobs"][0]["job"] == key
        with pytest.raises(ValueError):
            jobs.start(req)
        for _ in range(2):
            assert next(jobs.events(jobs.table[key])) == {"delta": "第一段"}
    finally:
        release.set()
    assert list(jobs.events(jobs.table[key]))[-1]["state"] == "done"
    assert jobs.active(req) == {"jobs": []}
    assert json.dumps(start(course), ensure_ascii=False).count("第一段") == 1


def test_small_remote_budget_preserves_local_plan_and_answer_context(
    course, monkeypatch
):
    providers.save(course, {"context_limit": 60})
    state = start(course)
    assert len(state["live"]["sections"]) == 3
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("over budget"))
    state = send(course, state, "teach", online=True)
    assert state["provider"] == "offline" and "预算" in state["warning"]
    assert "乘法" in state["turns"][-1]["content"]
    state = send(course, state, "answer", "7")
    assert state["turns"][-2]["meta"]["check_prompt"] == "3 × 4 = ?"
    state = send(course, state, "answer", "9")
    assert state["turns"][-1]["content"] != state["turns"][-3]["content"]
    with closing(connect(course)) as db:
        assert (
            db.execute(
                "SELECT count FROM memories WHERE course='Orbit' AND layer='L2' AND kind='live_miss'"
            ).fetchone()[0]
            == 2
        )


def test_material_includes_second_file_after_long_deck(course):
    with closing(connect(course)) as db:
        page = db.execute("SELECT file_id FROM pages WHERE id=1").fetchone()[0]
        for i in range(36):
            pid = db.execute(
                """INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                   VALUES('Orbit',?,'deck.md',?,'测量',?,'')""",
                (page, i + 100, f"第{i}个面积计算要点"),
            ).lastrowid
            db.execute(
                "INSERT INTO concept_pages(concept_id,page_id,position) VALUES(1,?,?)",
                (pid, i + 10),
            )
        db.execute(
            "UPDATE pages SET file_id=NULL,filename='statute.md',body='适用边界。' WHERE id=3"
        )
        db.commit()
    assert any("statute.md" in src["cite"] for src in start(course)["live"]["sources"])


def test_one_paper_page_tracks_only_the_current_topic_after_recompile(course):
    with closing(connect(course)) as db, db:
        db.execute("UPDATE questions SET concept_id=1 WHERE id=1")
        db.execute(
            """UPDATE pages SET body='已知面积公式。\n3 × 4 = ?\n周长的计算条件是什么？\n答案：PRIVATE' WHERE id=1"""
        )
        db.execute(
            """INSERT INTO questions(course,page_id,concept_id,stem,answer)
                VALUES('Orbit',1,2,'周长的计算条件是什么？','PRIVATE')"""
        )
    first = start(course)
    quote = first["live"]["sources"][0]["quote"]
    assert "已知面积公式" in quote and "3 × 4" in quote
    assert "周长" not in str(first["live"]) and "PRIVATE" not in str(first)
    with closing(connect(course)) as db, db:
        db.execute("UPDATE questions SET concept_id=2 WHERE id=1")
    refreshed = start(course)
    assert refreshed["session"]["id"] != first["session"]["id"]
    assert "3 × 4" not in str(refreshed["live"])
    with pytest.raises(LookupError):
        send(course, first, "answer", "12")
