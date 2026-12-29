"""Synthetic source fidelity and OCR review regressions, with no external calls."""

from contextlib import closing
import json
from xml.etree.ElementTree import fromstring

from PIL import Image
import pytest

from cram_coach import content_hygiene, db, engine, exam_plan, omml, providers, service


@pytest.mark.parametrize("text", (
    "a < b > c", "a<b>c", "2**3", "id=42", "café", "ẋ = 0.00000000000000000012",
    "SELECT id, page_id FROM t WHERE id=42 AND page_id=1", "5 mW ≠ 5 MW",
    "F=m×a", "1.234567890123456789e-5", "12345678901234567890",
    "~~~py\nif a < b > c:\n    print('<b>2**3</b> &amp;')\n~~~",
    "SELECT '<div>id=42</div>' AS value FROM x WHERE page_id=42",
    "f(x) = 1 &notinExample",
))
def test_numeric_and_code_literals_survive_cleaning(text):
    assert content_hygiene.clean(text) == text


def test_html_and_office_equations_keep_scripts_and_distinct_accents():
    assert content_hygiene.clean("E=mc<sup>2</sup>") == "E=mc^{2}"
    assert content_hygiene.clean("x<sub>n+1</sub>") == "x_{n+1}"
    assert content_hygiene.clean("a&lt;b&gt;c") == "a<b>c"
    assert content_hygiene.key("m²") != content_hygiene.key("m2")
    assert content_hygiene.key("mW") != content_hygiene.key("MW")

    def render(mark):
        return omml.math(fromstring(
            f'<oMath><acc><accPr><chr val="{mark}"/></accPr>'
            '<e><r><t>x</t></r></e></acc></oMath>'
        ))

    assert render("\u20db") == r"$\dddot{x}$"
    assert render("\u20dc") == r"$\ddddot{x}$"
    assert "U+20E0" in render("\u20e0") and r"\hat" not in render("\u20e0")
    literal = omml.math(fromstring("<oMath><r><t>x^2</t></r></oMath>"))
    assert r"\textasciicircum" in literal and r"\hat" not in literal


def test_eight_distinct_questions_with_common_option_and_surrounding_text(tmp_path):
    folder, data = tmp_path / "bank", tmp_path / "library"
    folder.mkdir()
    common = "A. 每道题都有一行完全相同的长选项" * 12
    stems = [f"2**3 + {n} = ?" for n in range(8)]
    text = "课前定理：a < b > c\n## 第 2 页\n" + "".join(
        f"Q: {stem}\n{common}\nB. 其他\n答案：B\n解析：PRIVATE\n" for stem in stems
    ) + "## 第三章\nE=mc^2\n0.000000000000000001 kg\n"
    (folder / "questions.md").write_text(text, encoding="utf-8")
    result = service.handle(data, "ingest", "A", path=folder, offline=True)
    assert result["pages"] == 2 and result["questions"] == 8
    with closing(db.connect(data)) as conn:
        assert not conn.execute("SELECT 1 FROM issues WHERE reason='repeated_layer'").fetchone()
        assert [r[0] for r in conn.execute("SELECT stem FROM questions ORDER BY id")] == stems
        assert all(
            "E=mc" not in r[0] and r[1] == "B"
            for r in conn.execute("SELECT analysis,answer FROM questions")
        )
        first, second = conn.execute("SELECT body FROM pages ORDER BY num")
        assert "课前定理：a < b > c" in first[0]
        assert "PRIVATE" not in second[0] and "E=mc^2" in second[0]
        assert "0.000000000000000001 kg" in second[0]


def test_table_power_operator_not_markdown(tmp_path):
    folder, data = tmp_path / "bank", tmp_path / "library"
    folder.mkdir()
    (folder / "questions.md").write_text(
        "|题干|A|B|答案|\n|---|---|---|---|\n|2**3|8|2**2|**A**|\n"
        "# 下一章\nid=42", encoding="utf-8"
    )
    service.handle(data, "ingest", "A", path=folder, offline=True)
    with closing(db.connect(data)) as conn:
        assert tuple(conn.execute("SELECT stem,options,answer FROM questions").fetchone()) == (
            "2**3", "A. 8\nB. 2**2", "A"
        )
        assert "id=42" in conn.execute("SELECT body FROM pages").fetchone()[0]


