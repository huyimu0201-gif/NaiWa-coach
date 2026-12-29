"""Conversations, active prompting and prerequisite practice use learner-owned evidence."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
import json

import pytest

from cram_coach import conversation, digest, graph, learning_evidence, memory, providers, service
from cram_coach.db import connect
from test_live_tutor import send, start


@pytest.fixture
def library(tmp_path):
    service.handle(tmp_path, "demo")
    service.handle(tmp_path, "study_settings", "Orbit", study_mode="deep")
    return tmp_path


def test_live_and_legacy_discussions_match_graph_corrections_and_sources(library):
    with closing(connect(library)) as db, db:
        db.executemany(
            "INSERT INTO concept_messages(concept_id,role,content) VALUES(1,?,?)",
            [("user", "上次怎么画？"), ("assistant", "数方格。")],
        )
    state = send(library, start(library), "ask", "为什么要相乘？")
    state = send(library, state, "answer", "7")
    cause = service.handle(library, "error_profile", "Orbit")["items"][0]
    service.handle(library, "correct_error", "Orbit", id=cause["id"], tag="condition")
    with closing(connect(library)) as db:
        before = db.total_changes
        expected = digest.node_digest(db, "Orbit", 1)["conversation"]
        compact = digest.node_digest(db, "Orbit", 1, compact=True)["conversation"]
        node = graph.graph(db, "Orbit")["nodes"][0]
        trace = graph.graph(db, "Orbit", dict(trace=True, concept_id=1))
        assert db.total_changes == before
        for actual in (compact, node, trace):
            assert actual["rounds"] == expected["rounds"] == 3
            assert actual["conversation_id"] == expected["conversation_id"]
            assert actual["error_causes"] == expected["error_causes"] == {"condition": 1}
        assert not compact["messages"] and not compact["citations"]
        history = expected["messages"]
        assert history[0]["source"] == "concept_messages"
        assert history[0]["created_at"] is None
        assert [m["source_id"] for m in history[2:]] == [t["id"] for t in state["turns"]]
        assert [m["content"] for m in history if m["role"] == "user"] == [
            "上次怎么画？", "为什么要相乘？", "7",
        ]
        assert expected["citations"]
        assert all("source_revision" in c and "span" in c for c in expected["citations"])
        supplied = conversation.project(db, "Orbit", 1, for_model=True)["messages"]
        assert all(set(m) == {"role", "content"} and m["content"] != "7" for m in supplied)


def test_summary_refreshes_only_after_new_turn_and_never_sends_metadata(library, monkeypatch):
    state = send(library, start(library), "ask", "为什么？")
    calls = []

    def summarize(data, task, material, **options):
        assert task == "node_digest"
        assert all(set(row) == {"role", "content"} for row in material["messages"])
        calls.append(material)
        return dict(provider="codex", text=json.dumps(dict(points=["a", "b", "c"])))

    monkeypatch.setattr(providers, "run", summarize)
    for _ in range(2):
        assert digest.summarize(library, "Orbit", 1)["summary"] == ["a", "b", "c"]
    send(library, state, "ask", "第二个问题")
    with closing(connect(library)) as db:
        assert not digest.node_digest(db, "Orbit", 1)["summary"]
    digest.summarize(library, "Orbit", 1)
    assert len(calls) == 2 and "第二个问题" in str(calls[-1])


def test_history_is_readable_but_does_not_resend_assessments_or_images(library):
    state = start(library)
    sid = state["session"]["id"]
    private = [
        ("student_reply", dict(followup=True, plan=True)),
        ("followup", dict(plan=True)),
        ("student_reply", dict(followup=True, media_id=1)),
        ("followup", dict(phase="image")),
        ("followup", dict(phase="retest_submit")),
        ("student_reply", dict(phase="retest_submit")),
        ("followup", dict(parent_turn_id=1)),
    ]
    with closing(connect(library)) as db, db:
        db.executemany(
            """INSERT INTO tutor_turns(session_id,step,role,kind,content,meta_json)
               VALUES(?,1,?,?,?,?)""",
            [(sid, "user" if k == "student_reply" else "assistant", k,
              f"private-{i}", json.dumps(meta)) for i, (k, meta) in enumerate(private)],
        )
        visible = conversation.project(db, "Orbit", 1)
        assert "private-0" in str(visible)
        assert "private-" not in str(conversation.messages(db, "Orbit", 1, for_model=True))
        ref = next(c for c in visible["citations"] if c["verified"])
        db.execute("UPDATE pages SET body='Changed' WHERE id=?", (ref["page_id"],))
        updated = conversation.project(db, "Orbit", 1)
        original = next(c for c in updated["citations"] if c["page_id"] == ref["page_id"])
        assert not original["verified"]
        assert original["source_revision"] == ref["source_revision"]
        assert original["quote"] == ref["quote"]


@pytest.mark.parametrize("layer", ["L1", "L2"])
def test_mastered_miss_is_not_reinjected_but_shared_style_is(library, layer, monkeypatch):
    state = send(library, start(library), "answer", "7")
    pref = service.handle(library, "memory_save", "Harbor", layer="L3", kind="style", text="偏好表格")
    service.handle(library, "memory_save", "Harbor", layer="L1", text="其他课程的笔记")
    service.handle(library, "memory_save", "Orbit", layer="L1", concept_id=2, text="无关考点的笔记")
    miss = service.handle(
        library, "memory_list", "Orbit", layer=layer, concept_id=1, kind="live_miss"
    )["items"][0]
    service.handle(library, "memory_master", "Orbit", id=miss["id"])
    calls = []

    def teacher(data, task, material, *args, **kwargs):
        calls.append(material)
        return dict(provider="codex", text="先看原式。")

    monkeypatch.setattr(providers, "run", teacher)
    for intent, message in (("teach", ""), ("ask", "能换个说法吗？")):
        state = send(library, state, intent, message, online=True, defer_check=True)
        material = calls[-1]
        assert not material["recent_mistakes"] and not material.get("error_profile")
        assert not material["memory"]["weaknesses"]
        assert "其他课程的笔记" not in str(material) and "无关考点的笔记" not in str(material)
        assert material["memory"]["preferences"] == [
            dict(id=pref["id"], kind="style", text="偏好表格")
        ]
        assert state["context_manifest"]["shared_preferences"]
    with closing(connect(library)) as db:
        assert learning_evidence.profile(db, "Orbit", {})["total"] == 1
        assert memory.dispatch(db, "Orbit", "memory_get", {"id": miss["id"]})["mastered"]


def test_new_error_after_verification_is_not_hidden_by_completed_history(library):
    service.handle(library, "study_feedback", "Orbit", concept_id=1, mastery_level=1, mistake_tag="misread")
    with closing(connect(library)) as db, db:
        def miss(now):
            learning_evidence.record(db, "Orbit", 1, "miss", tag="condition", now=now)
            memory.trace(db, "Orbit", "live_miss", "遗漏边界", 1, occurred_at=now.isoformat())
            assert memory.context(db, "Orbit", 1)["weaknesses"][0]["count"] == 1
            assert memory.error_profile(db, "Orbit", 1)[0]["count"] == 1

        miss(datetime.now(UTC) - timedelta(hours=1))
        assert memory.self_assessment(db, "Orbit", 1)["mistake_tag"] == "misread"
        learning_evidence.passed(db, "Orbit", 1, "holdout")
        assert not memory.context(db, "Orbit", 1)["weaknesses"]
        assert not memory.error_profile(db, "Orbit", 1)
        assert memory.self_assessment(db, "Orbit", 1) == dict(
            mastery_level=1, mistake_tag=None, remediation=""
        )
        miss(datetime.now(UTC) + timedelta(hours=1))


@pytest.fixture
def chain(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Path')")
        db.execute("INSERT INTO files(course,path) VALUES('Path','lesson.md')")
        db.execute("INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Path','T1','manual')")
        for i in range(1, 10):
            title = f"第{i}节求和"
            db.execute(
                """INSERT INTO concepts(id,course,chapter,title,stars,prereqs)
                   VALUES(?,'Path','计算',?,3,?)""",
                (i, title, json.dumps([i - 1] if i > 1 else [])),
            )
            db.execute(
                """INSERT INTO pages(id,course,file_id,filename,num,title,body,anchor)
                   VALUES(?,'Path',1,'lesson.md',?,?,?,?)""",
                (i, i, title, f"公式：$x={i}+10$", title),
            )
            db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (i, i))
            db.execute(
                """INSERT INTO questions(id,course,page_id,concept_id,stem,answer)
                   VALUES(?,'Path',?,?,?,?)""",
                (i, i, i, f"{i}+10", str(i + 10)),
            )
        yield db


def test_practice_and_retry_use_whole_chain_even_when_miss_is_collapsed(chain):
    chain.execute("INSERT INTO attempts(course,qid,score) VALUES('Path',3,0)")
    args = dict(trace=True, concept_id=9)
    detail = graph.graph(chain, "Path", args)
    assert len(detail["steps"]) == 6 and detail["omitted"] == 3
    assert 3 not in {s["id"] for s in detail["steps"]}
    assert detail["weak_ids"] == [3]
    assert detail["steps"][0]["references"]["formula"]["verified"]
    plan = graph.graph(chain, "Path", dict(args, plan="repair"))
    assert plan["path"] == detail["path"] == list(range(1, 10))
    assert [t["question_id"] for t in plan["queue"]] == detail["path"]
    retry = graph.graph(chain, "Path", dict(args, plan="retry", question_id=3))
    assert retry["queue"][0]["question_id"] == 3
    chain.executemany(
        "INSERT INTO attempts(course,qid,score) VALUES('Path',?,0)",
        [(i,) for i in range(4, 10)],
    )
    focused = graph.graph(chain, "Path", dict(args, question_id=3))
    assert 3 in {q["question_id"] for q in focused["questions"]}


def test_skip_selects_weak_branch_over_longer_unseen_branch(chain):
    chain.execute("UPDATE concepts SET prereqs='[]' WHERE id=2")
    chain.execute("UPDATE concepts SET prereqs='[1,3]' WHERE id=4")
    learning_evidence.record(chain, "Path", 1, "skipped")
    data = graph.graph(chain, "Path")
    assert data["nodes"][0]["status"] == "weak"
    assert data["weak_chains"][0]["concept_id"] == 1
    trace = graph.graph(chain, "Path", dict(trace=True, concept_id=4))
    assert trace["path"] == [1, 4] and trace["signals"]["1"]["remediation"] == 1
