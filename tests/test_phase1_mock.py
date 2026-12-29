"""Regression cases for local scoring, preflight and deadline settlement."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
import json

import pytest

from cram_coach import mock_exam
from cram_coach.db import connect


@pytest.fixture
def paper(tmp_path):
    with closing(connect(tmp_path)) as db:
        with db:
            db.execute("INSERT INTO courses(name) VALUES ('Power')")
            db.execute("INSERT INTO files(id,course,path) VALUES(1,'Power','lecture')")
            db.execute("INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Power','T0','manual')")
            db.execute(
                """INSERT INTO pages(id,course,file_id,title,anchor,body,filename,num)
                   VALUES(1,'Power',1,'力学','匀速直线运动','运动学','lecture',1)"""
            )

        def create(stem=None, answer="", options="", **args):
            if stem:
                with db:
                    db.execute(
                        """INSERT INTO questions(course,page_id,stem,answer,options)
                           VALUES('Power',1,?,?,?)""", (stem, answer, options)
                    )
            return call("mock_create", mode="closed", count=1, duration_min=1, **args)

        def call(action, model=None, **args):
            with db:
                return mock_exam.dispatch(db, "Power", action, args, model)

        yield db, create, call


@pytest.mark.parametrize(
    "stem,answer,options,response",
    [
        ("选出正确的一项", "A", "A. 甲\nB. 乙", "B"),
        ("求电路功率", "5 mW", "", "5 MW"),
        ("9+3", "12", "", "9+3=100=12"),
        ("写出守恒律", "能量守恒", "", "能量守恒的说法是错误的"),
    ],
)
def test_local_key_vetoes_false_positive_grader(paper, stem, answer, options, response):
    db, create, call = paper
    create(stem, answer, options, dual_grade=True)
    call("mock_save", exam_id=1, item_id=1, student_answer=response)
    calls = []

    def grader(task, material, instruction):
        calls.append(task)
        return json.dumps({"items": [{"item_id": 1, "rubric": [{"hit": True, "feedback": "yes"}]}]})

    result = call("mock_submit", exam_id=1, model=grader)
    assert "grade" in calls
    assert not result["passed"] and result["score"] == 0
    item = result["items"][0]
    assert not item["rubric"][0]["hit"] and not item["cross_grade"]
    assert not db.execute("SELECT 1 FROM t0_events WHERE outcome='clean'").fetchone()


def test_closed_preflight_rejects_empty_and_legacy_recitation(paper):
    db, create, call = paper
    with pytest.raises(LookupError, match="No matching paper"):
        create(allow_short=True)
    assert not mock_exam.closed_lock(db, "Power")
    call("mock_create", mode="open", count=1)
    assert "复述" in db.execute("SELECT stem FROM questions").fetchone()[0]
    with pytest.raises(LookupError, match="No matching paper"):
        create(allow_short=True)
    assert not mock_exam.closed_lock(db, "Power")
    create("2+3", "5")
    call("mock_submit", exam_id=2)
    with pytest.raises(LookupError, match="1/2"):
        call("mock_create", count=2, mode="closed")
    assert len(call("mock_create", count=2, mode="closed", allow_short=True)["items"]) == 1


def test_deadline_rejects_last_edit_and_settles_received_revision(paper, monkeypatch):
    db, create, call = paper
    now = datetime(2030, 1, 1, tzinfo=UTC)
    monkeypatch.setattr(mock_exam, "_now", lambda: now)
    exam = create("9+3", "12")
    deadline = datetime.fromisoformat(exam["deadline"])
    now = deadline - timedelta(milliseconds=1)
    call("mock_save", exam_id=1, item_id=1, revision=0, student_answer="1")
    for now in [deadline, deadline + timedelta(seconds=1)]:
        with pytest.raises(ValueError, match="closed"):
            call("mock_save", exam_id=1, item_id=1, revision=1, student_answer="12")
    received = call("mock_get", exam_id=1)
    assert received["remaining_seconds"] == 0 and received["revision"] == 1
    assert received["items"][0]["student_answer"] == "1"
    with pytest.raises(ValueError, match="Stale exam"):
        call("mock_submit", exam_id=1, revision=0)
    settled = call("mock_submit", exam_id=1, revision=1, tier="local")
    assert settled["score"] == 0 and settled["status"] == "submitted"
    assert not mock_exam.closed_lock(db, "Power")
    assert call("mock_submit", exam_id=1, revision=1) == settled
