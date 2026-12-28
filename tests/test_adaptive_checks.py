"""Exercise the private check contract through both classroom entry points."""

from contextlib import closing
import json
from threading import Event

import pytest

from cram_coach import adaptive_checks, providers, service
from cram_coach.db import connect


HEADER = "关于国家计算机网络应急技术工作报告的通知\n各有关单位，请按要求报送。"
FACT = "遏制阶段限制事件扩散，根除阶段消除事件原因。"
CITE = "(讲义.md p.1)"


@pytest.fixture
def course(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Lab')")
        db.execute(
            "INSERT INTO concepts(id,course,chapter,title,stars,locked) VALUES(1,'Lab','应急','PDCERF',3,1)"
        )
        db.execute("INSERT INTO files(id,course,path) VALUES(1,'Lab','讲义.md')")
        db.execute(
            "INSERT INTO pages VALUES(1,'Lab',1,'讲义.md',1,'报告',?,0,'PDCERF')",
            (HEADER + "\n" + FACT,),
        )
        db.execute("INSERT INTO concept_pages VALUES(1,1,1)")
    return tmp_path


def start(path):
    return service.handle(path, "tutor_live", "Lab", id=1)


def send(path, state, intent, message="", *, online=False, **kw):
    run = service.model if online else service.handle
    args = dict(
        session_id=state["session"]["id"],
        last_turn_id=state["turns"][-1]["id"],
        check_id=state["live"]["check"]["check_id"],
        intent=intent,
        message=message,
    )
    if state["live"].get("recall"):
        args["recall_id"] = state["live"]["recall"]["id"]
    return run(path, "tutor_live", "Lab", **(args | kw))


def private(path):
    with closing(connect(path)) as db:
        return json.loads(
            db.execute(
                "SELECT lesson_json FROM tutor_sessions ORDER BY id DESC"
            ).fetchone()[0]
        )


def example(kind="mcq"):
    fields = {
        "mcq": ("限制扩散属于哪个阶段？", "B", ["检测", "遏制", "根除", "恢复"]),
        "true_false": ("根除阶段的目标仅是限制扩散。", False, []),
        "term": ("限制扩散属于____阶段。", "遏制", []),
        "short_answer": (
            "说明限制扩散与消除原因各属于什么阶段。",
            "遏制阶段限制扩散，根除阶段消除原因。",
            [],
        ),
    }
    stem, answer, options = fields[kind]
    return dict(
        format=kind,
        stem=stem,
        answer=answer,
        options=options,
        cite=CITE,
        evidence=FACT,
        explanation=["先辨认行动目的。", "再对照两阶段的目标。"],
        hints=["区分限制影响和消除原因。", "想一想何时需要先控制范围。"],
        points=["限制影响", "消除原因"],
    )


def teacher(monkeypatch, item, *, grades=()):
    calls = []
    scores = iter(grades)

    def run(data, task, material, cancel, *, instruction, on_delta=None):
        assert task == "tutor_live"
        with closing(connect(data)) as db:
            db.execute("BEGIN IMMEDIATE")
        calls.append(material)
        if material["request"] == "generate_check":
            assert "关于国家计算" not in str(material)
            assert not on_delta
            text = json.dumps(item, ensure_ascii=False)
        elif material["request"] == "grade_check":
            assert material["source"] == FACT and material["points"] == item["points"]
            assert not on_delta
            text = json.dumps(next(scores))
        else:
            assert "probe" not in material["strategy"]
            assert "answer" not in material["current_check"]
            text = "先分清阶段目标。\n**随堂追问**　不相关的题？"
            if on_delta:
                for chunk in ("先分清阶段目标。\n**随", "堂追问**　不相关的题？"):
                    on_delta(chunk)
        return dict(provider="agy", text="⚠️ " + text)

    monkeypatch.setattr(providers, "run", run)
    return calls


def test_no_header_no_fake_blank_or_grade(course):
    state = start(course)
    assert state["live"]["check"]["kind"] == "reading"
    assert "____" not in str(state) and "随堂追问" not in str(state)
    with pytest.raises(ValueError):
        send(course, state, "answer", "关于国家计算")
    done = send(course, state, "understood")
    assert done["live"]["phase"] == "complete" and not done["live"]["verified_mastery"]
    with closing(connect(course)) as db:
        assert not db.execute("SELECT * FROM attempts").fetchall()
        assert not db.execute("SELECT * FROM review_logs").fetchall()


@pytest.mark.parametrize(
    "line,title,answer",
    [
        ("惯性是指物体保持原运动状态的性质。", "惯性", "惯性"),
        ("面积 = a × b", "面积", "a × b"),
        ("PDCERF包括准备、检测、遏制、根除、恢复和跟踪。", "PDCERF", "检测"),
        ("PDCERF 项目报告", "PDCERF", None),
        ("关于国家计算机网络应急技术", "关于国家计算", None),
        ("PDCERF是关于本周工作要求的通知。", "PDCERF", None),
        ("无关术语是另一章节的定义。", "惯性", None),
        ("标题 = 标题", "标题", None),
    ],
)
def test_offline_only_extracts_whole_concepts(line, title, answer):
    items = adaptive_checks.local_checks(
        [dict(quote=line, cite=CITE, page_id=1)], title, 2
    )
    if answer:
        assert items[0]["answer"] == answer
        assert answer not in items[0]["stem"]
        assert not any("字符" in hint or "开头" in hint for hint in items[0]["hints"])
    else:
        assert not items


@pytest.mark.parametrize(
    "kind,correct", [("mcq", "b"), ("true_false", "错误"), ("term", "遏制")]
)
def test_generate_validate_reuse_and_grade_locally(course, monkeypatch, kind, correct):
    service.handle(course, "study_settings", "Lab", study_mode="deep")
    calls = teacher(monkeypatch, example(kind))
    first = start(course)
    chunks = []
    state = send(course, first, "teach", online=True, on_delta=chunks.append)
    check = state["live"]["check"]
    assert check["check_id"] != first["live"]["check"]["check_id"]
    assert check["format"] == kind and check["kind"] == "ai"
    assert not set(check).intersection(
        {"answer", "points", "explanation", "hints", "evidence"}
    )
    assert "随堂追问" in state["turns"][-1]["content"] and "随堂追问" in "".join(chunks)
    assert "区分限制影响" not in str(state) + "".join(chunks)
    saved = private(course)["checks"][0]
    assert saved["step"] == saved["concept_id"] == 1
    assert saved["cite"] == CITE and saved["hints"] == example(kind)["hints"]
    assert calls[0]["current_check"]["check_id"] == first["live"]["check"]["check_id"]
    assert calls[-1]["request"] == "generate_check"
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: pytest.fail("unexpected model call")
    )
    state = start(course)
    assert state["live"]["check"] == check
    with pytest.raises(ValueError, match="stale check"):
        send(
            course,
            state,
            "answer",
            correct,
            check_id=first["live"]["check"]["check_id"],
        )
    state = send(course, state, "answer", "A", online=True)
    assert not state["live"]["recall"]
    assert state["turns"][-1]["content"] == saved["hints"][0]
    assert state["turns"][-1]["meta"]["check_id"] == check["check_id"]
    state = send(course, state, "answer", "A")
    state = send(course, state, "reveal")
    assert saved["explanation"] in state["turns"][-1]["content"]
    state = send(course, state, "answer", correct)
    assert not state["live"]["verified_mastery"]
    assert state["live"]["phase"] == "passed"
    state = send(course, state, "next")
    recall = state["live"]["recall"]
    assert recall["stem"] == check["stem"] and "answer" not in recall
    assert state["live"]["pending_teach"] and state["session"]["hint_tier"] == 0
    assert start(course)["live"]["recall"] == recall
    with pytest.raises(ValueError, match="stale recall"):
        send(course, state, "recall_skip", recall_id=-1)
    wrong = send(course, state, "recall_answer", "A")
    assert wrong["recall_miss"] and wrong["turns"] == state["turns"]
    state = send(course, wrong, "recall_answer", saved["answer"])
    assert not state["live"]["recall"] and state["turns"][-1]["kind"] == "teach"
    assert state["live"]["check"]["check_id"] != check["check_id"]
    assert not start(course)["live"]["recall"]
    assert len(private(course)["mistakes"]) == 3
    with closing(connect(course)) as db:
        assert not db.execute("SELECT * FROM attempts").fetchall()
        assert not db.execute("SELECT * FROM verification_trials").fetchall()


