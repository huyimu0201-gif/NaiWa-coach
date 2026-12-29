"""Phase 3 source, scheduling and portable recall cases. Temporary libraries only."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
from functools import partial

import pytest

from cram_coach import db, mobile, service, srs


def test_duplicate_printed_numbers_follow_file_order_both_ways(tmp_path):
    folder = tmp_path / "book"
    folder.mkdir()
    (folder / "main.md").write_text(
        "## Page 1\nFirst body\n## Page 1\nSecond body\n## Page 2\nThird body\n## Page 1\nAppendix",
        encoding="utf-8",
    )
    (folder / "other.md").write_text("## Page 3\nDifferent file", encoding="utf-8")
    run = partial(service.handle, tmp_path / "data", course="Lecture")
    run("ingest", path=folder, offline=True)
    choices = run("resolve_citation", filename="main.md", num=1)["matches"]
    assert len(choices) == 3
    page = run("source_context", id=choices[0]["id"])
    assert page["previous"] is None
    for position, (num, text) in enumerate(((1, "Second body"), (2, "Third body"), (1, "Appendix"))):
        old = page
        page = run("source_context", id=old["following"]["id"])
        assert page["num"] == num and text in page["body"]
        assert page["previous"] == {"id": old["id"], "num": old["num"]}
        if position == 0:
            assert page["id"] == choices[1]["id"]
    assert page["following"] is None


def test_errata_list_only_seen_originals_and_bind_page(tmp_path):
    service.handle(tmp_path, "demo")
    run = partial(service.handle, tmp_path, course="Orbit")
    assert not run("material_health", issue="erratum")["pages"]
    run("page", id=2)
    [page] = run("material_health", issue="erratum")["pages"]
    [choice] = page["errata"]
    assert page["page_id"] == 2 and choice["question_id"] == 2
    assert choice["stem"] and set(choice) == {"question_id", "stem"}
    edit = dict(question_id=choice["question_id"], answer="C", analysis="", version_notes="Checked source")
    with pytest.raises(LookupError):
        run("course_erratum", page_id=1, **edit)
    assert run("course_erratum", page_id=page["page_id"], **edit)["ok"]
    assert run("material_health", issue="erratum")["total"] == 1


def test_evergreen_reprojects_due_immediately_and_atomically(tmp_path, learned_deck, monkeypatch):
    service.handle(tmp_path, "demo")
    run = partial(service.handle, tmp_path, course="Orbit")
    learned_deck()
    exam = (datetime.now(UTC).date() + timedelta(days=1)).isoformat()
    run("setup", exam_date=exam)
    card = run("flashcards")["cards"][0]
    cid = card["id"]
    before = run("review", card_id=cid, mastery_level=5, timezone="UTC")["card"]
    after = run("evergreen", card_id=cid, evergreen=True)
    assert after["scheduled"] == 1 and after["exam_date"] == exam
    assert after["previous_due_at"] == before["due_at"] < after["due_at"]
    with closing(db.connect(tmp_path)) as conn:
        def state():
            return tuple(conn.execute(
                "SELECT evergreen,due_at,fsrs_state_json FROM srs_cards WHERE id=?", (cid,)
            ).fetchone())

        enabled = state()
        assert enabled[:2] == (1, after["due_at"])
        with monkeypatch.context() as patch:
            def fail(*args, **kwargs):
                raise RuntimeError("reschedule interrupted")

            patch.setattr(srs, "reschedule", fail)
            with pytest.raises(RuntimeError, match="interrupted"):
                run("evergreen", card_id=cid, evergreen=False)
        assert state() == enabled
        run("evergreen", card_id=cid, evergreen=False)
        assert state() == (0, before["due_at"], enabled[2])
        result = run("evergreen", concept_id=card["concept_id"], evergreen=True)
        assert result["scheduled"] >= 1
        assert state() == (0, after["due_at"], enabled[2])
        assert conn.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 1


def test_pocket_cloze_preserves_acronyms_and_rejects_page_labels():
    prompt = "DNA 与 RNA\nA. RNA\nB. DNA"
    assert mobile._hide_copies(prompt, "A") == prompt
    assert mobile._hide_copies("DNA 是 DNA，cDNA", "DNA") == "____ 是 ____，cDNA"
    assert mobile._hide_copies("1 和 123", "1") == "____ 和 123"
    for suffix in ("page 123", "p. 123", "第 123 页", "来源：课件 p.123", "A. DNA", "123"):
        assert mobile._recall_target(suffix) == ("", None)
        assert mobile._recall_target("名称是 RNA\n" + suffix) == ("名称是 RNA", "RNA")
    assert mobile._recall_target("基础知识讲义 123")[1] is None
    assert mobile._recall_target("公式：P = U I (p. 12)")[1] == "P = U I"


def test_audio_brief_honors_classroom_topic_and_rejects_another_course(tmp_path):
    service.handle(tmp_path, "demo")
    run = partial(service.handle, tmp_path, "audio_brief", "Orbit")
    assert {item["page_id"] for item in run()["items"]} == {1, 2, 3}
    assert {item["page_id"] for item in run(concept_id=1)["items"]} == {1, 3}
    assert {item["page_id"] for item in run(concept_id=2)["items"]} == {2}
    with pytest.raises(LookupError):
        run(concept_id=3)
    with pytest.raises(ValueError):
        run(concept_id=True)
    with pytest.raises(ValueError):
        run(concept_id=2, source="today")
