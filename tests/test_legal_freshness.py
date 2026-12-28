"""Registry fixtures are synthetic. These tests never need an internet connection."""

from contextlib import closing
from io import BytesIO
import json
from threading import Event
from time import monotonic
from zipfile import ZipFile

import pytest

from cram_coach import (
    learn,
    legal_freshness as law,
    legal_registry as registry,
    providers,
    service,
)
from cram_coach.db import connect


SOURCE = "private-course-sentinel\n《示例法》（2018年修订）第四十七条　旧版条件规定甲方应持原始纸本。\n私人记录不要发出"
LOOKUP = dict(consent=True, title="示例法", article="第47条")
LATEST = "第四十七条　现行的合成示例要求甲方保留电子记录。"
ROW = dict(
    title="中华人民共和国<em>示例法</em>",
    bbbs="a" * 32,
    gbrq="2023-01-01",
    sxrq="2024-01-01",
    sxx=3,
)


def test_minimal_identifiers_only():
    refs = law.extract_citations(
        "个人笔记ID 1119\n2017版《网络安全法》第二十一条、第六十六条。\n"
        "《示例条例（2002年修正）》第 一百零二 条之二。\n"
        "《管理规定》、 《测试办法》第2条(2012年修订)。GB / T 22239—2008，GB 123.4-2012。"
        "《笔记@user-secret法》《课件资料》"
    )
    assert refs == [
        dict(title="网络安全法", article="第21条", year="2017"),
        dict(title="网络安全法", article="第66条", year="2017"),
        dict(title="示例条例", article="第102条之2", year="2002"),
        dict(title="管理规定", article="", year=""),
        dict(title="测试办法", article="第2条", year="2012"),
        dict(title="GB/T 22239", article="", year="2008"),
        dict(title="GB 123.4", article="", year="2012"),
    ]


