"""Graph evidence stays local, attributed, bounded and separate from grading."""

from contextlib import closing
from datetime import UTC, datetime, timedelta

import pytest

from cram_coach import mastery, service, sprint, srs
from cram_coach.db import connect
from cram_coach.graph import graph
from wave3_graph_fixture import COURSE, grow, seed


@pytest.fixture
def library(tmp_path):
    topics, questions = seed(tmp_path)
    with closing(connect(tmp_path)) as db, db:
        yield db, topics, questions


def read(db, **opts):
    return graph(db, COURSE, {"trace": True, **opts})


def ids(result):
    return [row["id"] for row in result["steps"]]


def test_trace_is_opt_in_and_uses_public_evidence(library, tmp_path):
    db, (first, other, middle, last), (_, _, _, problem) = library
    before = db.total_changes
    graph_data = graph(db, COURSE)
    report = service.handle(tmp_path, "graph", COURSE, trace=True)
    assert graph_data["scope_id"] == report["scope_id"]
    assert "steps" not in graph_data and "questions" not in graph_data
    assert ids(report) == [first, middle, last]
    assert not report["related"] and not report["omitted"]
    a, b, c = report["steps"]
    assert a["formula"]["quote"] == "$v^2-v_0^2=2ax$"
    assert b["condition"]["cite"] == "(运动与力.md p.21)"
    assert b["condition"]["page_id"] == b["formula"]["page_id"]
    assert "质量不变" in b["condition"]["quote"]
    assert c["condition"] is c["formula"] is c["core"] is None
    item = report["questions"][0]
    assert item["kind"] == "paper" and item["number"] == "7"
    assert item["question_id"] == problem and item["concept_id"] == last
    assert item["missed"] and item["tag"] == "misread" and item["score"] == 0
    assert len([q for q in report["questions"] if q["missed"]]) == 2
    for private in ("个人作答", "隐藏内容", "不可见", "解题过程", "answer"):
        assert private not in str(report)
    branch = read(db, concept_id=last, via=other)
    assert ids(branch) == [other, last]
    assert "相对滑动" in branch["steps"][0]["condition"]["quote"]
    assert db.total_changes == before


def test_trace_plan_respects_path_budget_spacing_and_active_course(library, tmp_path):
    db, (first, other, middle, last), (a, b, c, d) = library

    def queue(mode, **opts):
        return read(db, concept_id=last, plan=mode, timezone="UTC", **opts)["queue"]

    assert [t["question_id"] for t in queue("repair")] == [a, c, d]
    assert [t["question_id"] for t in queue("repair", via=other)] == [b, d]
    assert queue("retry", question_id=c)[0]["concept_id"] == middle
    with pytest.raises(LookupError):
        queue("retry", question_id=b)
    (short,) = queue("rescue")
    assert short["question_id"] == d and short["first_step_only"]
    assert short["minutes"] == 3 and short["estimated_minutes"] == 8
    extended = queue("minimum")
    assert sum(item["minutes"] for item in extended) == 14
    assert [task["question_id"] for task in extended][0] == d
    assert {task["question_id"] for task in extended} == {a, c, d}

    db.execute("UPDATE file_tiers SET tier='T2' WHERE file_id=1")
    assert [t["question_id"] for t in queue("repair")] == [c, d]
    mastery.record(db, COURSE, d, True, {})
    assert not queue("retry", question_id=d)
    assert [t["question_id"] for t in queue("minimum")] == [c]
    db.commit()
    service.handle(tmp_path, "course_status", COURSE, status="archived")
    assert read(db, concept_id=first)["steps"]
    with pytest.raises(ValueError, match="Archived"):
        queue("repair")


def test_trace_never_guesses_ownership_or_revives_expired_content(library):
    db, (first, other, middle, last), (a, _, _, d) = library
    db.execute("INSERT INTO concept_pages VALUES(?,?,?)", (other, d, 2))
    assert all(
        item["question_id"] != d for item in read(db, concept_id=last)["questions"]
    )
    with pytest.raises(LookupError):
        read(db, concept_id=last, plan="retry", question_id=d)
    db.execute("UPDATE questions SET concept_id=? WHERE id=?", (last, d))
    assert read(db, concept_id=last)["questions"][0]["question_id"] == d
    db.execute("INSERT INTO retired_files VALUES(?)", (a,))
    db.execute("UPDATE paper_sealed SET hidden=1")
    report = read(db, concept_id=last)
    assert [item["concept_id"] for item in report["questions"]] == [middle]
    assert not report["steps"][0]["formula"]
    assert not read(db, concept_id=first)["questions"]


