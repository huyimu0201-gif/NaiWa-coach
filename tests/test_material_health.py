"""Only synthetic handouts and injected vision replies are used in these tests."""

from contextlib import closing
import json
import os
from threading import Event, Thread
from urllib.request import Request, urlopen

from PIL import Image
import pytest

from cram_coach import db, ingest, material_health, providers, service, sprint, web


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    for key in os.environ.copy():
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("CRAM_COACH_EMBEDDING_PROVIDER", "offline")
    monkeypatch.setenv("CRAM_COACH_VISION", "true")
    monkeypatch.setenv("CRAM_COACH_VISION_PROVIDER", "local")
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: pytest.fail("Unexpected model call")
    )


def test_import_reports_versions_conflicts_and_scoped_evidence(tmp_path):
    folder, data = tmp_path / "teacher", tmp_path / "data"
    folder.mkdir()
    for n, page in enumerate([4, 12], 1):
        body = (
            f"## Page {page}\n# 临界速度\n必考\n临界速度 = {30 + n}\n"
            f"Q: UnseenItem\nA. Left\nB. Right\nAnswer: PRIVATE{n}\n"
        )
        (folder / f"期末讲义_v{n}.md").write_text(body, encoding="utf-8")
    (folder / "重发.md").write_text(body, encoding="utf-8")
    loaded = service.handle(data, "ingest", "A", path=folder)
    counts = loaded["material_health"]
    assert counts["version_files"] == counts["conflicts"] == 2
    assert counts["duplicate_copies"] == 1
    cid = service.handle(data, "outline", "A")["concepts"][0]["id"]
    proof = service.handle(data, "material_health", "A", concept_id=cid)
    assert proof["summary"] == counts
    assert proof["concept"]["questions"] == 1
    assert any("T0" in r for r in proof["concept"]["reasons"])
    assert any("重点" in r and "2 页" in r for r in proof["concept"]["reasons"])
    assert set(proof["concept"]["warnings"]) == {"duplicate", "conflict", "version"}
    assert {p["num"] for p in proof["pages"]} == {4, 12}
    first, second = proof["pages"]
    assert first["conflicts"] == {
        "answer": [second["page_id"]],
        "claim": [second["page_id"]],
    }
    assert proof["files"][0]["related_file_ids"] == [second["file_id"]]
    assert not any(s in str(proof) for s in ("PRIVATE", "UnseenItem", str(folder)))
    limited = service.handle(data, "material_health", "A", issue="version", limit=1)
    assert limited["total"] == 2 and limited["has_more"]
    assert service.handle(data, "material_health", "A", offset=1)["pages"] == [second]
    duplicate = service.handle(data, "material_health", "A", issue="duplicate")
    assert duplicate["pages"] == [second]
    service.handle(data, "setup", "B")
    with pytest.raises(LookupError):
        service.handle(data, "material_health", "B", concept_id=cid)
    assert not service.handle(data, "material_health", "B")["pages"]


def test_sync_recomputes_only_live_evidence_and_preserves_decimal_signs(tmp_path):
    folder, data = tmp_path / "teacher", tmp_path / "data"
    folder.mkdir()
    for n, value in enumerate(("1.2", "12"), 1):
        (folder / f"Lecture {n}.md").write_text(f"R = {value}\n", encoding="utf-8")
    totals = service.handle(data, "ingest", "A", path=folder)["material_health"]
    assert totals["conflicts"] == 1 and not totals["version_files"]
    (folder / "Lecture 2.md").write_text("R = 1.2\nupdated\n", encoding="utf-8")
    updated = service.handle(data, "sync", "A")["material_health"]
    assert updated["pages"] == 2 and not updated["conflicts"]
    assert not service.handle(data, "material_health", "A", issue="conflict")["pages"]


def test_content_duplicates_and_validation(tmp_path):
    folder, data = tmp_path / "teacher", tmp_path / "data"
    folder.mkdir()
    text = "Two independent editions have the same meaningful text on the page."
    for name, value in (("original.md", text), ("reprint.md", text.replace(" ", "  "))):
        (folder / name).write_text(value, encoding="utf-8")
    assert (
        service.handle(data, "ingest", "A", path=folder)["material_health"][
            "version_files"
        ]
        == 2
    )
    for invalid in (
        dict(limit=201),
        dict(limit=True),
        dict(offset=-1),
        dict(issue=[]),
        dict(concept_id=False),
    ):
        with pytest.raises(ValueError):
            service.handle(data, "material_health", "A", **invalid)
    with closing(db.connect(data)) as conn, conn:
        material_health.ensure_schema(conn)
        material_health.ensure_schema(conn)


def test_editions_keep_chapter_numbers_and_ignore_scenario_values(tmp_path):
    folder, data = tmp_path / "teacher", tmp_path / "data"
    folder.mkdir()
    for number in (1, 2):
        (folder / f"第{number}章讲义.md").write_text(
            f"Q: 例题 {number}\nX = {number}\nAnswer: {number}", encoding="utf-8"
        )
    result = service.handle(data, "ingest", "A", path=folder)["material_health"]
    assert result["version_files"] == result["conflicts"] == 0