def test_explicit_hint_revisit_skip_and_cancel(course, monkeypatch):
    teacher(monkeypatch, example())
    state = send(course, start(course), "generate", online=True)
    state = send(course, state, "hint")
    saved = private(course)["mistakes"][0]
    assert (
        saved["tag"] == "hint_dependence" and saved["sticking_point"] and saved["point"]
    )
    resume = service.handle(
        course, "tutor_state", "Lab", session_id=state["session"]["id"]
    )
    assert resume["live"]["recall"]["stem"] == example()["stem"]
    done = send(course, resume, "recall_skip")
    assert not done["live"]["recall"] and not done["live"]["verified_mastery"]
    assert done["live"]["phase"] == "check"
    assert len(done["turns"]) == len(state["turns"]) + 1
    cancel = Event()
    cancel.set()
    assert (
        send(course, done, "answer", "B", online=True, cancel=cancel)["error"]
        == "Cancelled"
    )


def test_scenario_grading_fails_closed_and_releases_fsrs_only_after_pass(
    course, monkeypatch
):
    service.handle(course, "study_settings", "Lab", study_mode="deep")
    service.handle(course, "coach_mode", "Lab", coach_mode="strict")
    item = example("short_answer")
    item["recall"] = dict(
        stem="先控制影响还是先根除？", options=["先根除", "先控制影响"], answer="B"
    )
    teacher(
        monkeypatch,
        item,
        grades=[
            {"met": ["true", True]},
            {"met": [True, False], "hint": "再想想事件的根本原因。"},
            {"met": [True, True]},
        ],
    )
    state = send(course, start(course), "generate", online=True)
    with pytest.raises(ValueError, match="AI"):
        send(course, state, "answer", item["answer"])
    failed = send(course, state, "answer", "不清楚", online=True)
    assert failed["keep_draft"] and state["turns"] == failed["turns"]
    assert not private(course)["attempts"]
    state = send(course, state, "answer", "控制扩散", online=True)
    assert (
        state["live"]["phase"] == "check"
        and "根本原因" in state["turns"][-1]["content"]
    )
    assert not service.handle(course, "review_queue", "Lab")["cards"]
    state = send(course, state, "answer", "先遏制影响，再根除诱因。", online=True)
    state = send(course, state, "next")
    assert state["live"]["recall"]["stem"] == item["recall"]["stem"]
    state = send(course, state, "recall_skip")
    state = send(course, state, "understood")
    state = send(course, state, "next")
    state = send(course, state, "understood")
    assert (
        state["live"]["phase"] == "complete" and not state["live"]["verified_mastery"]
    )
    assert service.handle(course, "review_queue", "Lab")["cards"]
    state = send(course, start(course), "replay")
    assert state["live"]["check"]["stem"] == item["stem"]
    assert not state["live"]["can_reveal"]
    state = send(course, state, "defer_open")
    assert state["live"]["skipped"] == [1]
    assert not state["live"]["verified_mastery"]