def test_traces_reject_bad_inputs_stale_scopes_and_live_closed_exams(library, tmp_path):
    db, (first, _, middle, last), _ = library
    for fields in (
        dict(concept_id=True),
        dict(concept_id=2**64),
        dict(concept_id=last, via=first),
        dict(concept_id=middle, via=True),
        dict(plan="unknown"),
        dict(plan="minimum", timezone="invalid-zone"),
        dict(plan="rescue", cram_24h_mode="no"),
    ):
        with pytest.raises(ValueError):
            read(db, **fields)
    with pytest.raises(LookupError):
        read(db, scope_id="not-current", plan="repair")
    service.handle(tmp_path, "setup", "Other")
    with pytest.raises(ValueError):
        service.handle(tmp_path, "graph", "Other", trace=True, concept_id=first)
    service.handle(tmp_path, "mock_create", COURSE, count=1, mode="closed")
    for args in ({}, {"plan": "minimum"}):
        with pytest.raises(sprint.ExamLocked):
            service.handle(tmp_path, "graph", COURSE, trace=True, **args)


def test_latest_review_wins_even_if_offline_replay_arrives_later(library):
    db, (first, *_), (qid, *_) = library
    now = datetime.now(UTC)
    srs.record(db, COURSE, first, qid, 5, reviewed_at=now + timedelta(seconds=2))
    srs.record(db, COURSE, first, qid, 1, reviewed_at=now - timedelta(hours=1))
    (entry,) = read(db, concept_id=first)["questions"]
    assert not entry["missed"] and entry["score"] is None and entry["tag"] is None


def test_missing_dependencies_can_offer_a_unique_named_reference_only(library):
    db, (first, other, _, last), (_, _, _, d) = library
    db.execute("UPDATE concepts SET prereqs='[]' WHERE id=?", (last,))
    assert ids(read(db, concept_id=last)) == [last]
    db.execute(
        "UPDATE questions SET stem='利用速度与位移的关系求制动距离' WHERE id=?", (d,)
    )
    suggestion = read(db, concept_id=last)
    assert suggestion["related"] and ids(suggestion) == [first, last]
    assert not any(e["target"] == last for e in graph(db, COURSE)["edges"])
    db.execute("UPDATE concepts SET title='速度与位移' WHERE id=?", (other,))
    assert ids(read(db, concept_id=last)) == [last]


def test_match_only_public_whole_topic_names(library):
    db, (first, _, _, last), (_, _, _, qid) = library
    db.execute("UPDATE concepts SET prereqs='[]' WHERE id=?", (last,))
    db.execute("UPDATE concepts SET title='line' WHERE id=?", (first,))
    db.execute("UPDATE questions SET stem='A linear fit' WHERE id=?", (qid,))
    assert ids(read(db, concept_id=last)) == [last]
    db.execute("UPDATE questions SET stem='Fit a line' WHERE id=?", (qid,))
    assert ids(read(db, concept_id=last)) == [first, last]
    db.execute("INSERT INTO paper_sealed VALUES(?,0)", (first,))
    assert ids(read(db, concept_id=last)) == [last]


def test_pair_the_nearest_formula_without_crossing_unrelated_paragraphs(library):
    db, (first, *_), _ = library
    db.execute(
        "UPDATE pages SET body=? WHERE id=?",
        ("$v=x/t$\n$F=ma$\n适用条件：质量保持不变", first),
    )
    item = read(db, concept_id=first)["steps"][0]
    assert item["formula"]["quote"] == "$F=ma$"
    assert "质量" in item["condition"]["quote"]
    db.execute(
        "UPDATE pages SET body=? WHERE id=?",
        ("$F=ma$\n下一小节\n相关原理\n适用条件：弹性限度内", first),
    )
    assert not read(db, concept_id=first)["steps"][0]["condition"]