def test_cheatsheet_reopens_versioned_source_and_excludes_ocr_text(tmp_path):
    from cram_coach import source_refs

    folder, data = tmp_path / "notes", tmp_path / "library"
    folder.mkdir()
    (folder / "lecture.md").write_text(
        "## Page 1\nR=0.1234567890123456789\n## Page 2\nP=5 mW", encoding="utf-8"
    )
    service.handle(data, "ingest", "A", path=folder, offline=True)
    with closing(db.connect(data)) as conn, conn:
        conn.execute("UPDATE pages SET ocr=1,anchor='P=5 mW' WHERE num=2")
    sheet = service.handle(data, "cheatsheet", "A", mode="closed", format="md")
    [formula] = sheet["formulas"]
    assert "P=5 mW" not in sheet["content"]
    assert formula["formula"] == "R=0.1234567890123456789"
    with closing(db.connect(data)) as conn:
        assert source_refs.resolve(conn, "A", formula["source"])["quote"] == formula["formula"]


def test_empty_scan_and_low_density_zero_question_course(tmp_path):
    folder, data = tmp_path / "notes", tmp_path / "library"
    folder.mkdir()
    (folder / "lecture.md").write_text(
        "## Page 1\n\n## Page 2\n本页无可提取文字\n## Page 3\nF=m×a", encoding="utf-8"
    )
    Image.new("RGB", (64, 48), "navy").save(folder / "scan.png")
    loaded = service.handle(data, "ingest", "A", path=folder, offline=True)
    assert loaded["ocr"] == 1 and loaded["questions"] == 0
    summary = loaded["material_health"]
    assert summary["empty_pages"] == 2 and summary["scan_pages"] == 1
    assert summary["readable_pages"] == summary["low_density_pages"] == 1
    for page in service.handle(data, "material_health", "A")["pages"]:
        source = service.handle(data, "source_context", "A", id=page["page_id"])
        assert bool(source["body"]) == (page["page_state"] == "low_density")
        with pytest.raises(ValueError):
            service.handle(
                data, "study_cards", "A", mode="excerpt", front="Page?",
                back="本页无可提取文字", scope_id=source["scope_id"],
                page_version=source["page_version"], page_id=page["page_id"],
            )
    with closing(db.connect(data)) as conn:
        assert not conn.execute("SELECT 1 FROM srs_cards").fetchone()


def test_ocr_front_matter_never_marks_a_printed_answer_as_verified(tmp_path):
    folder, data = tmp_path / "bank", tmp_path / "library"
    folder.mkdir()
    (folder / "questions.md").write_text(
        "---\nocr: true\n---\nQ: A printed question?\n答案：未核对的参考值",
        encoding="utf-8",
    )
    service.handle(data, "ingest", "A", path=folder, offline=True)
    with closing(db.connect(data)) as conn:
        assert tuple(conn.execute("SELECT answer,label FROM questions").fetchone()) == (
            "未核对的参考值", content_hygiene.OCR_LABEL
        )
    with pytest.raises(LookupError):
        service.handle(data, "mock_create", "A", count=1, mode="closed")