@pytest.fixture
def course(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('private-course'), ('other')")
        db.execute(
            "INSERT INTO concepts(id,course,chapter,title,stars,locked) VALUES(1,'private-course','法规','示例法',3,1)"
        )
        db.execute(
            "INSERT INTO files(id,course,path) VALUES(1,'private-course','private-path.md')"
        )
        db.execute(
            "INSERT INTO pages VALUES(1,'private-course',1,'private-path.md',1,'标题',?,0,'示例法')",
            (SOURCE,),
        )
        db.execute("INSERT INTO concept_pages VALUES(1,1,1)")
        db.execute(
            "INSERT INTO concept_notes(concept_id,note) VALUES(1,'private-note')"
        )
    return tmp_path


def test_ingest_populates_the_local_index_without_network(tmp_path, monkeypatch):
    def fail(*args):
        pytest.fail("An upload must never opt the course into verification")

    monkeypatch.setattr(registry, "verify", fail)
    data, src = tmp_path / "state", tmp_path / "lessons"
    src.mkdir()
    (src / "slides.md").write_text(
        "# 示例法\n\n## 第 1 页\n" + SOURCE + "\n## 第 2 页\n无引用的内容。",
        encoding="utf8",
    )
    service.handle(
        data, "ingest", "X", path=str(src), index_mode="directory", offline=True
    )
    with closing(connect(data)) as db:
        assert not db.execute("SELECT 1 FROM legal_pending").fetchone()
        assert tuple(
            db.execute("SELECT title,article,year FROM legal_refs").fetchone()
        ) == ("示例法", "第47条", "2018")
    status = service.handle(data, "legal_status", "X")
    assert status["total"] == 1 and status["items"][0]["status"] == "unchecked"


def _document():
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        body = "".join(
            f"<p><r><t>{text}</t></r></p>"
            for text in (
                "第一条　不要选错。",
                LATEST,
                "（一）第二个自然段。",
                "第四十八条　不属于上一条。",
            )
        )
        archive.writestr("word/document.xml", "<document>" + body + "</document>")
    return stream.getvalue()


@pytest.fixture
def registry_reads(course, monkeypatch):
    sent = []

    def read(url, deadline, payload=None):
        assert deadline > monotonic()
        sent.append((url, payload))
        # The network thread can lease a separate writer. No lock across I/O.
        with closing(connect(course)) as db:
            db.execute("PRAGMA busy_timeout=50")
            db.execute("BEGIN IMMEDIATE")
        if url.endswith("search/list"):
            rows = [
                dict(ROW, title="其他示例法", sxrq="2025-01-01"),
                dict(ROW, bbbs="b" * 32, sxrq="2999-12-31"),
                ROW,
            ]
            return json.dumps({"rows": rows}).encode()
        if "download/pc" in url:
            return json.dumps(
                {"data": {"url": f"https://{registry._DOC_HOST}/public.docx"}}
            ).encode()
        return _document()

    monkeypatch.setattr(registry, "_read", read)
    return sent


def test_no_network_before_consent_no_raw_data_and_cache_by_article(
    course, registry_reads
):
    result = service.handle(course, "legal_status", "private-course", concept_id=1)
    assert result["items"][0]["status"] == "unchecked"
    assert result["total"] == 1 and "private-" not in str(result)
    with pytest.raises(ValueError):
        service.handle(
            course, "legal_verify", "private-course", **dict(LOOKUP, consent="true")
        )
    with pytest.raises(LookupError):
        service.handle(course, "legal_verify", "other", **LOOKUP)
    with pytest.raises(LookupError):
        service.handle(
            course, "legal_verify", "private-course", **dict(LOOKUP, title="其他法")
        )
    with pytest.raises(LookupError):
        service.handle(
            course, "legal_verify", "private-course", concept_id=88, **LOOKUP
        )
    assert not registry_reads
    report = service.handle(
        course, "legal_verify", "private-course", **LOOKUP, query="ignored-private-note"
    )
    assert len(registry_reads) == 3
    assert registry_reads[0][1]["searchContent"] == "示例法"
    assert all(
        word not in str(registry_reads)
        for word in ("private-", "纸本", "个人", "私人", "2018", "第47条")
    )
    diff = report["legal_update"]
    assert diff["status"] == "updated" and diff["reason"] == "edition"
    assert "纸本" in diff["original_text"] and "私人" not in diff["original_text"]
    assert diff["latest_text"] == LATEST + "\n（一）第二个自然段。"
    assert diff["effective_date"] == "2024-01-01"
    assert diff["source_url"].endswith("id=" + "a" * 32)
    assert (
        service.handle(
            course, "legal_verify", "private-course", concept_id=1, **LOOKUP
        )["legal_update"]
        == diff
    )
    assert (
        service.handle(course, "concept", "private-course", id=1)["legal_update"]
        == diff
    )
    assert (
        service.handle(course, "concept", "private-course", id=1, metadata_only=True)[
            "legal_update"
        ]
        == diff
    )
    assert len(registry_reads) == 3
    with closing(connect(course)) as db:
        assert "纸本" not in db.execute("SELECT result FROM legal_cache").fetchone()[0]


def test_authority_in_live_teaching_and_generated_quizzes_old_syllabus_per_course(
    course, registry_reads, monkeypatch
):
    original = service.handle(course, "tutor_live", "private-course", id=1)
    assert "纸本" in str(original["live"]["sources"])
    service.handle(course, "legal_verify", "private-course", **LOOKUP)
    lesson = service.handle(course, "tutor_live", "private-course", id=1)
    assert lesson["session"]["id"] != original["session"]["id"]
    assert LATEST in lesson["live"]["sources"][0]["quote"]
    assert "纸本" not in str(lesson["live"]["sources"])
    practice = service.handle(course, "lesson_start", "private-course", id=1)
    with closing(connect(course)) as db:
        private = json.loads(
            db.execute(
                "SELECT lesson_json FROM tutor_sessions WHERE id=?",
                (practice["session"]["id"],),
            ).fetchone()[0]
        )
    assert LATEST in private["rule"] and "纸本" not in private["rule"]

    calls = []

    def bridge(data, task, material, cancel, **options):
        calls.append((task, material, options["instruction"]))
        return {"provider": "offline"}

    monkeypatch.setattr(providers, "run", bridge)
    for task in ("teach", "generate"):
        learn.request(course, "private-course", task, Event(), id=1)
        _, material, instruction = calls[-1]
        assert LATEST in material["pages"][0]["body"] and "纸本" not in str(
            material["pages"]
        )
        assert law.INSTRUCTION in instruction

    service.handle(course, "study_settings", "private-course", old_syllabus=True)
    with pytest.raises(ValueError, match="Syllabus changed"):
        service.handle(
            course, "tutor_hint", "private-course", session_id=practice["session"]["id"]
        )
    assert not service.handle(course, "study_settings", "other")["old_syllabus"]
    old = service.handle(course, "tutor_live", "private-course", id=1)
    assert "纸本" in str(old["live"]["sources"])
    assert LATEST not in old["live"]["sources"][0]["quote"]
    with closing(connect(course)) as db:
        assert not law.fingerprint(db, "private-course", 1)
        assert "纸本" in str(
            learn.prepare(db, course, "private-course", "generate", dict(id=1))["pages"]
        )
    assert service.handle(course, "legal_status", "private-course")["legal_update"]


def test_lesson_review_deck_does_not_reintroduce_superseded_text(
    course, registry_reads
):
    service.handle(course, "legal_verify", "private-course", **LOOKUP)
    lesson = service.handle(course, "tutor_live", "private-course", id=1)
    assert lesson["live"]["check"]["kind"] == "reading"
    service.handle(
        course,
        "tutor_live",
        "private-course",
        intent="understood",
        session_id=lesson["session"]["id"],
        last_turn_id=lesson["turns"][-1]["id"],
        check_id=lesson["live"]["check"]["check_id"],
    )
    with closing(connect(course)) as db:
        backs = [
            row[0]
            for row in db.execute("SELECT back FROM srs_cards WHERE concept_id=1")
        ]
        assert backs and all("纸本" not in text and LATEST in text for text in backs)


def test_vision_and_lens_use_local_law_and_current_intake(
    course, registry_reads, monkeypatch
):
    from cram_coach import media
    from cram_coach.demo_data import diagram

    name = "private-course"
    service.handle(course, "legal_verify", name, **LOOKUP)
    service.handle(
        course,
        "study_settings",
        name,
        intake=dict(remaining_hours=2, focus="检查适用范围"),
    )
    with closing(connect(course)) as db, db:
        mid = media.upload(db, name, "image/png", diagram("formula", 7))["id"]
    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    calls = []

    def answer(data, task, material, cancel, **kwargs):
        calls.append(task)
        assert material["intake"]["remaining_hours"] == 2
        assert material["intake"]["focus"] == "检查适用范围"
        assert law.INSTRUCTION in kwargs["instruction"]
        assert LATEST in json.dumps(material, ensure_ascii=False) and "纸本" not in str(
            material
        )
        fields = (
            dict(question="示例法", diagnosis="请检查适用范围。")
            if task == "vision_solve"
            else dict(sections=["逐条判断适用条件。"])
        )
        return dict(provider="local", text=json.dumps(dict(fields, page_ids=[1])))

    monkeypatch.setattr(providers, "run", answer)
    result = service.model(
        course, "lens_run", name, lens_id="first_principles", concept_id=1
    )
    assert result["sources"][0]["legal_update"] and "官方文本" in result["warning"]
    result = service.model(
        course, "vision_solve", name, media_id=mid, concept_id=1, diagnose=True
    )
    assert result["solution_id"] and "官方文本" in result["warning"]
    assert calls == ["lens_run", "vision_solve"]
    assert len(registry_reads) == 3


def test_refresh_failure_preserves_result_page_edits_retire_old_refs(
    course, registry_reads, monkeypatch
):
    prior = service.handle(course, "legal_verify", "private-course", **LOOKUP)
    monkeypatch.setattr(registry, "verify", lambda *_: None)
    retry = service.handle(
        course, "legal_verify", "private-course", refresh=True, **LOOKUP
    )
    assert retry["unavailable"] and retry["legal_update"] == prior["legal_update"]
    with closing(connect(course)) as db, db:
        db.execute("UPDATE pages SET body='《新法》第11条' WHERE id=1")
    updated = service.handle(course, "legal_status", "private-course")
    assert updated["items"][0]["title"] == "新法" and updated["legal_update"] is None
    with closing(connect(course)) as db, db:
        db.execute("INSERT INTO retired_files VALUES(1)")
    assert service.handle(course, "legal_status", "private-course")["total"] == 0


def test_citation_in_slide_heading_can_supply_missing_text_without_claiming_amendment(
    course, registry_reads
):
    with closing(connect(course)) as db, db:
        db.execute(
            "UPDATE pages SET title='《示例法（2023 年修订版）》', body='第四十七条' WHERE id=1"
        )
    status = service.handle(course, "legal_status", "private-course")
    assert status["items"][0]["article"] == "第47条"
    assert status["items"][0]["year"] == "2023"
    done = service.handle(course, "legal_verify", "private-course", **LOOKUP)
    assert done["items"][0]["status"] == "current"
    assert done["legal_update"] is None
    with closing(connect(course)) as db:
        pages = [dict(page_id=1, quote="第四十七条", cite="(lecture p.1)")]
        teaching = law.teaching_sources(db, "private-course", 1, pages)
        assert LATEST in teaching[0]["quote"] and pages[0]["quote"] == "第四十七条"


def test_yearless_wording_difference_is_a_warning_and_survives_rename(
    course, registry_reads
):
    with closing(connect(course)) as db, db:
        db.execute("UPDATE pages SET body=replace(body,'（2018年修订）','') WHERE id=1")
    report = service.handle(course, "legal_verify", "private-course", **LOOKUP)
    assert report["legal_update"]["reason"] == "wording"
    service.handle(course, "course_rename", "private-course", new_name="renamed")
    with closing(connect(course)) as db:
        assert law.legal_update(db, "renamed", 1)["reason"] == "wording"
        assert not db.execute(
            "SELECT 1 FROM legal_cache WHERE course='private-course'"
        ).fetchone()


def test_no_made_up_text_for_repeal_or_untrusted_download(course, monkeypatch):
    def fake(url, deadline, params=None):
        if "search/list" in url:
            return json.dumps({"rows": [ROW]}).encode()
        assert "download/pc" in url
        return b'{"data":{"url":"https://example.invalid/fake.docx"}}'

    monkeypatch.setattr(registry, "_read", fake)
    assert not registry.verify("示例法", "第47条")["latest_text"]
    monkeypatch.setattr(
        registry, "_read", lambda *_: json.dumps({"rows": [dict(ROW, sxx=1)]}).encode()
    )
    result = service.handle(course, "legal_verify", "private-course", **LOOKUP)
    assert result["legal_update"]["status"] == "repealed"
    assert not result["legal_update"]["latest_text"]
    with closing(connect(course)) as db:
        with pytest.raises(LookupError):
            learn.prepare(db, course, "private-course", "generate", dict(id=1))


def test_standard_status_is_version_only(monkeypatch):
    def search(url, deadline):
        assert url.startswith(registry.SAMR) and url.endswith("p.p2=22239")
        cells = [
            "1",
            "GB/T 22239-2019",
            "",
            "",
            "合成示例",
            "推标",
            "现行",
            "2019-05-10",
            "2019-12-01",
            "showInfo('" + "A" * 32 + "')",
        ]
        return ("<tr>" + "".join(f"<td>{c}</td>" for c in cells) + "</tr>").encode()

    monkeypatch.setattr(registry, "_read", search)
    result = registry.verify("GB/T 22239")
    assert result["status"] == "current" and not result["latest_text"]
    assert result["source_url"].startswith(registry.SAMR + "/newGbInfo?")


def test_verifier_rejects_arbitrary_targets_and_bounds_wait(monkeypatch):
    with pytest.raises(ValueError):
        registry._read("http://127.0.0.1/private", monotonic() + 1)
    with pytest.raises(ValueError):
        registry.verify("https://example.invalid")
    gate = Event()
    monkeypatch.setattr(registry, "_TIMEOUT", 0.05)
    monkeypatch.setattr(registry, "_read", lambda *_: gate.wait(2))
    start = monotonic()
    try:
        assert registry.verify("测试条例") is None
        assert monotonic() - start < 1
    finally:
        gate.set()
