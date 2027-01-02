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


def test_atlas_caption_and_givens_do_not_hide_bad_arithmetic():
    q = question("15", stem="3 × 5 = ?", anchor="S = a × b")
    work = "每排有 5 个单位格，共 3 排。\n用乘法求总数：3 × 5 = 15\n15"
    grade = engine.mark_lines(q, work)
    assert grade["score"] == 100 and not grade["pending_verification"]
    assert [row["mark"] for row in grade["lines"]] == ["✓"] * 3
    assert engine.mark_lines(q, "3 x 5 = 15")["passed"]
    assert not engine.mark_lines(q, "3 x 5 = 14\n15")["passed"]
    prose = question("15", stem="矩形每排有5个单位格，共3排，一共有多少个单位格？")
    assert engine.mark_lines(prose, work)["passed"]
    assert engine.mark_lines(prose, work.replace("3 排", "4 排"))["pending_verification"]
    assert engine.mark_answer(q, work.replace("5 个", "7 个"))["pending_verification"]
    for bad in ("3 × 5 = 14", "2 = 1：3 × 5 = 15", "3 × 5 = 17 = 15"):
        assert not engine.mark_lines(q, work.replace("3 × 5 = 15", bad))["passed"]


def test_inline_selection_and_export_annotations():
    q = question("AC\n原解析：甲；丙\n第 3 题｜单选题", "多选题 A.甲 B.乙 C.丙 D.丁")
    assert engine.is_objective(q)
    for reply in ("AC", "C、A", "Ａ，Ｃ"):
        grade = engine.mark_lines(q, reply)
        assert grade["score"] == 100 and not grade["pending_verification"]
    for reply in ("A", "AAC", "AB", "ACD", "AC\nB"):
        assert not engine.mark_answer(q, reply)["passed"]
    assert not engine.mark_answer(q | {"answer": "AE"}, "AE")["passed"]
    assert engine.mark_answer(question("原解析：无答案"), "无答案")["score"] is None
    assert engine.mark_answer(question("B", options="A. 甲\nB. 乙"), "B")["passed"]


@pytest.mark.parametrize(
    ("stem", "key"),
    [
        ("下列关于TCP的说法正确的是：A.面向连接 B.不可靠 C.字节流 D.无流量控制", "AC"),
        ("网络安全等级保护分为几级？（ ）A.三级 B.四级 C.五级 D.六级", "A"),
        ("下列哪项正确？A.甲 B.乙 C.丙 D.丁", "A"),
        ("请选择。A.甲 B.乙 C.丙", "A"),
        ("请选择，A.甲 B.乙 C.丙", "A"),
        ("请选择！A.甲 B.乙 C.丙", "A"),
        ("选择“正确项”A.甲 B.乙 C.丙", "A"),
        ("[单选]A.甲 B.乙 C.丙", "A"),
        ("正确的是A.甲 B.乙 C.丙", "A"),
        ("正确的是A.甲、B.乙、C.丙", "B"),
        ("请选择【A】甲【B】乙【C】丙", "AC"),
        ("A. A. thaliana B. E. coli C. other", "B"),
        ("Which is E. coli? A. alpha B. beta", "B"),
        ("Which species is A. thaliana? A. Plant B. Bacterium", "A"),
        ("A. thaliana 和 E. coli 哪个正确？A.甲 B.乙 C.丙", "A"),
        ("A. thaliana is what?\nA. plant\nB. animal", "B"),
        ("比较 A. thaliana 和 E. coli：A.植物 B.细菌", "A"),
        ("A. compare E. coli B. controls C. other D. bacteria E. fungus", "E"),
        ("A. 甲 B. 乙\nC. 丙 D. 丁", "BD"),
        ("A. alpha C. gamma", "C"),
        ("A.甲 A、B B.乙 (A) C.丙 A:B", "AC"),
        ("(A) first (B) second", "B"),
    ],
)
def test_inline_choice_after_punctuation(stem, key):
    grade = engine.mark_answer(question(key, stem), key)
    assert grade["score"] == 100 and grade["passed"] and not grade["pending_verification"]