@pytest.mark.parametrize(
    "invalid",
    [
        {"cite": "(unrelated p.1)"},
        {"evidence": "原文没有这句话"},
        {"answer": "E"},
        {"options": ["一", "二"]},
        {"hints": ["六个字符", "以「关」开头"]},
        {"hints": ["答案是 B。", "选B。"]},
        {"stem": "关于国家计算机网络的通知"},
        {"stem": "植物如何光合作用？", "options": ["叶子", "叶绿素", "光能", "其余"]},
    ],
)
def test_untrusted_ai_question_is_not_installed(course, monkeypatch, invalid):
    teacher(monkeypatch, example() | invalid)
    initial = start(course)
    response = send(course, initial, "generate", online=True)
    assert response["warning"] and response["live"]["check"] == initial["live"]["check"]
    assert start(course)["turns"] == initial["turns"]


def test_conceptual_hint_keeps_safe_sentences_including_citation():
    assert (
        adaptive_checks.safe_hint(
            "变量 B 表示长度。答案是 B。", {"options": "A. 甲\nB. 乙"}, "B"
        )
        == "变量 B 表示长度。"
    )
    assert (
        adaptive_checks.safe_hint("回想遏制阶段的目标。", {}, "遏制阶段；限制扩散")
        == "回想遏制阶段的目标。"
    )
    assert (
        adaptive_checks.safe_hint("先数排数。(练习.md p.12) 结果是 12。", {}, "12")
        == "先数排数。"
    )
    assert (
        adaptive_checks.safe_hint("参见 (练习.md p.12)。", {}, "12")
        == "参见 (练习.md p.12)。"
    )


def test_legacy_migration_and_in_place_source_change(course):
    first = start(course)
    sid = first["session"]["id"]
    lesson = private(course)
    del lesson["source_digest"]
    lesson["checks"][0].update(kind="recall", stem="____机网络", answer="关于国家计算")
    with closing(connect(course)) as db, db:
        db.execute("UPDATE tutor_sessions SET lesson_json=?", (json.dumps(lesson),))
        db.execute(
            "UPDATE tutor_turns SET content=content||?",
            ("\n**随堂追问**　另一个问题？",),
        )
    state = start(course)
    assert "随堂追问" in str(state) and "____机网络" not in str(state)
    assert state["live"]["check"]["kind"] == "reading"
    send(course, state, "understood")
    with closing(connect(course)) as db, db:
        db.execute("UPDATE pages SET body='新版本的文档。'")
    assert start(course)["session"]["id"] != sid
