"""Offline scripts and portable, face-by-face Anki coverage on synthetic data."""

from base64 import b64encode
from contextlib import closing
from io import BytesIO
import json
import re
import sqlite3
from zipfile import ZipFile

import genanki
from PIL import Image
import pytest

from cram_coach import service, sprint, study_cards
from cram_coach.db import connect
from cram_coach.speech_text import spoken


@pytest.fixture
def orbit(tmp_path):
    service.handle(tmp_path, "demo")

    def run(action="audio_brief", **kwargs):
        return service.handle(tmp_path, action, "Orbit", **kwargs)

    return run


def _records(path):
    with closing(connect(path)) as db:
        return {
            table: list(map(tuple, db.execute("SELECT * FROM " + table)))
            for table in (
                "questions",
                "srs_cards",
                "review_logs",
                "attempts",
                "t0_events",
                "paper_reveals",
                "tutor_sessions",
            )
        }


def test_brief_is_read_only_bounded_local_and_source_mapped(orbit, tmp_path):
    before = _records(tmp_path)
    assert orbit(source="today")["items"] == []
    brief = orbit(source="course")
    assert _records(tmp_path) == before
    assert brief["count"] == 3 and 180 <= brief["estimated_seconds"] <= 300
    assert len(brief["items"]) <= 2 * brief["count"]
    assert {item["question_id"] for item in brief["items"]} == {1, 2, 3}
    assert "16 米" in brief["text"] and "等于多少" in brief["text"]
    for n, item in enumerate(brief["items"], 1):
        page = orbit("page", id=item["page_id"])
        assert item["source"] == f"questions.md p.{page['num']}"
        assert f"{n:02d} · {item['source']}" in brief["markdown"]
        assert item["source"] not in brief["text"]
        assert item["question"] in brief["text"] and item["answer"] in brief["text"]
        assert item["reminder"] and 4 <= item["pause_seconds"] <= 15
        assert f"留白 {item['pause_seconds']} 秒" in brief["markdown"]
    assert "留白" not in brief["text"] and "出处索引" not in brief["text"]
    assert not re.search(r"[$\\^_*#\[\]{}<>]", brief["text"])
    assert orbit(source="course") == brief


def test_due_brief_matches_active_queue_and_skips_unavailable_cards(
    orbit, tmp_path, learned_deck
):
    learned_deck()
    cards = orbit("flashcards")["cards"]
    ids = [item["id"] for item in orbit("review_queue")["cards"]]
    assert ids
    due = orbit(source="today", timezone="UTC")
    assert [i["card_id"] for i in due["items"] if not i["repeat"]] == ids
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE srs_cards SET due_at='2099-01-01' WHERE id=?", (ids[0],))
        db.execute("INSERT INTO paper_sealed VALUES(?,0)", (2,))
        db.execute("UPDATE questions SET answer='sealed-private' WHERE page_id=2")
        db.execute("UPDATE pages SET body='sealed-private' WHERE id=2")
        sid = db.execute(
            """INSERT INTO tutor_sessions(course,concept_id,current_step,status,lesson_json)
               VALUES('Orbit',?,2,'active','{}')""",
            (cards[0]["concept_id"],),
        ).lastrowid
        db.execute(
            "UPDATE srs_cards SET session_id=?,back='held-private' WHERE id=?",
            (sid, cards[-1]["id"]),
        )
    for source in ("today", "course"):
        result = orbit(source=source)
        assert "private" not in json.dumps(result)
        assert 2 not in [i["page_id"] for i in result["items"]]
        if source == "today":
            assert result["estimated_seconds"] == 0 and not result["items"]


def test_short_lecture_only_and_dense_course(orbit, tmp_path):
    lecture = service.handle(tmp_path, "audio_brief", "Harbor")
    assert "信标" in lecture["text"] and "Anchor:" not in lecture["text"]
    mini = service.handle(tmp_path, "audio_brief", "Atlas")
    assert mini["count"] == len(mini["items"]) == 1
    assert 0 < mini["estimated_seconds"] < 180
    with closing(connect(tmp_path)) as db, db:
        db.executemany(
            """INSERT INTO questions(course,page_id,stem,answer,analysis,frequency)
               VALUES ('Orbit',1,?,?,?,10)""",
            [
                (
                    f"What is {i} plus one?",
                    str(i + 1),
                    "Start at the given value and count forward once.",
                )
                for i in range(120)
            ],
        )
    dense = orbit(lang="en")
    assert 180 <= dense["estimated_seconds"] <= 300
    assert 3 < len(dense["items"]) < 30
    assert not any(item["repeat"] for item in dense["items"])
    assert "Pause for" in dense["markdown"] and "Pause for" not in dense["text"]