@pytest.mark.parametrize("text", ["A、B", "(A)", "A:B", "A. thaliana", "E. coli"])
@pytest.mark.parametrize("layout", ["stem", "inline", "multiline", "options"])
def test_choice_prose_is_not_an_option_label(text, layout):
    prefix = f"Compare {text} with the control. " if layout == "stem" else "Select one. "
    body = "First" if layout == "stem" else f"Compare {text} with the control"
    sep = "\n" if layout in ("multiline", "options") else " "
    choices = sep.join([f"A. {body}", "B. Second", "C. Third", "D. Fourth", "E. Fifth"])
    if layout == "options":
        q = question("A", prefix, options=choices)
    else:
        q = question("A", prefix + sep + choices)
    grade = engine.mark_answer(q, "A")
    assert grade["score"] == 100 and grade["passed"] and not grade["pending_verification"]
    wrong = engine.mark_answer(q, "B")
    assert wrong["score"] == 0 and not wrong["pending_verification"]


@pytest.mark.parametrize("stem", [
    "Compare A. thaliana with the control. A. Plant B. Animal",
    "关于 A. thaliana，正确的是（ ）A.植物 B.真菌",
    "Note: A. thaliana is diploid. Which is right? A. Plant B. Animal",
    "Note: A. thaliana is diploid. A. Plant B. Animal",
    "已知 (A) 成立，则（ ）(A) 甲 (B) 乙",
    "(A) compare (A) with control (B) second",
    "Compare ratio B:A. A. First B. Second",
    "A. ratio is A: 1 B. ratio is B: 2",
    "A: Compare A. thaliana B: Compare E. coli",
    "Compare A. thaliana with the control.\nA. Plant\nB. Animal",
    "A. Compare A: 1 with B: 2\nB. Other",
    "A. First. B. Second. C. Third.",
    "A. First? B. Second? C. Third?",
    "Select: A. Alpha\nB. Beta\nC. Gamma",
    "正确的是A.甲\nB.乙\nC.丙",
    "关于 A. thaliana，正确的是A.植物 B.真菌",
    "A. Compare the species A. thaliana with controls B. Second",
    "A. compare A. thaliana with the control B. second",
    "A. compare the species A. thaliana with controls\nB. Second",
    "A. Compare E. coli with A. thaliana B. Other",
])
def test_choice_list_is_separate_from_prose(stem):
    q = question("A", stem)
    correct = engine.mark_answer(q, "A")
    assert correct["score"] == 100 and correct["passed"] and not correct["pending_verification"]
    wrong = engine.mark_answer(q, "B")
    assert wrong["score"] == 0 and not wrong["passed"] and not wrong["pending_verification"]


@pytest.mark.parametrize("stem", [
    "Compare A. thaliana with the control. B. second C. third",
    "Compare A. thaliana with the control.\nB. Second\nC. Third",
    "关于 A. thaliana，正确的是（ ）B.植物 C.真菌",
    "Note: A. thaliana is diploid. Which is right? B. Plant C. Animal",
    "Note: A. thaliana is diploid. B. Plant C. Animal",
    "已知 (A) 成立，则（ ）(B) 甲 (C) 乙",
    "B. ratio is A: 1 C. ratio is B: 2",
    "Compare ratio B:A. B. First C. Second",
    "A. First A. Second B. Third",
    "(A) First (A) Second (B) Third",
    "A. First B. Second B. Third",
    "A. First\nB. Second\nB. Third",
    "DNA. B.乙 C.丙", "请选择：A.甲 A.乙 B.丙", "请选择【B】甲【C】乙",
    "请选择：A.甲、A.乙、B.丙", "A. first\nA. second\nB. third",
    "A. first A. second B. third", "B. beta C. gamma",
    "A. first answer A. second answer B. third answer",
    "A. first A. second answer B. third",
    "A. first answer A. second B. third",
    "Choose one\nA. first answer\nA. second answer\nB. third answer",
    "A. 是\nA. 否\nB. 未知",
    "A. A\nA. B\nB. C",
])
def test_inline_choice_missing_or_repeated_label_stays_pending(stem):
    grade = engine.mark_answer(question("A", stem), "A")
    assert grade["score"] == 0 and not grade["passed"] and grade["pending_verification"]