def test_long_paths_and_large_shared_pages_are_bounded(library):
    db, (first, *_), _ = library
    db.executemany(
        """INSERT INTO concepts(id,course,title,chapter,prereqs)
           VALUES(?,?,'Sample','More',?)""",
        ((i, COURSE, f"[{i - 1}]") for i in range(5, 1006)),
    )
    db.executemany(
        "INSERT INTO questions(course,page_id,stem) VALUES(?,1,?)",
        ((COURSE, "题" * 1024) for _ in range(100)),
    )
    result = read(db, concept_id=1005)
    assert len(ids(result)) == 6 and ids(result)[0] == first
    assert result["omitted"] == 998
    assert len(result["questions"]) <= 7
    assert all(len(q["quote"]) <= 320 for q in result["questions"])


def test_conditions_must_come_from_same_source_not_answer_text(library):
    db, (first, other, *_), _ = library
    db.execute(
        "UPDATE pages SET body=? WHERE id=?",
        ("$F=ma$\nQ: 2+2\nAnswer: Never quote\n适用条件：不公开", first),
    )
    db.execute("INSERT INTO concept_pages VALUES(?,?,?)", (first, other, 2))
    db.execute(
        "UPDATE pages SET body='适用条件：另一页的无关条件' WHERE id=?", (other,)
    )
    result = read(db, concept_id=first)
    assert result["steps"][0]["formula"]["quote"] == "$F=ma$"
    assert not result["steps"][0]["condition"]
    assert "不公开" not in str(result)


def test_just_graded_item_stays_visible_in_a_large_topic(library):
    db, (first, *_), _ = library
    for n in range(22):
        qid = db.execute(
            "INSERT INTO questions(course,page_id,stem) VALUES(?,1,?)",
            (COURSE, f"Exercise {n}"),
        ).lastrowid
        db.execute(
            "INSERT INTO attempts(course,qid,score,mistake_tag) VALUES(?,?,45,'omission')",
            (COURSE, qid),
        )
    ordinary = read(db, concept_id=first)["questions"]
    assert all(row["question_id"] != qid for row in ordinary)
    focused = read(db, concept_id=first, question_id=qid)["questions"][0]
    assert focused["question_id"] == qid and focused["score"] == 45
    assert focused["quote"] == ""  # Keep the past grade, never the partial title.
    with pytest.raises(ValueError):
        read(db, concept_id=first, question_id=True)


def test_legacy_attempt_is_visible_without_fabricating_review_logs(library):
    db, (_, other, *_), (_, qid, *_) = library
    db.execute(
        "INSERT INTO attempts(course,qid,score,mistake_tag) VALUES(?,?,45,'wrong_method')",
        (COURSE, qid),
    )
    topic = next(n for n in graph(db, COURSE)["nodes"] if n["id"] == other)
    assert topic["status"] == "weak"
    assert topic["review_red"] == 0
    assert read(db, concept_id=other)["questions"][0]["score"] == 45


@pytest.fixture
def large_library(library):
    db, _, _ = library
    total = 2000
    grow(db, total, miss_every=1)
    return db, total


def test_course_size_does_not_multiply_owner_lookup_work(large_library):
    db, total = large_library
    # A generous SQLite instruction budget avoids machine-speed assumptions.
    # A per-question scan of the course would need tens of millions of opcodes.
    ticks = iter(range(500))
    db.set_progress_handler(lambda: next(ticks, 500) == 500, 10000)
    try:
        assert read(db)["questions"]
        assert read(db, concept_id=total, plan="rescue")["queue"]
    finally:
        db.set_progress_handler(None, 0)


@pytest.mark.parametrize("report", ["legacy_attempts", "fsrs_lapses"])
def test_missed_questions_use_page_index_on_both_dashboard_and_graph(
    large_library, report
):
    db, total = large_library
    if report == "fsrs_lapses":
        db.execute(
            """INSERT INTO srs_cards(
                   course,question_id,card_type,front,back,source_ref,
                   fsrs_state_json,due_at,lapses,created_at)
               SELECT course,id,'check',stem,'','','{}','2099-01-01',1,'2026-01-01'
               FROM questions WHERE id>4"""
        )
    # Both paths infer an owner when the old question has no explicit topic.
    # Check the first and last owner as well as the work done to find them.
    ticks = iter(range(500))
    db.set_progress_handler(lambda: next(ticks, 500) == 500, 10000)
    try:
        if report == "legacy_attempts":
            owners = {c["concept_id"] for c in srs._radar(db, COURSE)["weak_points"]}
        else:
            owners = {n["id"] for n in graph(db, COURSE)["nodes"] if n["fsrs_lapses"]}
        assert {5, total + 4} <= owners
    finally:
        db.set_progress_handler(None, 0)
