"""Exercise source identity, OCR privacy and glyph geometry without a model."""

from base64 import b64decode
from contextlib import closing
from functools import partial
from io import BytesIO
import os

from PIL import Image
import pytest

from cram_coach import db, providers, service, sprint
from wave3_pdf_fixture import COURSE, TITLE, seed, write_pdf


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    for key in os.environ.copy():
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("NAIWA_COACH_EMBEDDING_PROVIDER", "offline")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("model call"))


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_glyphs_follow_the_actual_bitmap_after_rotation(tmp_path, rotation):
    data, folder = tmp_path / "db", tmp_path / "slides"
    folder.mkdir()
    write_pdf(folder / TITLE, rotation=rotation)
    run = partial(service.handle, data, course=COURSE)
    run("ingest", path=folder, offline=True)
    context = run("source_context", id=2)
    assert str(folder) not in str(context)
    assert context["filename"] == TITLE and context["num"] == 2
    assert context["previous"] == {"id": 1, "num": 1}
    assert context["following"] == {"id": 3, "num": 3}
    assert context["can_edit"]
    assert context["image"]["mime"] == "image/png"
    glyphs = context["glyphs"]
    assert "Vout = Vin" in "".join(g[0] for g in glyphs)
    # Sample actual non-white pixels under the boxes, not just the range.
    ink = 0
    with Image.open(BytesIO(b64decode(context["image"]["data"]))) as image:
        assert (image.width > image.height) == (rotation in {0, 180})
        grayscale = image.convert("L")
        for _, x, y, width, height in glyphs:
            assert 0 <= x < x + width <= 1.000001
            assert 0 <= y < y + height <= 1.000001
            box = (
                round(image.width * x),
                round(image.height * y),
                round(image.width * (x + width)),
                round(image.height * (y + height)),
            )
            ink += grayscale.crop(box).getextrema()[0] < 190
    assert ink > len(glyphs) * 0.95


def test_matching_citations_are_scoped_ambiguous_and_never_resolve_paths(tmp_path):
    data = tmp_path / "db"
    run = partial(service.handle, data, course=COURSE)
    for index in range(2):
        folder = tmp_path / f"folder{index}"
        folder.mkdir()
        write_pdf(folder / TITLE, revision=f"Revision {index}")
        run("ingest", path=folder, offline=True)
    service.handle(data, "setup", "Other")
    found = run("resolve_citation", filename="Circuit Notes", num=2)["matches"]
    assert [p["id"] for p in found] == [2, 5]
    assert found == run("resolve_citation", filename=TITLE.lower(), num=2)["matches"]
    assert not run("resolve_citation", filename=TITLE, num=92)["matches"]
    assert not service.handle(data, "resolve_citation", "Other", filename=TITLE, num=2)[
        "matches"
    ]
    with pytest.raises(LookupError):
        service.handle(data, "source_context", "Other", id=2)
    for invalid in ["../lesson.pdf", "sub\\lesson.pdf", "x\0y", "", 2, [], "x" * 513]:
        with pytest.raises(ValueError):
            run("resolve_citation", filename=invalid, num=2)
    for bad in [0, True, 1.5, "1", None, 2**80]:
        with pytest.raises(ValueError):
            run("resolve_citation", filename=TITLE, num=bad)
        with pytest.raises(ValueError):
            run("source_context", id=bad)


def test_changed_or_missing_pdf_never_reuses_a_cached_raster_or_text_layer(tmp_path):
    data, folder = tmp_path / "db", tmp_path / "slides"
    pid = seed(data, folder)
    run = partial(service.handle, data, course=COURSE)
    first = run("source_context", id=pid)
    assert first["glyphs"] and first["image"]
    assert first["page_version"] == run("page", id=pid)["page_version"]
    write_pdf(folder / TITLE, revision="Unindexed replacement")
    second = run("source_context", id=pid)
    assert not second["image"] and not second["glyphs"]
    assert second["body"] == first["body"]
    assert "Unindexed" not in str(second)
    run("ingest", path=folder, offline=True)
    old = run("source_context", id=pid)
    assert not old["current"] and not old["can_edit"]
    assert not old["image"] and not old["glyphs"] and not old["following"]
    [active] = run("resolve_citation", filename=TITLE, num=2)["matches"]
    current = run("source_context", id=active["id"])
    assert current["image"] and current["page_version"] != first["page_version"]
    (folder / TITLE).unlink()
    assert not run("source_context", id=current["id"])["image"]


def test_legacy_path_survives_resolution_without_disclosing_its_directory(tmp_path):
    data = tmp_path / "db"
    pid = seed(data, tmp_path / "slides")
    run = partial(service.handle, data, course=COURSE)
    for sep in ("/", "\\"):
        legacy = "private-folder" + sep + TITLE
        with closing(db.connect(data)) as conn, conn:
            conn.execute(
                "UPDATE pages SET filename=?,title=?,anchor=? WHERE id=?",
                (legacy, legacy, legacy, pid),
            )
        [hit] = run("resolve_citation", filename=TITLE.lower(), num=2)["matches"]
        assert hit["id"] == pid
        for row in (hit, run("source_context", id=pid), run("page", id=pid)):
            assert row["filename"] == TITLE and "private-folder" not in str(row)