def test_binomial_initial_does_not_supply_a_missing_choice():
    grade = engine.mark_answer(question("E", "A. A. thaliana B. E. coli"), "E")
    assert grade["score"] == 0 and not grade["passed"] and grade["pending_verification"]


@pytest.mark.parametrize(("prompt", "first", "rest"), [
    ("A. thaliana 属于哪一类？", "A. 植物 ", "B. 动物 C. 真菌"),
    ("A. thaliana 的 DNA，正确的是", "A.甲 ", "B.乙 C.丙"),
    ("A. thaliana is a model organism\n", "A. Plant\n", "B. Animal\nC. Fungus"),
    ("(A) 是已知条件，选哪项？", "(A) 甲 ", "(B) 乙 (C) 丙"),
    ("(A) 成立时选哪项\n", "(A) 甲\n", "(B) 乙\n(C) 丙"),
    ("【A】成立。\n", "【A】甲\n", "【B】乙\n【C】丙"),
    ("A、B 两组中选择：", "A、甲 ", "B、乙 C、丙"),
])
def test_stem_reference_neither_duplicates_nor_supplies_first_choice(prompt, first, rest):
    full = engine.mark_answer(question("A", prompt + first + rest), "A")
    assert full["passed"] and not full["pending_verification"]
    missing = engine.mark_answer(question("A", prompt + rest), "A")
    assert missing["score"] == 0 and missing["pending_verification"]


@pytest.mark.parametrize(("choices", "key", "missing"), [
    ("A. 比较 A. thaliana 的 DNA B. 对照", "A", "C"),
    ("A. Compare A. thaliana with Control B. Second", "A", "C"),
    ("(A) 比较 (A) 与对照 (B) 其他", "A", "C"),
    ("A. Compare B. subtilis with Control\nC. Other", "C", "B"),
    ("A. Sample B. subtilis DNA\nC. Control", "A", "B"),
    ("A. 比较 C. elegans 的 DNA\nB. 其他\nC. 对照", "A", "D"),
    ("A. Sample B. subtilis\nB. Sample C. elegans\nC. Control", "B", "D"),
    ("A. alpha B. beta\nC. gamma D. delta", "BD", "E"),
    ("A. first B. second\nC. third", "B", "D"),
])
def test_only_choice_headers_count_for_grading(choices, key, missing):
    q = question(key, options=choices)
    assert engine.mark_answer(q, key)["passed"]
    grade = engine.mark_answer(q | {"answer": missing}, missing)
    assert grade["score"] == 0 and grade["pending_verification"]


@pytest.mark.parametrize("options", [
    "B. Second\nC. Third",
    "A. First\nA. Second\nB. Third",
    "【A】甲【B】乙【B】丙",
])
def test_explicit_options_cannot_be_repaired_by_the_stem(options):
    q = question("A", "Compare A. thaliana with the control.", options=options)
    grade = engine.mark_answer(q, "A")
    assert grade["score"] == 0 and not grade["passed"] and grade["pending_verification"]


def test_quoted_role_names_are_not_extra_requirements_or_verification():
    key = ("攻击是“矛”，说明资产面临怎样的威胁；防御是“盾”，降低发生概率和后果；"
           "情报是“眼睛”，帮助排定优先级；威慑是战略层面的影响，通过可信的处置能力改变对方预期。")
    q = question(key + "\n原解析： N1-11，原题，复习参考。\n第 62 题｜简答题")
    reply = key.replace("“", "").replace("”", "")
    grade = engine.mark_answer(q, reply)
    assert len(grade["rubric"]) == 4 and grade["score"] == 100
    assert grade["pending_verification"]
    assert engine.mark_answer(q, "不是" + reply)["score"] == 75
    assert engine.mark_answer(q, reply.replace("盾", "矛"))["score"] == 75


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