def test_scope_exam_and_invalid_parameters(orbit, tmp_path):
    with pytest.raises(LookupError):
        orbit(scope_id="f" * 32)
    for options in (dict(source="all"), dict(lang="other"), dict(timezone="invalid")):
        with pytest.raises(ValueError):
            orbit(**options)
    orbit("flashcards")
    orbit("mock_create", count=3, total_points=30, mode="closed")
    with pytest.raises(sprint.ExamLocked):
        orbit()
    with pytest.raises(sprint.ExamLocked):
        service.anki_package(tmp_path, "Orbit")


@pytest.mark.parametrize("zh", [True, False])
def test_spoken_math_preserves_meaning_and_omits_markup(zh):
    raw = (
        r"## **Area** $S = a \times b$  [file.pdf p.31]"
        "\n"
        r"\(\frac{\sqrt{x_1^2 + y_2^{3}}}{2} \leq \pi\)"
        "\n"
        r"[note](https://example.invalid) <b>75%</b> \unknown{z}"
        "\n\x60\x60\x60python\nprint('no code')\n\x60\x60\x60"
    )
    result = spoken(raw, zh)
    assert not re.search(r"[$\\^_*#\[\]{}<>%]", result)
    assert all(
        s not in result
        for s in ("https", "example", "unknown", "pdf", "no code", "python")
    )
    words = (
        ("乘以", "分之", "根号", "下标", "平方", "立方", "小于等于", "百分之")
        if zh
        else (
            "times",
            "over",
            "square root",
            "sub",
            "squared",
            "cubed",
            "at most",
            "percent",
        )
    )
    assert all(word in result for word in words)
    assert ("的和" if zh else "the sum") in spoken("P = 2(a+b)", zh)


def test_spoken_bounds_are_not_mistaken_for_exponents():
    assert "从 0 到 1 积分" in spoken(r"\int_0^1 x^2 \, dx")
    assert "从 i 等于 1 到 n 求和" in spoken(r"\sum_{i=1}^{n} a_i")
    assert "limit as x approaches 0" in spoken(r"\lim_{x\to 0} x", False)
    assert "2 分之 1" in spoken(r"\frac12")
    assert "10 次方" in spoken("x^10")
    assert "x 与 y 的差" in spoken("2(x-y)")
    assert spoken(r"[Note](https://example.invalid/path)") == "Note"


def _cards(orbit, mode="all"):
    page = orbit("page", id=1)
    params = dict(
        page_id=page["id"], page_version=page["page_version"], scope_id=page["scope_id"]
    )
    excerpt = orbit(
        "study_cards",
        **params,
        mode="excerpt",
        front="单位格怎么计算？",
        back=r"$3 \times 4=12$",
    )["card_ids"][0]
    output = BytesIO()
    Image.new("RGB", (100, 60), "#fff").save(output, format="PNG")
    ids = orbit(
        "study_cards",
        **params,
        mode=mode,
        front="这是什么量？",
        mime="image/png",
        image=b64encode(output.getvalue()).decode("ascii"),
        masks=[
            dict(x=0.1, y=0.2, w=0.3, h=0.5, label="长度"),
            dict(x=0.6, y=0.2, w=0.3, h=0.5, label=""),
        ],
    )["card_ids"]
    return excerpt, ids


def test_image_script_reads_only_labeled_target_and_checks_page_version(
    orbit, tmp_path
):
    excerpt, (labeled, unlabeled) = _cards(orbit)
    due = orbit(source="today")
    assert {i["card_id"] for i in due["items"]} == {excerpt, labeled}
    assert "长度" in due["text"] and "自评" not in due["text"]
    assert "乘以" in due["text"] and all(i["page_id"] == 1 for i in due["items"])
    assert unlabeled not in {i["card_id"] for i in due["items"]}
    with closing(connect(tmp_path)) as db, db:
        db.execute("UPDATE pages SET body='new revision' WHERE id=1")
    assert not orbit(source="today")["items"]
    with pytest.raises(LookupError, match="No cards"):
        service.anki_package(tmp_path, "Orbit")


