"""Acceptance at the actual HTTP service / provider boundary, with synthetic libraries."""

from contextlib import closing
from hashlib import sha256
import json
import re
import threading

import pytest

from cram_coach import db, engine, media, providers, service, snapshots, verification
from cram_coach.demo_data import diagram


def act(data, state, intent, *, online=False, **args):
    run = service.model if online else service.handle
    return run(data, "tutor_live", state["session"]["course"], intent=intent,
               scope_id=state["scope_id"], session_id=state["session"]["id"],
               last_turn_id=state["turns"][-1]["id"], check_id=state["live"]["check"]["check_id"],
               **args)


@pytest.mark.parametrize("repetitions", [1, 250])
def test_teacher_preserves_history_and_reclaims_pinned_space_only_when_needed(tmp_path, monkeypatch, repetitions):
    service.handle(tmp_path, "demo")
    state = service.handle(tmp_path, "tutor_live", "Orbit", id=1)
    seen = []

    def teach(data, task, material, cancel, **opts):
        seen.append(material)
        return dict(provider="agy", text="每格一样大，才能比较。" * repetitions)

    # With 250 repetitions a second copy pushes the original handout out of the budget.
    monkeypatch.setattr(providers, "context_budget", lambda *_: 5500)
    monkeypatch.setattr(providers, "run", teach)
    state = act(tmp_path, state, "teach", online=True, defer_check=True)
    parent = state["turns"][-1]
    selected = dict(turn_id=parent["id"], span=dict(start=0, end=3), quote=parent["content"][:3])
    result = act(tmp_path, state, "ask", online=True, message="这个条件为什么必要？", selection=selected)
    captured = seen[-1]
    assert captured["parent_text"] == parent["content"]
    assert captured["selection"]["quote"] == selected["quote"]
    assert captured["student"] == "这个条件为什么必要？"
    assert captured["current_check"]["stem"] == state["live"]["check"]["stem"]
    assert "_parent_index" not in captured
    copies = [t for t in captured["previous"] if t["text"] == parent["content"]]
    assert len(copies) == (1 if repetitions == 1 else 0)
    assert any(t["text"] == state["turns"][0]["content"] for t in captured["previous"])
    assert result["context_manifest"]["requests"][0]["history_count"] == len(captured["previous"])
    assert any(t["id"] == parent["id"] for t in result["turns"])