def test_image_only_folio_supports_local_crop_without_opt_in_ocr(tmp_path):
    from pypdf import PdfWriter

    data, folder = tmp_path / "db", tmp_path / "slides"
    folder.mkdir()
    pdf = PdfWriter()
    pdf.add_blank_page(640, 480)
    with (folder / TITLE).open("wb") as file:
        pdf.write(file)
    run = partial(service.handle, data, course=COURSE)
    run("ingest", path=folder, offline=True)
    page = run("source_context", id=1)
    assert page["can_edit"] and page["image"]["mime"] == "image/png"
    assert page["ocr"] == 1 and page["glyphs"] == []


def test_no_original_answer_in_mixed_or_hidden_page_coordinates(tmp_path):
    data, folder = tmp_path / "db", tmp_path / "slides"
    folder.mkdir()
    write_pdf(folder / TITLE, private=True)
    run = partial(service.handle, data, course=COURSE)
    loaded = run("ingest", path=folder, offline=True)
    assert loaded["questions"] == 1
    page = run("source_context", id=2)
    assert "Give reference?" in page["body"] and "PRIVATE_KEYLINE" not in str(page)
    assert not page["image"] and not page["glyphs"]
    run("paper_split", file_id=1)
    sealed = run("source_context", id=2)
    assert not sealed["can_edit"] and not sealed["image"] and not sealed["glyphs"]
    assert "PRIVATE_KEYLINE" not in str(sealed)


def test_hidden_answer_folio_has_no_citation_or_neighbor(tmp_path):
    data = tmp_path / "db"
    pid = seed(data, tmp_path / "slides")
    run = partial(service.handle, data, course=COURSE)
    before = run("source_context", id=pid)["previous"]["id"]
    with closing(db.connect(data)) as conn, conn:
        conn.execute("INSERT INTO paper_sealed VALUES(?,1)", (pid,))
        conn.execute("UPDATE pages SET title='PRIVATE_KEYLINE' WHERE id=?", (pid,))
    assert run("resolve_citation", filename=TITLE, num=2)["matches"] == []
    assert run("source_context", id=before)["following"]["num"] == 3
    assert "PRIVATE_KEYLINE" not in str(run("source_context", id=pid))


def test_links_track_renames_and_require_live_scope_and_source_version(tmp_path):
    data = tmp_path / "db"
    pid = seed(data, tmp_path / "slides")
    run = partial(service.handle, data, course=COURSE)
    page = run("source_context", id=pid)
    assert page["linked_cards"] == []
    request = dict(
        mode="excerpt",
        page_id=pid,
        page_version=page["page_version"],
        scope_id=page["scope_id"],
        region=dict(x=0.1, y=0.2, w=0.5, h=0.05),
        front="Which resistance matters?",
        back="R2",
    )
    [card_id] = run("study_cards", **request)["card_ids"]
    [card] = run("review_queue", focus_card_id=card_id)["cards"]
    assert card["anchor"]["region"] == request["region"]
    assert card["anchor"]["page_id"] == pid and card["source_ref"] == f"({TITLE} p.2)"
    run("course_rename", new_name="New")
    renamed = partial(service.handle, data, course="New")
    latest = renamed("source_context", id=pid)
    assert latest["scope_id"] == page["scope_id"]
    assert latest["linked_cards"] == [
        dict(
            card_id=card_id,
            front=request["front"],
            region=request["region"],
            mode="excerpt",
        )
    ]
    assert "back" not in latest["linked_cards"][0]
    renamed("course_status", status="archived")
    assert not renamed("source_context", id=pid)["can_edit"]
    with pytest.raises(ValueError, match="Archived"):
        renamed("study_cards", **request)
    renamed("course_status", status="active")
    with closing(db.connect(data)) as conn, conn:
        conn.execute("UPDATE pages SET body='Changed' WHERE id=?", (pid,))
    assert not renamed("source_context", id=pid)["linked_cards"]
    with pytest.raises(LookupError):
        renamed("study_cards", **request)


def test_exam_lock_covers_citation_resolution_view_and_creation(tmp_path):
    data = tmp_path / "db"
    pid = seed(data, tmp_path / "slides")
    run = partial(service.handle, data, course=COURSE)
    run("mock_create", mode="closed", count=1)
    with pytest.raises(sprint.ExamLocked):
        run("resolve_citation", filename=TITLE, num=2)
    with pytest.raises(sprint.ExamLocked):
        run("source_context", id=pid)
    with pytest.raises(sprint.ExamLocked):
        run("study_cards", mode="excerpt", page_id=pid)
