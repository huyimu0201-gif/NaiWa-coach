"""Local adjudication must survive formatting, extra lines and confidence edits."""

from contextlib import closing

import pytest

from cram_coach import engine, rubric, service
from cram_coach.db import connect


def question(answer, stem="Give the result", **changes):
    return (
        dict(
            stem=stem,
            answer=answer,
            anchor="",
            options="",
            label="",
            filename="case.md",
            num=1,
        )
        | changes
    )


@pytest.mark.parametrize("value", ["B", "A\nB", "B\nA", "B=A", "AB", "AA", "A 或 B"])
def test_choice_requires_exact_local_selection(value):
    q = question("A", options="A. first\nB. second")
    assert engine.is_objective(q)
    grade = engine.mark_lines(q, value)
    assert grade["conflict"] and not grade["passed"] and grade["score"] == 0


@pytest.mark.parametrize(
    "value",
    [
        "9+3=100=12",
        "100=12",
        "9+3=100\n12",
        "9+3\n=100\n=12",
        "9+3=6*2=48=12",
        "9+3=99/0=12",
        "9+3=5 MW=12",
    ],
)
def test_wrong_intermediate_never_becomes_a_perfect_final_value(value):
    q = question("12", stem="9+3")
    for grade in (engine.mark_answer(q, value), engine.mark_lines(q, value)):
        assert grade["score"] < 100 and not grade["passed"] and grade["conflict"]


def test_checked_arithmetic_chain_and_ocr_continuation():
    q = question("12", stem="9+3")
    for response in ("12。", "9+3＝6×2=12", "9+3\n=12", "9+3=12.0"):
        grade = engine.mark_lines(q, response)
        assert grade["passed"] and not grade["pending_verification"]
    assert engine.mark_answer(q, "unknown argument\n12")["pending_verification"]
    assert engine.mark_answer(q, "6×2=12")["pending_verification"]


def test_invalid_choice_key_cannot_certify_and_units_in_formulas_stay_local():
    invalid = question("D", options="A. alpha\nB. beta")
    grade = engine.mark_answer(invalid, "D")
    assert grade["pending_verification"] and not grade["passed"]
    q = question("P=5 mW")
    assert engine.is_objective(q)
    assert engine.mark_answer(q, "P=5mW")["passed"]
    assert not engine.mark_answer(q, "P=5 MW")["passed"]
    assert rubric.checkpoints(["1", "2"], "1；2", "")["passed"]


@pytest.mark.parametrize("value", ["5 mW", "5mW", "0.005 W", "5000 μW", "5e-3W"])
def test_si_prefix_is_bound_to_the_number(value):
    grade = engine.mark_lines(question("5 mW"), value)
    assert (
        grade["score"] == 100 and grade["passed"] and not grade["pending_verification"]
    )
    assert rubric.checkpoints(["5 mW"], value, "")["passed"]


@pytest.mark.parametrize(
    "value",
    [
        "5 MW",
        "5MW",
        "5 mw",
        "5",
        "5 V",
        "5 m W",
        "15mW",
        "5 W mW",
        "5 mW=5 MW",
        "5 MW\n5 mW",
    ],
)
def test_wrong_unit_or_prefix_cannot_reach_text_fallback(value):
    assert not engine.mark_lines(question("5 mW"), value)["passed"]
    assert not rubric.checkpoints(["5 mW"], value, "")["passed"]


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("1.2", "12。"),
        ("1.2", "1 2"),
        ("1", "x!=1"),
        ("1", "x<=1"),
        ("1", "x≠1"),
        ("1", "x≥1"),
        ("1", "-1。"),
        ("52", "5²"),
    ],
)
def test_numeric_mismatch_cannot_fall_back_to_normalized_text(key, value):
    assert not engine.matches(value, key)
    assert not engine.mark_lines(question(key), value)["passed"]


@pytest.mark.parametrize(
    "value",
    [
        "能量守恒的说法是错误的",
        "不是能量守恒",
        "能量守恒不成立",
        "能量守恒，但是这个说法不对",
        "先说能量守恒。但能量守恒有误。",
    ],
)
def test_retracted_claim_cannot_be_awarded_by_keyword(value):
    grade = engine.mark_answer(question("能量守恒"), value)
    assert grade["conflict"] and not grade["passed"]
    assert grade["rubric"][0]["evidence"]


def test_missing_key_and_keywords_are_pending_even_after_confidence_edit(tmp_path):
    missing = engine.mark_answer(question("", "9+3"), "12")
    assert missing["score"] is None and missing["pending_verification"]
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Physics')")
        db.execute("INSERT INTO files(id,course,path) VALUES(1,'Physics','lesson')")
        db.execute(
            "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Physics','T0','manual')"
        )
        db.execute(
            "INSERT INTO pages VALUES(1,'Physics',1,'lesson',1,'Rule','Evidence',0,'Formula')"
        )
        db.execute(
            "INSERT INTO questions(course,page_id,stem,answer) VALUES('Physics',1,'说明原理','能量守恒')"
        )
    for _ in range(3):
        service.handle(tmp_path, "next", "Physics")
    service.handle(tmp_path, "submit-intuition", "Physics", intuition="检查条件")
    service.handle(tmp_path, "grade", "Physics", answer="能量守恒")
    result = service.handle(tmp_path, "confidence", "Physics", uncertain=False)
    assert result["pending_verification"] and result["uncertain"]
    assert result["srs"]["mastery_level"] <= 2
    with closing(connect(tmp_path)) as db:
        assert (
            db.execute("SELECT outcome FROM t0_events WHERE kind='grade'").fetchone()[0]
            != "clean"
        )