def deck(data):
    service.handle(data, "setup", "课", study_mode="deep")
    with closing(db.connect(data)) as conn, conn:
        conn.execute("INSERT INTO files(id,course,path) VALUES(1,'课','old.md')")
        for title in "ABC":
            conn.execute("INSERT INTO concepts(course,title,chapter) VALUES('课',?,'统一章节')", (title,))
        for num in range(1, 46):
            body = f"先读这一段普通的章节内容 {num}。"
            if num == 45:
                body = "序" * 6200 + "\n唯一星轨的公式 F=m×a。下一句。"
            conn.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                VALUES('课',1,'old.md',?,'A',?,'')""", (num, body))
            conn.execute("INSERT INTO concept_pages VALUES(1,?,?)", (num, num))
        conn.execute("INSERT INTO concept_pages VALUES(2,1,1)")
        conn.execute("INSERT INTO concept_pages VALUES(3,2,1)")
    return service.handle(data, "tutor_live", "课", id=1)


def test_thread_can_omit_open_lesson_without_losing_older_visits_or_counts(tmp_path):
    lesson = deck(tmp_path)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO concept_messages(concept_id,role,content) VALUES(1,'user','旧问题')")
        other = conn.execute("""INSERT INTO tutor_sessions(course,concept_id,current_step,status,lesson_json)
                                VALUES('课',1,1,'completed','{}')""").lastrowid
        conn.execute("""INSERT INTO tutor_turns(session_id,step,role,kind,content,meta_json)
                        VALUES(?,1,'assistant','teach','另一次讲解','{}')""", (other,))
    lesson = act(tmp_path, lesson, "ask", message="公式的含义？", offline=True)
    sid = lesson["session"]["id"]
    full = service.handle(tmp_path, "tutor_thread", "课", concept_id=1)
    history = service.handle(tmp_path, "tutor_thread", "课", concept_id=1, exclude_session_id=sid)
    assert history["messages"] == [m for m in full["messages"] if m["session_id"] != sid]
    assert {m["session_id"] for m in history["messages"]} == {None, other}
    assert [m["source_id"] for m in full["messages"] if m["session_id"] == sid] == [
        t["id"] for t in lesson["turns"]
    ]
    for field in ("rounds", "revision", "conversation_id", "progression", "scope_id"):
        assert history[field] == full[field]
    with pytest.raises(ValueError, match="exclude_session_id"):
        service.handle(tmp_path, "tutor_thread", "课", concept_id=1, exclude_session_id=True)


def test_lossless_followup_and_next_import_use_actual_transport(tmp_path, monkeypatch):
    state = deck(tmp_path)
    assert state["live"]["practice_only"] and state["truncated"]
    assert not state["context_manifest"]["sent"]
    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_CORE_MODEL", "teacher")
    captured = []

    class Local:
        def __init__(self, *args, **kwargs):
            pass

        def complete(self, prompt, cancel, on_delta):
            raw = re.search(r"<<<MATERIAL \w+\n(.*)\nMATERIAL \w+>>>", prompt, re.S)[1]
            material = json.loads(raw)
            captured.append(material)
            return "原文见 " + material["sources"][0]["cite"]

    monkeypatch.setattr(providers, "LocalProvider", Local)
    for message in ("第 45 页的唯一星轨", "F=m×a"):
        state = act(tmp_path, state, "ask", message=message, online=True)
        material = captured[-1]
        source = material["sources"][0]
        assert source["quote"] == "唯一星轨的公式 F=m×a。" and source["num"] == 45
        assert source["span"]["start"] == 6201 and source["file_id"] == 1
        assert "days_remaining" not in material["intake"]
        receipt = state["context_manifest"]
        assert receipt == state["turns"][-1]["meta"]["context_manifest"]
        [request] = receipt["requests"]
        encoded = json.dumps(material, ensure_ascii=False, separators=(",", ":"))
        assert request["material_sha256"] == sha256(encoded.encode()).hexdigest()
        assert request["characters"] == len(encoded)
        assert request["history_count"] == len(material["previous"])
        assert request["fields"] == sorted(material)
        assert request["model"] == "teacher" and request["provider"] == "local"
        assert [s["page_id"] for s in request["sources"]] == [s["page_id"] for s in material["sources"]]
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO files(id,course,path) VALUES(2,'课','new.md')")
        conn.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                        VALUES('课',2,'new.md',46,'新增','下一问可见 NewUnique456。','')""")
    new = act(tmp_path, state, "ask", message="NewUnique456", online=True)
    assert state["session"]["id"] == new["session"]["id"]
    ref = new["turns"][-1]["meta"]["citations"][0]
    assert ref["file_id"] == 2 and ref == captured[-1]["sources"][0]
    assert new["source_changes"] == dict(baseline_known=True, added_file_ids=[2], removed_file_ids=[])
    assert service.handle(tmp_path, "source_resolve", "课", reference=ref)["quote"] == ref["quote"]
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE pages SET body='修订后' WHERE file_id=2")
    with pytest.raises(ValueError):
        service.handle(tmp_path, "source_resolve", "课", reference=ref)
    old = service.handle(tmp_path, "tutor_thread", "课", concept_id=1)
    stale = old["messages"][-1]["citations"][0]
    assert not stale["verified"] and stale["match"] == "unverified"
    assert all(stale[k] == ref[k] for k in ("quote", "file_id", "page_id", "source_revision", "span"))
    assert old["conversation_id"] == new["conversation_id"]


def test_manual_sequence_and_per_attempt_drafts_survive_restore(tmp_path):
    state = deck(tmp_path)
    scope = state["scope_id"]
    result = service.handle(tmp_path, "outline_order", "课", scope_id=scope, concept_id=1,
                            order=[1, 3, 2], order_revision=state["progression"]["order_revision"])
    assert result["next_concept_id"] == 3
    assert [n["id"] for n in service.handle(tmp_path, "outline", "课")["concepts"]] == [1, 3, 2]
    assert service.handle(tmp_path, "tutor_live", "课", id=1)["progression"]["next_concept_id"] == 3
    assert service.handle(tmp_path, "tutor_live", "课", id=3)["progression"]["next_concept_id"] == 2
    end = service.handle(tmp_path, "tutor_live", "课", id=2)["progression"]
    assert end["complete"] and end["next_concept_id"] is None
    key = dict(session_id=state["session"]["id"], check_id=state["live"]["check"]["check_id"],
               purpose="ask", scope_id=scope, attempt=0)
    for i in range(10):
        service.handle(tmp_path, "tutor_draft", "课", **key, text="原稿" + str(i), anchor=str(i), revision=0)
    with pytest.raises(ValueError, match="stale draft"):
        service.handle(tmp_path, "tutor_draft", "课", **key, text="晚到", anchor="0", revision=0)
    with pytest.raises(LookupError):
        service.handle(tmp_path, "tutor_draft", "课", **(key | {"scope_id": "wrong"}))
    assert not service.handle(tmp_path, "tutor_draft", "课", **(key | {"attempt": 1}), anchor="1")["draft"]
    assert len(service.handle(tmp_path, "study_batch", "课", minutes=10)["drafts"]) == 10
    dest = tmp_path / "restored"
    snapshots.restore(dest, snapshots.backup(tmp_path, "课"), "课")
    restored = service.handle(dest, "outline_order", "课")
    assert restored["order"] == [1, 3, 2]
    for i in reversed(range(10)):
        result = service.handle(dest, "tutor_draft", "课", **(key | dict(scope_id=restored["scope_id"])), anchor=str(i))
        assert result["draft"]["text"] == "原稿" + str(i)


