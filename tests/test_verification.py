"""Evidence must survive restarts, edits, disclosure and concurrent submissions."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import partial
import json
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from cram_coach import (
    engine,
    mobile,
    providers,
    service,
    snapshots,
    sprint,
    verification,
    web,
)
from cram_coach.db import connect


@pytest.fixture
def course(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Lab'),('Other')")
        for i, (chapter, title, training, holdout) in enumerate(
            [
                ("Alpha", "乘法计算", ("2 × 4", "8"), ("71 × 3", "213")),
                ("Beta", "减法计算", ("7 - 2", "5"), ("85 - 6", "79")),
            ],
            1,
        ):
            db.execute(
                "INSERT INTO concepts(id,course,chapter,title,stars,locked) VALUES(?,'Lab',?,?,3,1)",
                (i, chapter, title),
            )
            db.execute(
                "INSERT INTO files(id,course,path) VALUES(?,'Lab',?)",
                (i, chapter + ".md"),
            )
            text = f"先读题意。\nQ: {training[0]}\nQ: {holdout[0]}\nAnswer: {holdout[1]}\nSecret key"
            db.execute(
                "INSERT INTO pages VALUES(?,'Lab',?,?,1,?,?,0,?)",
                (i, i, chapter + ".md", chapter, text, title),
            )
            db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (i, i))
            db.execute(
                "INSERT INTO idx(rowid,title,anchor,body) VALUES(?,?,?,?)",
                (i, chapter, title, text),
            )
            db.executemany(
                """INSERT INTO questions(course,page_id,concept_id,stem,answer)
                   VALUES('Lab',?,?,?,?)""",
                [(i, i, *pair) for pair in (training, holdout)],
            )
    return partial(service.handle, tmp_path, course="Lab")


def node(run, cid=1):
    return next(n for n in run("outline")["concepts"] if n["id"] == cid)


def test_shared_page_does_not_multiply_owned_question_checks(course, tmp_path, monkeypatch):
    with closing(connect(tmp_path)) as db, db:
        before = verification.Pool(db, "Lab")
        for i in range(80):
            cid = db.execute(
                "INSERT INTO concepts(course,chapter,title,active) VALUES('Lab','More',?,?)",
                (str(i), i % 2),
            ).lastrowid
            db.execute("INSERT INTO concept_pages VALUES(?,1,1)", (cid,))
        seen = []
        valid = verification.question_quality.valid

        def record(row):
            seen.append(row["id"])
            return valid(row)

        monkeypatch.setattr(verification.question_quality, "valid", record)
        after = verification.Pool(db, "Lab")
        assert after.held == before.held == {2, 4}
        assert after.ambiguous == before.ambiguous == set()
        assert sorted(seen) == [1, 2, 3, 4]

        # Without an explicit owner the other active mappings still count.
        db.execute("UPDATE questions SET concept_id=NULL WHERE id=2")
        db.execute("UPDATE questions SET concept_id=2 WHERE id=1")
        unbound = verification.Pool(db, "Lab")
        assert verification.fingerprint("71 × 3") in unbound.ambiguous
        assert verification.fingerprint("2 × 4") in unbound.keys
        assert verification.fingerprint("2 × 4") not in unbound.by_topic[2]
        assert 2 not in unbound.held


def test_disjoint_training_sources_cards_mock_and_pocket(course, tmp_path, monkeypatch):
    from cram_coach import learning_path

    assert node(course)["holdout_remaining"] == 1
    with closing(connect(tmp_path)) as db, db:
        db.execute(
            "INSERT INTO questions(course,page_id,concept_id,stem,answer) VALUES('Lab',1,1,'71*3','213')"
        )
        db.execute(
            "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Lab','T0','manual')"
        )
        db.commit()
        assert verification.Pool(db, "Lab").held == {2, 4, 5}
        pocket = mobile.snapshot(db, "Lab")
        db.commit()
    assert {q["qid"] for q in pocket["t0_questions"]} == {1}
    lesson = course("tutor_live", id=1)
    assert lesson["live"]["check"]["question_id"] == 1
    assert lesson["live"]["strategy"]["knowledge_type"] == "procedure"
    calls = []

    def teacher(data, task, material, cancel, **kw):
        calls.append(material)
        return dict(provider="codex", text="先读题。")

    monkeypatch.setattr(providers, "run", teacher)
    service.model(
        tmp_path,
        "tutor_live",
        "Lab",
        intent="teach",
        session_id=lesson["session"]["id"],
        last_turn_id=lesson["turns"][-1]["id"],
    )
    assert calls
    with pytest.raises(LookupError):
        course("drill", question_id=2)
    with closing(connect(tmp_path)) as db, db:
        learning_path.complete(db, "Lab", 1)
    assert not node(course)["verified_mastery"]
    assert node(course)["lesson_passed"]
    assert node(course)["mastery"] < 3
    data = [
        pocket,
        lesson,
        calls,
        course("concept", id=1),
        course("review_queue"),
        course("lesson_start", id=1),
        course("flashcards"),
        course("priority_queue"),
        course("source_context", id=1),
        course("search", query="Secret"),
        course("graph", trace=True, concept_id=1),
        course("audio_brief"),
        course("search_evidence", query="Secret"),
    ]
    assert all(value not in str(data) for value in ("71 × 3", "71*3", "Secret key"))
    check = course("verification_start", concept_id=1)["check"]
    assert check["kind"] == "holdout"
    assert set(check) == {"token", "kind", "stem", "options"}
    assert course("verification_submit", token=check["token"], answer="213")[
        "verified_mastery"
    ]
    assert node(course)["study_state"] == "verified"
    assert node(course)["holdout_remaining"] == 0
    assert not course("remediation_queue")["items"]
    assert next(n for n in course("graph")["nodes"] if n["id"] == 1)["verified_mastery"]
    with pytest.raises(LookupError):
        course("verification_submit", token=check["token"], answer="213")


@pytest.mark.parametrize(
    "flags",
    [
        {"used_hint": True},
        {"closed_book": False},
        {"peeked_answer": True},
        {"uncertain": True},
        {"guessed": True},
        {"mistake_tag": "guessed"},
        {"skip": True},
        {"mastery_level": 2},
    ],
)
def test_assisted_or_skipped_never_verifies(course, flags):
    check = course("tutor_live", id=1, intent="test_me")["check"]
    result = course("verification_submit", token=check["token"], answer="213", **flags)
    assert not result["verified_mastery"] and not node(course)["lesson_passed"]
    assert node(course)["study_state"] == "remedial"
    assert course("outline")["new_concept_ids"] == [2]
    assert course("remediation_queue", due_only=True)["total"] == 0
    assert not course("remediation_queue")["items"][0]["due"]
    next_check = course("verification_start", concept_id=1)["check"]
    assert (
        next_check["kind"] == "verified_variant" and next_check["stem"] != check["stem"]
    )
    answer = engine.arithmetic(next_check["stem"])[1]
    assert course("verification_submit", token=next_check["token"], answer=answer)[
        "verified_mastery"
    ]
    assert course("remediation_queue")["total"] == 0


def test_visibility_invalidation_and_atomic_submission(course, tmp_path):
    def submit():
        try:
            return course("verification_submit", token=check["token"], answer="213")[
                "outcome"
            ]
        except LookupError:
            return "consumed"

    check = course("verification_start", concept_id=1)["check"]
    with pytest.raises(LookupError):
        service.handle(
            tmp_path, "verification_submit", "Other", token=check["token"], answer="213"
        )
    with pytest.raises(ValueError):
        course("verification_submit", token=check["token"], answer="213", used_hint=1)
    course("page", id=1)
    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(lambda _: submit(), range(2))) == [
            "assisted",
            "consumed",
        ]
    assert not node(course)["verified_mastery"]
    with closing(connect(tmp_path)) as db:
        assert db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 1


def test_source_reader_explicitly_reveals_and_invalidates_holdout(course):
    preview = course("source_context", id=1)
    assert preview["partial"] and not preview["can_edit"]
    assert "71 × 3" not in preview["body"]
    check = course("verification_start", concept_id=1)["check"]
    with pytest.raises(ValueError):
        course("source_context", id=1, reveal="true")
    full = course("source_context", id=1, reveal=True)
    assert full["can_edit"] and not full.get("partial")
    assert "71 × 3" in full["body"]
    assert course("verification_submit", token=check["token"], answer="213")["outcome"] == "assisted"


def test_unmapped_duplicate_cannot_disclose_holdout_in_any_source(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO files(id,course,path) VALUES(3,'Lab','unmapped.md')")
        db.execute("""INSERT INTO pages(id,course,file_id,filename,num,title,anchor,ocr,body)
                   VALUES(3,'Lab',3,'unmapped.md',1,'Unmapped','x = 71 × 3',0,'71 × 3 = 213')""")
        db.execute("INSERT INTO questions(course,page_id,stem,answer) VALUES('Lab',3,'71*3','213')")
        assert verification.Pool(db, "Lab").pages == {1, 2, 3}
    assert course("source_context", id=3)["partial"]


def test_cheatsheet_does_not_leak_the_held_page_formula(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE pages SET anchor='x = 71 × 3',body=body||char(10)||'x = 71 × 3' WHERE id=1")
    assert "x = 71 × 3" not in str(course("cheatsheet", mode="closed"))


def test_previews_and_training_variants_do_not_reproduce_an_unseen_original(
    course, tmp_path
):
    from cram_coach import mastery, problem_first

    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE questions SET stem='3 × 4 = ?',answer='12' WHERE id=2")
        db.execute(
            "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Lab','T0','manual')"
        )
        row = dict(db.execute("SELECT * FROM questions WHERE id=1").fetchone())
        pending = mastery.progress(db, "Lab")["recommendations"]
        assert len(pending) == 1 and pending[0]["variant"]["stem"] == "4 × 4"
        assert problem_first._variant(db, row, "", None, {})["stem"] == "4 × 4"
        qid = engine.variant(db, row, False, {})
        assert (
            db.execute("SELECT stem FROM questions WHERE id=?", (qid,)).fetchone()[0]
            == "4 × 4"
        )
    check = course("verification_start", concept_id=1)["check"]
    assert check["kind"] == "holdout" and check["stem"] == "3 × 4 = ?"


def test_t0_transfer_preview_cannot_be_a_verification_variant(course, tmp_path):
    from cram_coach import mastery

    with closing(connect(tmp_path)) as db, db:
        db.execute("DELETE FROM questions WHERE id=2")
        db.execute("UPDATE questions SET stem='8 × 4',answer='32',page_id=1 WHERE id=3")
        db.execute("UPDATE questions SET concept_id=1 WHERE id=3")
        db.execute(
            "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(1,'Lab','T0','manual')"
        )
        verification.expose(db, "Lab", ["8 × 4"])
        prompts = [
            x["variant"]["stem"] for x in mastery.progress(db, "Lab")["recommendations"]
        ]
    assert "9 × 4" in prompts
    check = course("verification_start", concept_id=1)["check"]
    assert check["kind"] == "verified_variant" and check["stem"] not in prompts


def test_no_unverified_or_stale_fallback(course, tmp_path):
    issued = course("verification_start", concept_id=1)["check"]
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE questions SET answer='212' WHERE id=2")
        db.execute("UPDATE questions SET label=? WHERE id=1", (engine.GENERATED,))
    with pytest.raises(ValueError):
        course("verification_submit", token=issued["token"], answer="212")
    assert not course("verification_start", concept_id=1)["available"]
    assert not course("blind_test")["available"]
    assert not node(course)["verified_mastery"]
    assert course("verification_start", concept_id=2)["check"]["kind"] == "holdout"


def test_blind_check_requires_first_step_and_conceals_topic(course):
    items = course("blind_test", count=8)["items"]
    assert {c["stem"] for c in items} == {"71 × 3", "85 - 6"}
    for item in items:
        assert set(item) == {"stem", "options", "token", "kind"}
        assert all(x not in str(item) for x in ("Alpha", "Beta", ".md", "计算"))
        answer = engine.arithmetic(item["stem"])[1]
        with pytest.raises(ValueError):
            course("verification_submit", token=item["token"], answer=answer)
        first = "不懂题型" if answer == "79" else "用乘法计算"
        grade = course(
            "verification_submit", token=item["token"], answer=answer, first_step=first
        )
        assert (
            grade["first_step_matched"]
            == grade["verified_mastery"]
            == (answer == "213")
        )
    assert course("error_profile")["counts"] == {"recognition": 1}
    assert [r["concept_id"] for r in course("remediation_queue")["items"]] == [2]


@pytest.mark.parametrize("bare_operands", [False, True])
def test_correct_answer_with_unrelated_setup_is_not_a_pass(course, bare_operands):
    for item in course("blind_test")["items"]:
        step = "123 × 4" if "×" in item["stem"] else "85 + 6"
        if bare_operands:
            step = "71, 3" if "×" in item["stem"] else "85, 6"
        answer = engine.arithmetic(item["stem"])[1]
        result = course(
            "verification_submit", token=item["token"], first_step=step, answer=answer
        )
        assert result["outcome"] == "start_unverified"
        assert not result["verified_mastery"]


def test_migrating_legacy_ungraded_examples_preserves_exposure(course, tmp_path):
    from cram_coach import db as storage

    with closing(connect(tmp_path)) as db, db:
        db.execute("DROP TABLE question_views")
        db.executemany(
            "INSERT INTO tutor_sessions(course,concept_id,current_step,status,lesson_json) VALUES('Lab',1,1,'active',?)",
            [
                (json.dumps(lesson),)
                for lesson in [
                    {"question_id": 2},
                    {"question": {"stem": "7 - 2"}, "variant": {"stem": "8 - 2"}},
                    {"checks": [{"stem": "85 - 6"}]},
                ]
            ],
        )
        storage.migrate(db)
        storage.migrate(db)
        assert db.execute("SELECT count(*) FROM question_views").fetchone()[0] == 4
    assert all(node(course, i)["holdout_remaining"] == 0 for i in (1, 2))
    assert (
        course("verification_start", concept_id=1)["check"]["kind"]
        == "verified_variant"
    )


def test_student_correction_follows_provider_and_course(course, tmp_path, monkeypatch):
    course("study_settings", study_mode="deep")
    token = course("verification_start", concept_id=1)["check"]["token"]
    course("verification_submit", token=token, answer="212")
    history = course("error_profile")
    assert history["counts"] == {"calculation": 1}
    eid = history["items"][0]["id"]
    with pytest.raises(LookupError):
        service.handle(tmp_path, "correct_error", "Other", id=eid, tag="english")
    with pytest.raises(ValueError):
        course("correct_error", id=eid, tag="arbitrary instruction")
    assert course("correct_error", id=eid, tag="english")["items"][0]["corrected"]
    state = course("tutor_live", id=1)
    calls = []

    def teach(data, task, material, cancel, **kw):
        provider = providers.settings(data)["core"]
        if material["request"] == "generate_check":
            return dict(provider=provider, text="{}")
        calls.append((provider, material["error_profile"], kw["instruction"]))
        return dict(provider=provider, text="先复述英文条件。")

    monkeypatch.setattr(providers, "run", teach)
    for provider in ("doubao", "codex", "claude", "openai"):
        providers.save(tmp_path, {"core": provider})
        state = service.model(
            tmp_path,
            "tutor_live",
            "Lab",
            intent="teach",
            session_id=state["session"]["id"],
            last_turn_id=state["turns"][-1]["id"],
        )
        name, profile, instruction = calls[-1]
        assert name == provider and profile[0]["tag"] == "english"
        assert "逐步撤去" in instruction
    course("correct_error", id=eid, tag=None)
    assert course("error_profile")["items"] == []
    for tag in history["tags"]:
        course("correct_error", concept_id=2, tag=tag)
    assert len(course("error_profile", concept_id=2)["counts"]) == 7
    assert not course("error_profile", concept_id=1)["items"]


def test_live_skip_and_ordinary_practice_enter_separate_queue(course, tmp_path):
    course("coach_mode", coach_mode="free")
    state = course("tutor_live", id=1)
    course(
        "tutor_live",
        session_id=state["session"]["id"],
        intent="skip",
        last_turn_id=state["turns"][-1]["id"],
    )
    assert course("priority_queue")["remediation"]["items"][0]["reason"] == "skipped"
    assert not course("review_queue")["cards"]
    course("drill", question_id=3)
    course("next")
    course("next")
    course("submit-intuition", intuition="两数相减")
    course("grade", answer="6")
    assert course("error_profile", concept_id=2)["counts"] == {"calculation": 1}
    assert course("remediation_queue")["total"] == 2
    assert not course("outline")["new_concept_ids"]
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE learning_state SET due_at='2000-01-01' WHERE concept_id=1")
    assert course("remediation_queue", due_only=True)["due_count"] == 1
    course("lesson_skip", concept_id=1)
    assert not course("remediation_queue", due_only=True)["items"]


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("年份和人名", "fact"),
        ("动量的概念", "concept"),
        ("面积公式", "procedure"),
        ("例外和适用范围", "rule"),
        ("定理证明", "reasoning"),
        ("综合案例分析", "application"),
    ],
)
def test_adaptive_strategy(title, expected):
    method = verification.strategy({"title": title})
    assert method["knowledge_type"] == expected
    assert method["probe"] and method["teaching"]
    assert len({verification.stage(method, i)["probe"] for i in (1, 2, 3)}) == 3


def test_lecture_only_classification_and_english_self_report(course, tmp_path):
    from cram_coach import learning_evidence

    with closing(connect(tmp_path)) as db, db:
        db.execute("DELETE FROM questions WHERE concept_id=1")
        db.execute("UPDATE concepts SET title='许可证' WHERE id=1")
        db.execute("UPDATE pages SET body='许可证适用的条件及例外' WHERE id=1")
    assert node(course)["knowledge_type"] == "rule"
    assert course("tutor_live", id=1)["live"]["strategy"]["knowledge_type"] == "rule"
    assert learning_evidence.infer("choice", "误解了英文的否定词") == "english"


def test_rename_snapshot_and_restore_remap(course, tmp_path):
    course("lesson_skip", concept_id=2)
    course("correct_error", concept_id=2, tag="condition")
    item = course("verification_start", concept_id=1)["check"]
    course("course_rename", new_name="Renamed")
    output = tmp_path / "copy"
    service.handle(output, "demo")
    snapshots.restore(output, snapshots.backup(tmp_path, "Renamed"), "Renamed")
    run = partial(service.handle, output, course="Renamed")
    assert run("remediation_queue")["items"][0]["concept_id"] != 2
    assert run("error_profile")["counts"] == {"condition": 1}
    assert run("verification_submit", token=item["token"], answer="213")[
        "verified_mastery"
    ]
    assert service.handle(output, "error_profile", "Orbit")["total"] == 0


def test_private_package_only_restores_verified_state_for_an_explicit_new_copy(
    course, tmp_path
):
    from cram_coach import course_package

    token = course("verification_start", concept_id=1)["check"]["token"]
    course("verification_submit", token=token, answer="213")
    token = course("verification_start", concept_id=2)["check"]["token"]
    course("verification_submit", token=token, answer="23")
    course("correct_error", id=course("error_profile")["items"][0]["id"], tag="english")
    payload = course_package.export_course(tmp_path, "Lab", include_private=True)
    dest = tmp_path / "copies"
    course_package.import_course(dest, payload, "Public")
    course_package.import_course(dest, payload, "Personal", include_private=True)
    public = partial(service.handle, dest, course="Public")
    personal = partial(service.handle, dest, course="Personal")
    assert not public("error_profile")["total"]
    assert not public("remediation_queue")["total"]
    assert all(n["holdout_remaining"] == 1 for n in public("outline")["concepts"])
    assert [n["verified_mastery"] for n in personal("outline")["concepts"]].count(
        True
    ) == 1
    assert personal("remediation_queue")["total"] == 1
    entry = personal("error_profile")["items"][0]
    assert entry["corrected"] and entry["tag"] == "english" and entry["attempt_id"]
    personal("correct_error", id=entry["id"], tag="condition")
    course_package.import_course(dest, payload, "Personal", include_private=True)
    assert personal("error_profile")["counts"] == {"condition": 1}


def test_http_and_exam_lock(course, tmp_path):
    with web.server(tmp_path, 0) as srv:
        thread = Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:

            def post(path, **args):
                url = f"http://127.0.0.1:{srv.server_port}/api/" + path
                with urlopen(
                    Request(
                        url,
                        data=json.dumps(dict(course="Lab", **args)).encode(),
                        headers={"Content-Type": "application/json"},
                    )
                ) as resp:
                    return json.load(resp)

            first = post("verification/start", concept_id=1)["check"]
            course("mock_create", mode="closed", count=1)
            with pytest.raises(HTTPError) as err:
                post("verification/submit", token=first["token"], answer="213")
            assert err.value.code == 423
            for action in verification.ACTIONS:
                with pytest.raises(sprint.ExamLocked):
                    course(action)
        finally:
            srv.shutdown()
            thread.join()


@pytest.mark.parametrize("step", ["合外力一定大于零", "B", "A", "匀速直线运动", "大于零"])
def test_blind_choice_rejects_unsupported_first_step(course, tmp_path, step):
    with closing(connect(tmp_path)) as db, db:
        db.execute("""UPDATE questions SET stem='静止时合外力是多少？',
                      options='A. 零'||char(10)||'B. 不一定',answer='A' WHERE id=1""")
        db.execute("""UPDATE questions SET stem='匀速直线运动时合外力是多少？',
                      options='A. 零'||char(10)||'B. 大于零',answer='A',
                      analysis='匀速直线运动的加速度为零，由牛顿第二定律可知合外力为零'
                      WHERE id=2""")
    item = next(x for x in course("blind_test")["items"] if "匀速" in x["stem"])
    result = course("verification_submit", token=item["token"], answer="A", first_step=step)
    assert result["grade"]["score"] == 100
    assert not result["first_step_matched"] and not result["verified_mastery"]
    assert result["pending_verification"] and node(course)["in_remediation"]
    assert node(course)["mastery_level"] < 5


@pytest.mark.parametrize("step", ["71×3=999", "先乘法再加法", "先用减法，不是乘法", "71×3=9=213"])
def test_blind_arithmetic_rejects_conflicting_setup(step):
    assert not verification._blind_start({"stem": "71 × 3", "options": ""}, "", step)


def test_one_point_variant_cannot_clear_multi_point_miss(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("DELETE FROM questions WHERE id=2")
        db.execute("UPDATE questions SET stem='列出三个守恒量',answer='能量；动量；角动量' WHERE id=1")
    course("drill", question_id=1)
    course("next")
    course("next")
    course("submit-intuition", intuition="根据外力条件寻找不变量")
    course("grade", answer="无法判断")
    check = course("verification_start", concept_id=1)["check"]
    assert "第 1 个要点" in check["stem"]
    result = course("verification_submit", token=check["token"], answer="能量")
    assert result["grade"]["score"] == 100
    assert result["grade"]["uncovered_points"] == [
        {"question_id": 1, "point": 2}, {"question_id": 1, "point": 3},
    ]
    assert result["outcome"] == "pending_verification" and not result["verified_mastery"]
    assert node(course)["mastery_level"] < 5
    assert course("remediation_queue")["total"] == 1
    assert next(n for n in course("graph")["nodes"] if n["id"] == 1)["review_red"]


@pytest.mark.parametrize("key,answer,passed", [
    ("5 mW", "5mW", True),
    ("5 mW", "5 MW", False),
    ("1.2", "12。", False),
    ("1", "x!=1", False),
    ("1", "x<=1", False),
    ("能量守恒", "能量守恒的说法是错误的", False),
    ("能量守恒", "能量守恒", False),
])
def test_local_grade_must_support_verification(course, tmp_path, key, answer, passed):
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE questions SET stem='判断以下物理现象？',answer='外力平衡' WHERE id=1")
        db.execute("UPDATE questions SET stem='给出物理量的值或判据？',answer=? WHERE id=2", (key,))
    item = course("verification_start", concept_id=1)["check"]
    result = course("verification_submit", token=item["token"], answer=answer)
    assert result["verified_mastery"] is passed
    assert node(course)["verified_mastery"] is passed
    if not passed:
        assert node(course)["mastery_level"] < 5


def test_invalid_chain_cannot_certify_variant(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("DELETE FROM questions WHERE id=2")
        db.execute("UPDATE questions SET stem='2+3',answer='5' WHERE id=1")
    item = course("verification_start", concept_id=1)["check"]
    assert item["stem"] == "9+3"
    result = course("verification_submit", token=item["token"], answer="9+3=100=12")
    assert not result["verified_mastery"] and not result["grade"]["passed"]
    assert node(course)["mastery_level"] < 5


def test_verification_requires_an_explicit_key(course, tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE questions SET answer='' WHERE concept_id=1")
    assert not course("verification_start", concept_id=1)["available"]


@pytest.mark.parametrize("submission", [{"answer": "213"}, {"skip": True}])
def test_stale_ticket_http_recovery_preserves_history(course, tmp_path, submission):
    token = course("verification_start", concept_id=1)["check"]["token"]
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE pages SET anchor='新依据' WHERE id=1")
    with web.server(tmp_path, 0) as srv:
        thread = Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            for reason in ("source_changed", "invalid_or_consumed"):
                with pytest.raises(HTTPError) as error:
                    urlopen(Request(
                        f"http://127.0.0.1:{srv.server_port}/api/verification/submit",
                        data=json.dumps(dict(course="Lab", token=token, **submission)).encode(),
                        headers={"Content-Type": "application/json"},
                    ))
                assert error.value.code == 409
                assert json.load(error.value) == dict(error="stale_check", reason=reason, recoverable=True)
        finally:
            srv.shutdown()
            thread.join()
    with closing(connect(tmp_path)) as db:
        assert db.execute("SELECT outcome FROM verification_trials WHERE token=?", (token,)).fetchone()[0] == "stale_check"
        assert not db.execute("SELECT 1 FROM attempts").fetchone()
    assert course("verification_start", concept_id=1)["check"]["token"] != token