@pytest.mark.parametrize("mode", ["all", "one"])
def test_anki_flattens_only_visible_faces_and_reuses_identity(orbit, tmp_path, mode):
    excerpt, ids = _cards(orbit, mode)
    original = None
    with closing(connect(tmp_path)) as db:
        mid = study_cards.get_anchor(db, "Orbit", ids[0])["media_id"]
        original = db.execute(
            "SELECT content FROM media WHERE id=?", (mid,)
        ).fetchone()[0]
    previous = {}
    for _ in range(2):
        with (
            ZipFile(BytesIO(service.anki_package(tmp_path, "Orbit"))) as archive,
            closing(sqlite3.connect(":memory:")) as db,
        ):
            db.deserialize(archive.read("collection.anki2"))
            assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            files = {
                name: archive.read(key)
                for key, name in json.loads(archive.read("media")).items()
            }
            assert len(files) == 4 and original not in files.values()
            notes = dict(db.execute("SELECT guid,flds FROM notes"))
            assert len(notes) == 3
            if previous:
                assert notes == previous
            previous = notes
            fields = notes[genanki.guid_for("cram-coach", "Orbit", str(excerpt))].split(
                "\x1f"
            )
            assert fields[-1] == "(questions.md p.3)" and "单位格" in fields[0]
            for index, cid in enumerate(ids):
                front, back, ref = notes[
                    genanki.guid_for("cram-coach", "Orbit", str(cid))
                ].split("\x1f")
                assert "长度" not in front and ("长度" in back) == (index == 0)
                assert ref == "(questions.md p.3)"
                for revealed, side in enumerate((front, back)):
                    (name,) = re.findall(r'<img src="(coach-[a-f0-9]+\.png)">', side)
                    with Image.open(BytesIO(files[name])) as face:
                        target = face.getpixel((15 + 50 * index, 22))
                        sibling = face.getpixel((65 - 50 * index, 22))
                    assert (target == (255, 255, 255)) == bool(revealed)
                    assert (sibling == (255, 255, 255)) == (mode == "one")


def test_anki_attachment_deduplication_and_single_course_deck(orbit, tmp_path):
    _, (first, _) = _cards(orbit)
    with closing(connect(tmp_path)) as db:
        anchor = study_cards.get_anchor(db, "Orbit", first)
        original = db.execute(
            "SELECT content FROM media WHERE id=?", (anchor["media_id"],)
        ).fetchone()[0]
        scope = study_cards.scope(db, "Orbit")
    orbit(
        "study_cards",
        scope_id=scope,
        mode="all",
        front="请说出这处标记。",
        image=b64encode(original).decode("ascii"),
        mime="image/png",
        masks=anchor["masks"],
    )
    orbit("course_rename", new_name="Orbit::Units")
    with (
        ZipFile(BytesIO(service.anki_package(tmp_path, "Orbit::Units"))) as archive,
        closing(sqlite3.connect(":memory:")) as db,
    ):
        db.deserialize(archive.read("collection.anki2"))
        assert db.execute("SELECT count(*) FROM notes").fetchone() == (5,)
        assert len(json.loads(archive.read("media"))) == 4
        decks = json.loads(db.execute("SELECT decks FROM col").fetchone()[0])
        assert "NaiWa Coach::Orbit：Units" in [deck["name"] for deck in decks.values()]


def test_cli_reads_or_saves_a_script_without_overwriting_notes(
    orbit, tmp_path, monkeypatch, capsys
):
    import sys
    from cram_coach import cli

    def run(*args, code=0):
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "cram-coach",
                "audio_brief",
                "-c",
                "Orbit",
                "--data-dir",
                str(tmp_path),
                *args,
            ],
        )
        assert cli.main() == code
        return capsys.readouterr().out

    expected = orbit()
    assert run().strip() == expected["text"].strip()
    assert run("--format", "md").strip() == expected["markdown"].strip()
    assert json.loads(run("--json")) == expected
    assert json.loads(run("--source", "today", "--json"))["items"] == []
    assert json.loads(run("--lang", "en", "--json"))["lang"] == "en"
    target = tmp_path / "audio_brief.md"
    assert json.loads(run("--json", "-o", str(target)))["file"] == target.name
    assert target.read_text("utf8") == expected["markdown"]
    assert "exists" in run("-o", str(target), "--format", "txt", code=2)
    assert target.read_text("utf8") == expected["markdown"]
    empty = tmp_path / "today.txt"
    run("--source", "today", "-o", str(empty), code=4)
    assert not empty.exists()
    orbit("mock_create", mode="closed", duration_min=60, count=1)
    run("-o", str(empty), code=2)
    assert not empty.exists()