def test_unverified_keys_and_conflicts_on_one_folio(tmp_path):
    folder, data = tmp_path / "bank", tmp_path / "data"
    folder.mkdir()
    (folder / "questions.md").write_text(
        "Q: Read the theorem\nQ: 3 × 4 = ?\nAnswer: 15\n"
        "Q: Given A\nAnswer: YES\nQ: Given A\nAnswer: NO\n",
        encoding="utf-8",
    )
    summary = service.handle(data, "ingest", "A", path=folder)["material_health"]
    assert summary["conflicts"] == 2 and summary["unverified_pages"] == 1
    page = service.handle(data, "material_health", "A", issue="unverified")["pages"][0]
    assert "conflict" in page["flags"] and not page["can_transcribe"]
    assert "YES" not in str(page) and "Given" not in str(page)


@pytest.fixture
def scan(tmp_path):
    folder, data = tmp_path / "scans", tmp_path / "data"
    folder.mkdir()
    Image.new("RGB", (128, 96), "navy").save(folder / "讲义.pdf")
    report = service.handle(data, "ingest", "A", path=folder)
    assert report["material_health"]["low_text_pdfs"] == 1
    return data


def test_scan_is_explicit_redacted_and_quarantined_even_after_reindex(
    scan, monkeypatch
):
    result = service.handle(scan, "material_health", "A", issue="scan")
    assert result["files"][0]["text_page_ratio"] == 0
    page = result["pages"][0]
    assert page["can_transcribe"] and page["num"] == 1
    pid = page["page_id"]
    cid = service.handle(scan, "outline", "A")["concepts"][0]["id"]
    proof = service.handle(scan, "material_health", "A", concept_id=cid)
    assert "unverified" in proof["concept"]["warnings"]
    assert (
        service.model(scan, "scan_transcribe", "A", id=pid, offline=True)["code"]
        == "vision_unavailable"
    )
    calls = []

    def read(data, task, material, event, *, image, **options):
        assert task == "page_recognize" and material == {} and image[0] == "image/png"
        with closing(db.connect(data)) as writer:
            writer.execute("BEGIN IMMEDIATE")
        calls.append(task)
        return dict(
            provider="local",
            text=json.dumps(dict(text="DRAFTONLY\nQ: Theory?\nAnswer: SECRET")),
        )

    monkeypatch.setattr(providers, "run", read)
    draft = service.model(scan, "scan_transcribe", "A", id=pid)
    assert draft["status"] == "pending_review" and draft["verified"] is False
    assert draft["label"] == ingest.OCR_LABEL and draft["warning"]
    assert "DRAFTONLY" in draft["text"] and "SECRET" not in str(draft)
    assert (
        service.model(scan, "scan_transcribe", "A", id=pid, offline=True)["text"]
        == draft["text"]
    )
    assert (
        service.model(scan, "page_recognize", "A", id=pid)["status"] == "pending_review"
    )
    assert "scan_recognition" not in service.handle(
        scan, "index", "A", recognize_scans=True
    )
    assert calls == ["page_recognize"]
    pending = service.handle(scan, "material_health", "A", issue="pending_review")
    assert pending["summary"]["pending_review"] == 1 and "DRAFTONLY" not in str(pending)
    page = service.handle(scan, "page", "A", id=pid)
    assert page["ocr"] and not page["body"]
    with pytest.raises(LookupError):
        service.handle(scan, "search", "A", query="DRAFTONLY")
    with closing(db.connect(scan)) as conn:
        for table in ("transcriptions", "questions", "srs_cards", "concept_notes"):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone()
        assert conn.execute("SELECT count(*) FROM scan_drafts").fetchone()[0] == 1


def test_scan_rejects_disabled_invalid_cancelled_or_changed_source(scan, monkeypatch):
    monkeypatch.setenv("CRAM_COACH_VISION", "false")
    assert (
        service.model(scan, "scan_transcribe", "A", id=1)["code"]
        == "vision_unavailable"
    )
    monkeypatch.setenv("CRAM_COACH_VISION", "true")
    monkeypatch.setattr(
        providers, "run", lambda *a, **kw: dict(provider="local", text="{}")
    )
    assert (
        service.model(scan, "scan_transcribe", "A", id=1)["code"]
        == "invalid_vision_result"
    )
    cancel = Event()

    def cancelled(*a, **kw):
        cancel.set()
        return dict(provider="local", text='{"text":"stale"}')

    monkeypatch.setattr(providers, "run", cancelled)
    assert (
        service.model(scan, "scan_transcribe", "A", id=1, cancel=cancel)["error"]
        == "Cancelled"
    )

    def changed(*a, **kw):
        with closing(db.connect(scan)) as conn, conn:
            conn.execute("UPDATE pages SET body='newer content' WHERE id=1")
        return dict(provider="local", text='{"text":"stale"}')

    monkeypatch.setattr(providers, "run", changed)
    with pytest.raises(ValueError, match="Page changed"):
        service.model(scan, "scan_transcribe", "A", id=1)
    with closing(db.connect(scan)) as conn:
        assert not conn.execute("SELECT 1 FROM scan_drafts").fetchone()