def test_trial_selection_branch_and_attempt_provenance(tmp_path, monkeypatch):
    monkeypatch.setattr(providers, "run", lambda *a, **k: pytest.fail("unexpected transmission"))
    trial = service.handle(tmp_path, "sample_trial")
    assert trial["session"]["course"] == "Atlas"
    [turn] = trial["turns"]
    assert turn["meta"]["collapsible"] and turn["meta"]["exercise"]["kind"] == "bank"
    ref = turn["meta"]["citations"][0]
    assert service.handle(tmp_path, "source_resolve", "Atlas", reference=ref)["verified"]
    state = act(tmp_path, trial, "ask", message="这句话怎么理解？", selection=ref, parent_turn_id=turn["id"])
    assert state["session"]["id"] == trial["session"]["id"]
    assert state["turns"][-1]["meta"]["selection"]["quote"] == ref["quote"]
    quote = dict(turn_id=turn["id"], span=dict(start=0, end=10), quote=turn["content"][:10])
    with pytest.raises(ValueError):
        act(tmp_path, state, "ask", message="?", selection=quote | {"quote": "invented"})
    state = act(tmp_path, state, "ask", message="请再说一遍", selection=quote)
    assert state["turns"][-1]["meta"]["parent_turn_id"] == turn["id"]
    state = act(tmp_path, state, "hint")
    state = act(tmp_path, state, "reveal")
    state = act(tmp_path, state, "answer", message="15")
    answer = state["turns"][-2]["meta"]
    assert answer["assisted"] and answer["revealed"] and answer["hint_count"] == 1
    assert not state["live"]["verified_mastery"]


@pytest.mark.parametrize("helped", [True, False])
def test_inline_retest_is_locally_verified_and_single_use(tmp_path, helped):
    state = service.handle(tmp_path, "sample_trial")
    main_attempt = state["live"]["attempt"]
    state = act(tmp_path, state, "retest")
    test = state["live"]["retest"]
    assert test["attempt"] == 1 and state["live"]["attempt"] == main_attempt
    answer = engine.arithmetic(test["stem"])[1]
    if helped:
        state = act(tmp_path, state, "ask", message="能给点提示吗？")
        assert state["live"]["retest"]["assisted"]
        with pytest.raises(ValueError, match="classroom"):
            service.handle(tmp_path, "verification_submit", "Atlas", token=test["token"],
                           answer=answer, closed_book=True)
    state = act(tmp_path, state, "retest_submit", token=test["token"], answer=answer, closed_book=True)
    assert state["live"]["attempt"] == main_attempt
    assert state["verification"]["verified_mastery"] is not helped
    assert state["verification"]["outcome"] == ("assisted" if helped else "passed")
    with pytest.raises(ValueError):
        act(tmp_path, state, "retest_submit", token=test["token"], answer=answer, closed_book=True)


@pytest.mark.parametrize("stage", ["retest", "retest_submit"])
def test_cancelled_trial_and_grade_are_atomic(tmp_path, monkeypatch, stage):
    state = service.handle(tmp_path, "sample_trial")
    params = {}
    if stage == "retest_submit":
        state = act(tmp_path, state, "retest")
        trial = state["live"]["retest"]
        params.update(token=trial["token"], answer=engine.arithmetic(trial["stem"])[1], closed_book=True)
    original, cancel = verification.dispatch, threading.Event()

    def interrupt(*args, **kwargs):
        result = original(*args, **kwargs)
        cancel.set()
        return result

    monkeypatch.setattr(verification, "dispatch", interrupt)
    assert act(tmp_path, state, stage, online=True, cancel=cancel, **params)["error"] == "Cancelled"
    with closing(db.connect(tmp_path)) as conn:
        rows = list(conn.execute("SELECT outcome FROM verification_trials"))
        assert [r[0] for r in rows] == ([None] if params else [])
    assert service.handle(tmp_path, "sample_trial")["live"]["retest"] == state["live"]["retest"]