def test_scan_draft_requires_current_source_and_explicit_review(tmp_path, monkeypatch):
    folder, data = tmp_path / "notes", tmp_path / "library"
    folder.mkdir()
    Image.new("RGB", (64, 48), "navy").save(folder / "page.png")
    service.handle(data, "ingest", "A", path=folder, offline=True)
    monkeypatch.setenv("CRAM_COACH_VISION", "true")
    monkeypatch.setenv("CRAM_COACH_VISION_PROVIDER", "local")
    replies = iter(("Old", "Retry", "Fresh", "Latest"))
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: dict(
            provider="local", text=json.dumps({"text": next(replies) + "\n答案：SECRET"})
        )
    )

    def scan(**kwargs):
        return service.model(data, "scan_transcribe", "A", id=1, **kwargs)

    old = scan()
    assert "SECRET" not in str(old) and not old["verified"]
    retry = scan(review="retry")
    with pytest.raises(ValueError, match="changed"):
        scan(review="confirm", draft_revision=old["draft_revision"], offline=True)
    assert scan(review="reject", draft_revision=retry["draft_revision"], offline=True)[
        "status"
    ] == "rejected"
    fresh = scan()
    with closing(db.connect(data)) as conn, conn:
        conn.execute("UPDATE scan_drafts SET digest='stale' WHERE page_id=1")
    summary = service.handle(data, "material_health", "A")["summary"]
    assert summary["pending_review"] == 0 and summary["stale_drafts"] == 1
    assert "Fresh" not in str(scan(offline=True))
    with pytest.raises(ValueError, match="changed"):
        scan(review="confirm", draft_revision=fresh["draft_revision"])
    latest = scan()
    assert "Latest" in latest["text"] and "SECRET" not in str(latest)
    result = scan(
        review="confirm", draft_revision=latest["draft_revision"],
        text="CheckedSource = 12.04\n答案：SECRET", offline=True,
    )
    assert result["verified"] and result["status"] == "confirmed"
    source = service.handle(data, "page", "A", id=1)
    assert "CheckedSource = 12.04" in source["body"] and "SECRET" not in str(source)
    assert service.handle(data, "search", "A", query="CheckedSource")["results"]
    with closing(db.connect(data)) as conn:
        assert not conn.execute("SELECT 1 FROM scan_drafts").fetchone()
        assert not conn.execute("SELECT 1 FROM questions").fetchone()


def test_explicit_retry_bypasses_both_ocr_draft_and_provider_cache(tmp_path, monkeypatch):
    folder, data = tmp_path / "notes", tmp_path / "library"
    folder.mkdir()
    Image.new("RGB", (64, 48), "teal").save(folder / "page.png")
    service.handle(data, "ingest", "A", path=folder, offline=True)
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    monkeypatch.setenv("NAIWA_COACH_VISION_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_CACHE_ENABLED", "1")
    calls = []

    def complete(*args):
        calls.append(1)
        return json.dumps(dict(text=f"Version {len(calls)}"))

    monkeypatch.setattr(providers, "_complete", complete)
    first = service.model(data, "scan_transcribe", "A", id=1)
    assert first["text"] == "Version 1"
    assert service.model(data, "scan_transcribe", "A", id=1)["text"] == "Version 1"
    assert service.model(data, "scan_transcribe", "A", id=1, review="retry")["text"] == "Version 2"
    assert len(calls) == 2


@pytest.mark.parametrize("seed", ["practice", "mock"])
def test_unreviewed_or_empty_material_cannot_become_an_answer(tmp_path, seed):
    now = "2030-01-01T00:00:00+00:00"
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO courses(name) VALUES('A')")
        conn.execute("INSERT INTO concepts(id,course,chapter,title) VALUES(1,'A','Intro','T')")
        for n, (text, ocr) in enumerate([
            ("", 0), ("本页无可提取文字", 0), ("<div>原页无可提取文字</div>", 0),
            ("未校验内容 = ?\n" + content_hygiene.OCR_LABEL + "\nOld = 24", 0),
            ("PageScan = 10", 1),
        ], 1):
            conn.execute(
                """INSERT INTO pages(id,course,num,title,body,ocr,anchor,filename)
                   VALUES(?,'A',?,'T',?,?,'Unchecked','file.md')""", (n, n, text, ocr)
            )
            conn.execute("INSERT INTO concept_pages VALUES(1,?,?)", (n, n))
        assert not list(exam_plan._pages(conn, "A", now))

        def run():
            if seed == "practice":
                engine.seed(conn, "A", False)
            else:
                exam_plan.seed(conn, "A", now, 2, False)

        run()
        assert not conn.execute("SELECT 1 FROM questions").fetchone()
        conn.execute("UPDATE pages SET body='E=mc²' WHERE id=1")
        run()
        assert [r[0] for r in conn.execute("SELECT answer FROM questions")] == ["E=mc²"]