def test_legacy_ocr_is_searchable_but_cannot_name_a_lesson_or_seed_a_card(
    scan, monkeypatch
):
    monkeypatch.setattr(
        providers,
        "run",
        lambda *a, **kw: dict(provider="local", text='{"text":"# DRAFTONLY = 100"}'),
    )
    result = service.model(scan, "page_recognize", "A", id=1)
    assert result["status"] == "pending_review" and not result["verified"]
    assert result["label"] == ingest.OCR_LABEL and result["warning"]
    service.handle(scan, "index", "A")
    assert service.handle(scan, "search", "A", query="DRAFTONLY")["results"]
    with closing(db.connect(scan)) as conn:
        summary = conn.execute(
            "SELECT summary FROM page_maps WHERE page_id=1"
        ).fetchone()[0]
        assert "DRAFTONLY" not in summary
    assert "DRAFTONLY" not in str(service.handle(scan, "flashcards", "A"))


def test_scan_denies_cross_course_sealed_and_exam_locked_reads(scan, monkeypatch):
    service.handle(scan, "setup", "B")
    with pytest.raises(LookupError):
        service.model(scan, "scan_transcribe", "B", id=1)
    with pytest.raises(ValueError):
        service.model(scan, "scan_transcribe", "A", id=True)
    with closing(db.connect(scan)) as conn, conn:
        conn.execute("INSERT INTO paper_sealed VALUES(1,1)")
    assert not service.handle(scan, "material_health", "A")["pages"]
    with pytest.raises(LookupError):
        service.model(scan, "scan_transcribe", "A", id=1)
    with closing(db.connect(scan)) as conn, conn:
        conn.execute("DELETE FROM paper_sealed WHERE page_id=1")

    def lock(*args, **kwargs):
        with closing(db.connect(scan)) as conn, conn:
            conn.execute("""INSERT INTO mock_exams(course,title,duration_min,total_points,started_at,mode)
                VALUES('A','mock',60,100,'2026-01-01T00:00:00+00:00','closed')""")
        return dict(provider="local", text='{"text":"stale"}')

    monkeypatch.setattr(providers, "run", lock)
    with pytest.raises(sprint.ExamLocked):
        service.model(scan, "scan_transcribe", "A", id=1)
    with pytest.raises(sprint.ExamLocked):
        service.handle(scan, "material_health", "A")
    with closing(db.connect(scan)) as conn:
        assert not conn.execute("SELECT 1 FROM scan_drafts").fetchone()


def test_draft_is_remapped_on_undo_and_never_visible_to_reused_id(scan, monkeypatch):
    monkeypatch.setattr(
        providers,
        "run",
        lambda *a, **kw: dict(provider="local", text='{"text":"DRAFTONLY"}'),
    )
    service.model(scan, "scan_transcribe", "A", id=1)
    removed = service.handle(scan, "course_delete", "A", confirm="A")
    with closing(db.connect(scan)) as conn:
        assert not conn.execute("SELECT 1 FROM scan_drafts").fetchone()
    service.handle(scan, "ingest", "B", path=scan.parent / "scans")
    assert not service.handle(scan, "material_health", "B", issue="pending_review")[
        "pages"
    ]
    assert (
        service.model(scan, "scan_transcribe", "B", id=1, offline=True)["code"]
        == "vision_unavailable"
    )
    assert service.handle(scan, "course_undo", "A", undo_id=removed["undo_id"])[
        "remapped"
    ]
    page = service.handle(scan, "material_health", "A", issue="pending_review")[
        "pages"
    ][0]
    assert page["page_id"] != 1
    cached = service.model(
        scan, "scan_transcribe", "A", id=page["page_id"], offline=True
    )
    assert cached["text"] == "DRAFTONLY"


def test_health_http_and_single_page_sse_return_only_public_draft(scan, monkeypatch):
    def read(*args, **kwargs):
        return dict(provider="local", text='{"text":"DraftLine\\nAnswer: SECRET"}')

    monkeypatch.setattr(providers, "run", read)
    with web.server(scan, 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}"

        def api(action, **kwargs):
            payload = json.dumps(dict(action=action, course="A", **kwargs)).encode()
            request = Request(
                url + "/api", payload, {"Content-Type": "application/json"}
            )
            with urlopen(request, timeout=5) as response:
                return json.load(response)

        try:
            page = api("material_health", issue="scan")["pages"][0]
            job = api("start", task="scan_transcribe", id=page["page_id"])["job"]
            with urlopen(f"{url}/events/{job}?format=sse", timeout=5) as response:
                events = response.read().decode()
            assert (
                "event: done" in events
                and "event: delta" not in events
                and "SECRET" not in events
            )
            final = api("poll", job=job)["result"]
            assert "DraftLine" in final["text"] and final["status"] == "pending_review"
        finally:
            server.shutdown()
            thread.join()