def test_streamed_help_stays_assisted_without_sending_private_retest(tmp_path, monkeypatch):
    state = act(tmp_path, service.handle(tmp_path, "sample_trial"), "retest")
    trial = state["live"]["retest"]
    turn = state["turns"][-1]
    cancel, output = threading.Event(), []

    def interrupt(data, task, material, cancel, on_delta, **kwargs):
        assert trial["stem"] not in json.dumps(material, ensure_ascii=False)
        assert "parent_text" not in material and material["selection"]["quote"] == turn["content"][:1]
        on_delta("提示")
        cancel.set()
        return dict(provider="local", text="提示")

    monkeypatch.setattr(providers, "run", interrupt)
    quote = dict(turn_id=turn["id"], span=dict(start=0, end=1), quote=turn["content"][:1])
    assert act(tmp_path, state, "ask", online=True, message="如何解题？", selection=quote,
               cancel=cancel, on_delta=output.append)["error"] == "Cancelled"
    assert output == ["提示"]
    state = service.handle(tmp_path, "sample_trial")
    assert state["live"]["retest"]["assisted"] and state["turns"][-1]["id"] == turn["id"]
    result = act(tmp_path, state, "retest_submit", token=trial["token"],
                 answer=engine.arithmetic(trial["stem"])[1], closed_book=True)
    assert result["verification"]["outcome"] == "assisted"


def test_image_solution_and_previous_card_are_independent(tmp_path, monkeypatch):
    state = service.handle(tmp_path, "sample_trial")
    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    with closing(db.connect(tmp_path)) as conn, conn:
        mid = media.upload(conn, "Atlas", "image/png", diagram("formula", 7))["id"]
    route = service.handle(tmp_path, "settings")["vision_route"]["profile"]
    params = dict(online=True, media_id=mid, route_token=route)
    saved = []

    def solve(data, task, material, cancel, **kwargs):
        if task == "vision_transcribe":
            return dict(provider="local", text='{"text":"3 × 5 = ?"}')
        if state.get("solution_id"):
            saved.append(service.handle(data, "vision_save", "Atlas", solution_id=state["solution_id"]))
        return dict(provider="local", text='{"steps":["按排数相乘"], "page_ids":[1]}')

    monkeypatch.setattr(providers, "run", solve)
    with pytest.raises(providers.RouteChanged):
        act(tmp_path, state, "image", **(params | {"route_token": "stale"}))
    for _ in range(2):
        state = act(tmp_path, state, "image", **params)
        assert state["turns"][-1]["meta"]["solution_id"] == state["solution_id"]
        assert [c["images"] for c in state["context_manifest"]["requests"]] == [1, 1]
    assert saved[0]["card_id"] and saved[0]["solution_id"] != state["solution_id"]


def test_teacher_text_with_bounded_sources_and_no_countdown(tmp_path, monkeypatch):
    state = deck(tmp_path)
    sent = []

    def explain(data, task, material, cancel, **kwargs):
        sent.append(material)
        return dict(provider="local", text='距离考试还有 7 天。H1主证 T2 p#7 公式 F=m×a。'
                    ' (invented.pdf p.9)\n{"type":"thread.started","id":"abc"}')

    monkeypatch.setattr(providers, "run", explain)
    state = act(tmp_path, state, "ask", page_id=45, message="F=m×a", online=True)
    reply = state["turns"][-1]
    assert "F=m×a" in reply["content"] and "来源待核" in reply["content"]
    assert all(s not in reply["content"] for s in ("thread.started", "H1", "T2", "考试", "p#7", "invented"))
    assert reply["meta"]["page_id"] == 45
    assert [s["page_id"] for s in sent[-1]["sources"]] == [45]
    assert not sent[-1]["previous"] and "current_check" not in sent[-1]
    plan = act(tmp_path, state, "ask", message="给我一个复习计划", online=True)
    assert "考试还有 7 天" in plan["turns"][-1]["content"]


def test_reachability_is_not_a_teacher_turn(tmp_path, monkeypatch):
    answers = iter(["banana", "OK", "看第二个条件。"])

    class Local:
        def __init__(self, *args, **kwargs):
            pass

        def complete(self, prompt, cancel, on_delta):
            return next(answers)

    monkeypatch.setattr(providers, "LocalProvider", Local)
    saved = service.handle(tmp_path, "save", values={"core": "local", "core_model": "test"})
    assert saved["connection"]["config_saved"] and saved["connection"]["connection_reachable"] is None
    probe = service.model(tmp_path, "test_teacher")
    assert probe["connection"]["connection_reachable"] and not probe["connection"]["protocol_ok"]
    assert probe["warning"] and not probe["text"] and "banana" not in str(probe)
    probe = service.model(tmp_path, "test_teacher")
    assert probe["connection"]["protocol_ok"] and not probe["connection"]["turn_ready"]
    state = service.handle(tmp_path, "sample_trial")
    act(tmp_path, state, "ask", message="条件是什么？", online=True)
    assert service.handle(tmp_path, "settings")["connection"]["turn_ready"]
    assert not service.handle(tmp_path, "save", values={"core_model": "changed"})["connection"]["turn_ready"]
