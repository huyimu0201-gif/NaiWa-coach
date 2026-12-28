"""Course-level behavior on real SQLite libraries. All model responses are synthetic."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
import json

import pytest

from cram_coach import (
    adaptive_checks,
    db,
    learning_evidence,
    outline,
    providers,
    question_quality,
    scoring_card,
    service,
    snapshots,
    srs,
)


@pytest.fixture
def library(tmp_path):
    service.handle(tmp_path, "demo")
    return tmp_path


def open_lesson(data):
    return service.handle(data, "tutor_live", "Orbit", id=1)


def act(data, state, intent, message="", *, online=False):
    return (service.model if online else service.handle)(
        data,
        "tutor_live",
        "Orbit",
        intent=intent,
        message=message,
        session_id=state["session"]["id"],
        last_turn_id=state["turns"][-1]["id"],
        check_id=state["live"]["check"]["check_id"],
    )


def responder(monkeypatch):
    requests = []

    def generate(data, task, material, event, *, instruction, on_delta=None):
        requests.append((material, instruction))
        assert task == "tutor_live"
        if material["request"] == "generate_check":
            assert not on_delta
            count = sum(m["request"] == "generate_check" for m, _ in requests)
            source = material["sources"][0]
            assert "S = a × b" in source["quote"]
            output = json.dumps(
                dict(
                    format="mcq",
                    stem=f"矩形的一边为 {count} 米，求面积 S 应选择哪个公式？",
                    cite=source["cite"],
                    evidence="S = a × b",
                    options=["a + b", "a × b", "2a + 2b", "a / b"],
                    answer="B",
                    hints=["答案是 B。", "把单位代回各项，排除只能得到长度的表达式。"],
                    points=["选择正确算式"],
                    explanation=["先确定所求量。", "再核对量纲。"],
                )
            )
        elif material["request"] == "hint":
            output = "答案是数出每排格数；乘以排数。" if "方格" in material["current_check"]["stem"] else "答案是 12。"
        elif material["study_mode"] == "deep":
            output = "展开说明并给出例题。"
        else:
            output = scoring_card.handout(
                {"title": material["topic"]}, material["sources"]
            )
        if on_delta:
            on_delta(output)
        return dict(text=output, provider="openai")

    monkeypatch.setattr(providers, "run", generate)
    return requests


def test_course_switch_is_durable_and_resumes_only_the_matching_mode(
    library, monkeypatch
):
    prompts = responder(monkeypatch)
    cram = open_lesson(library)
    assert cram["live"]["study_mode"] == "cram"
    assert list(cram["live"]["sections"]) == ["考场得分卡"]
    assert "本地离线讲义" in cram["turns"][0]["content"]
    taught = act(library, cram, "teach", online=True)
    assert len(prompts) == 2
    assert [row[0]["request"] for row in prompts] == ["teach", "generate_check"]
    assert "intake" in prompts[0][1] and "期末冲刺" in prompts[0][1]
    assert "250字" not in prompts[0][1] and "140词" not in prompts[0][1]
    assert taught["turns"][-1]["meta"]["provider"] == "openai"
    assert taught["live"]["check"]["kind"] == "ai"
    assert act(library, taught, "answer", "B")["live"]["phase"] == "complete"
    service.handle(library, "setup", "Orbit", study_mode="deep")
    assert service.handle(library, "study_settings", "Harbor")["study_mode"] == "cram"
    deep = open_lesson(library)
    assert deep["session"]["id"] != cram["session"]["id"]
    assert len(deep["live"]["sections"]) == 3
    deep = act(library, deep, "teach", online=True)
    assert "300–600" not in prompts[-2][1] and "intake" in prompts[-2][1]
    service.handle(library, "study_settings", "Orbit", study_mode="cram")
    assert open_lesson(library)["session"]["id"] == cram["session"]["id"]
    with pytest.raises(ValueError):
        service.handle(library, "study_settings", "Orbit", study_mode="unknown")
    with pytest.raises(LookupError):
        act(library, deep, "hint")


def test_cram_stream_retains_a_long_explanation_even_if_check_is_invalid(library, monkeypatch):
    def story(*args, **kwargs):
        text = "想象一下。" * 300
        if kwargs.get("on_delta"):
            kwargs["on_delta"](text)
        return dict(text=text, provider="openai")

    monkeypatch.setattr(providers, "run", story)
    chunks = []
    state = service.model(library, "tutor_live", "Orbit", id=1, on_delta=chunks.append)
    assert chunks == ["想象一下。" * 300]
    assert chunks[0] in state["turns"][-1]["content"]
    assert state["live"]["check"]["kind"] == "bank"
    assert state["warning"] and state["error_code"] == "schema_parse"
    assert open_lesson(library)["turns"] == state["turns"]


def test_offline_english_card_and_model_outage(library, monkeypatch):
    local = service.handle(library, "tutor_live", "Orbit", id=1, lang="en")
    handout = local["turns"][-1]["content"]
    assert "What is tested" in handout and "Offline handout" in handout
    monkeypatch.setattr(
        providers,
        "run",
        lambda *a, **kw: {"provider": "offline", "warning": "unavailable"},
    )
    fallback = act(library, local, "generate", online=True)
    assert fallback["provider"] == "offline" and fallback["warning"]
    assert fallback["live"]["check"] == local["live"]["check"]
    assert not adaptive_checks.safe_hint(
        "这道题有 1 个参考要点，先补上漏掉的条件。", {}, "12"
    )


def test_rating_a_guess_before_completion_does_not_award_mastery(library):
    initial = open_lesson(library)
    state = act(library, initial, "hint")
    service.handle(library, "study_feedback", "Orbit", concept_id=1, mastery_level=2)
    done = act(library, state, "answer", "12")
    assert done["live"]["phase"] == "complete" and not done["live"]["verified_mastery"]
    with closing(db.connect(library)) as conn:
        assert conn.execute("SELECT mastery FROM concepts WHERE id=1").fetchone()[0] < 2


def test_ai_first_offline_reuse_two_hints_reveal_and_replace(library, monkeypatch):
    prompts = responder(monkeypatch)
    service.handle(library, "coach_mode", "Orbit", coach_mode="strict")

    def evidence_counts():
        with closing(db.connect(library)) as conn:
            return tuple(
                conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                for table in ("attempts", "review_logs")
            )

    baseline = evidence_counts()
    local = open_lesson(library)
    assert local["live"]["check"]["kind"] == "bank"
    state = act(library, local, "generate", online=True)
    check = state["live"]["check"]
    assert check["kind"] == "ai" and len(prompts) == 1
    assert open_lesson(library)["live"]["check"] == check
    assert not {"answer", "hints", "explanation"}.intersection(check)
    state = act(library, state, "hint")
    assert state["session"]["hint_tier"] == 1 and not state["live"]["can_reveal"]
    first = state["turns"][-1]["content"]
    assert first and "答案" not in first and "参考要点" not in first
    state = act(library, state, "hint")
    assert state["session"]["hint_tier"] == 2 and state["live"]["can_reveal"]
    assert state["turns"][-1]["content"] != first
    state = act(library, state, "reveal")
    assert "再核对量纲" in state["turns"][-1]["content"]
    assert not state["live"]["can_reveal"] and not state["live"]["verified_mastery"]
    assert evidence_counts() == baseline
    new = act(library, state, "generate", online=True)
    assert new["session"]["hint_tier"] == 0
    assert new["live"]["check"]["stem"] != check["stem"]
    assert check["stem"] in prompts[-1][0]["earlier"]
    bank = act(library, new, "bank")
    assert bank["live"]["check"]["kind"] == "bank"
    assert bank["live"]["check"]["question_id"] != local["live"]["check"]["question_id"]
    assert bank["live"]["check"]["check_id"] != check["check_id"]
    assert len(prompts) == 2
    hint = act(library, bank, "hint", online=True)["turns"][-1]["content"]
    assert "乘以排数" not in hint and "参考要点" not in hint and "单位" in hint


@pytest.mark.parametrize(
    "stem,options,answer",
    [
        ("该规则的例外是...", "", "细节"),
        ("哪项表述正确…", "A. 一\nB. 二", "A"),
        ("期末资料目录", "", "正文"),
        ("下列哪项正确？", "", "B"),
        ("填空题：写出对应内容。", "", "细节"),
        ("公式的适用条件", "", "一"),
        ("判断下列选项。", "A. 一\nC. 三", "A"),
        ("何者正确？", "A. 一", "A"),
        ("哪个成立？", "A. 甲\nB. 乙", "C"),
        ("关于期末复习的通知", "", "乙"),
    ],
)
def test_reject_bad_stems(stem, options, answer):
    assert not question_quality.valid(dict(stem=stem, options=options, answer=answer))


def test_incomplete_extractions_cannot_override_structure_with_a_type_label():
    assert not question_quality.valid({"stem": "3 × 4 = ?", "format": "mcq"})
    assert not question_quality.valid(
        {"stem": "写出矩形面积公式。", "type": "fill_in_the_blank"}
    )
    assert not question_quality.valid({"stem": "一、选择题", "options": "A. 是\nB. 否"})
    assert not question_quality.valid({"stem": "使用说明"})
    assert question_quality.valid({"stem": "3 × 4 = ?"})


def test_fragments_never_enter_bank_handout_or_reopened_session(library):
    state = open_lesson(library)
    with closing(db.connect(library)) as conn, conn:
        conn.execute("UPDATE questions SET stem='下列哪项截断了…' WHERE id=1")
    refreshed = open_lesson(library)
    assert refreshed["session"]["id"] != state["session"]["id"]
    assert "截断" not in str(refreshed)
    assert "截断" not in str(service.handle(library, "question_bank", "Orbit"))
    assert not adaptive_checks.safe_hint(
        "正确选项是 B。", {"options": "A. 一\nB. 二"}, "B"
    )


def test_legacy_six_state_feedback_cannot_revoke_independent_evidence(library, tmp_path):
    for level in (0, 1, 3, 4, 5, 2):
        with closing(db.connect(library)) as conn, conn:
            if level == 2:
                learning_evidence.passed(conn, "Orbit", 1, "holdout")
        result = service.handle(
            library,
            "study_feedback",
            "Orbit",
            concept_id=1,
            mastery_level=level,
            mistake_tag="misread" if level == 1 else None,
        )
        assert result["mastery_level"] == level
    with pytest.raises(ValueError):
        service.handle(
            library, "study_feedback", "Orbit", concept_id=1, mastery_level=True
        )
    with pytest.raises(ValueError):
        service.handle(
            library,
            "study_feedback",
            "Orbit",
            concept_id=1,
            mastery_level=0,
            mistake_tag="unknown",
        )
    feedback = open_lesson(library)["live"]["feedback"]
    assert feedback["mastery_level"] == 2 and feedback["mistake_tag"] == "guessed"
    assert feedback["remediation"]
    copy = tmp_path / "restored"
    snapshots.restore(copy, snapshots.backup(library, "Orbit"), "Orbit")
    with closing(db.connect(copy)) as conn:
        state = learning_evidence.states(conn, "Orbit")[1]
        assert state["verified_mastery"] and not state["in_remediation"]
        assert (
            conn.execute(
                "SELECT count(DISTINCT mastery_level) FROM study_feedback"
            ).fetchone()[0]
            == 6
        )
        assert conn.execute("SELECT mastery FROM concepts WHERE id=1").fetchone()[0] == 3
        assert not conn.execute("SELECT id FROM review_logs").fetchone()


def test_hard_prerequisites_then_score_yield():
    def item(i, freq, quick=0, points=1, requires=()):
        return dict(
            id=i,
            stars=2,
            mastery=0,
            assessment=0,
            prereqs=requires,
            exam_frequency=freq,
            quick_count=quick,
            question_count=1,
            exam_points=points,
        )

    nodes = [
        item(1, 1),
        item(2, 100, requires=[1]),
        item(3, 2),
        item(4, 2, 1),
        item(5, 2, 0, 3),
    ]
    assert [n["id"] for n in outline.schedule(nodes, False, "cram")] == [5, 4, 3, 1, 2]
    assert [n["id"] for n in outline.schedule(nodes, False, "deep")] == [1, 2, 3, 4, 5]


def test_deep_interleaves_due_topics_and_resets_spacing_after_guess(library):
    service.handle(library, "study_settings", "Orbit", study_mode="deep")
    with closing(db.connect(library)) as conn, conn:
        for cid in (1, 2):
            for kind in ("lesson_core", "lesson_pitfall"):
                srs._ensure(conn, "Orbit", cid, None, kind, "front", "back", "source")
        now = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=1)
        due = srs.due_cards(conn, "Orbit", now, 4)
        assert len(due) == 4 and due[0]["concept_id"] != due[1]["concept_id"]
        for level, days in zip((4, 4, 5, 4, 5, 2, 4), (1, 3, 7, 14, 30, 0, 1)):
            card = srs.review(
                conn, "Orbit", dict(card_id=due[0]["id"], mastery_level=level), when=now
            )["card"]
            deadline = datetime.fromisoformat(card["due_at"])
            if days:
                assert deadline - now == timedelta(days=days)
            else:
                assert deadline - now <= timedelta(minutes=5)
            now = deadline + timedelta(minutes=1)
