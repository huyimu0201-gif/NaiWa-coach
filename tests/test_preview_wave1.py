"""Preview work may outlive the permission snapshot that scheduled it."""

from collections import OrderedDict
from contextlib import closing
from functools import partial
import os
from pathlib import Path

import pytest

from cram_coach import db, media, pdf_anchors, search, service, sprint
from wave3_pdf_fixture import COURSE, TITLE, seed


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    for key in os.environ.copy():
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("NAIWA_COACH_EMBEDDING_PROVIDER", "offline")
    monkeypatch.setattr(pdf_anchors, "_rasters", OrderedDict())


@pytest.fixture
def slides(tmp_path):
    data, folder = tmp_path / "db", tmp_path / "slides"
    pid = seed(data, folder)
    return data, folder / TITLE, pid, partial(service.handle, data, course=COURSE)


def test_cached_pdf_checks_digest_even_if_mtime_and_size_match(slides, monkeypatch):
    _, path, pid, run = slides
    render = pdf_anchors._render
    rendered = []

    def count(raw, number, glyphs):
        rendered.append(number)
        return render(raw, number, glyphs)

    monkeypatch.setattr(pdf_anchors, "_render", count)
    page = run("source_context", id=pid)
    boxes = page["glyphs"].copy()
    page["glyphs"].clear()
    repeat = run("source_context", id=pid)
    assert repeat["glyphs"] == boxes and boxes
    assert repeat["image"] == page["image"] and page["image"]
    stat = path.stat()
    path.write_bytes(b"!" + path.read_bytes()[1:])
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    changed = run("source_context", id=pid)
    assert not changed["image"] and not changed["glyphs"]
    assert rendered == [2]


def test_disk_and_reader_cache_hits_drop_full_buffers_and_honor_safe_mode(
    slides, monkeypatch
):
    data, path, pid, run = slides
    buffers = []
    original = Path.read_bytes

    def read(self):
        if self == path:
            buffers.append(self)
        return original(self)

    with closing(db.connect(data)) as conn:
        assert search.preview(conn, data, COURSE, pid)
        assert run("source_context", id=pid)["image"]
        monkeypatch.setattr(Path, "read_bytes", read)
        assert search.preview(conn, data, COURSE, pid)
        assert run("source_context", id=pid)["image"]
        assert not buffers
        with conn:
            conn.execute("UPDATE source_roots SET safe=1 WHERE course=?", (COURSE,))
        assert not search.preview(conn, data, COURSE, pid)
        blocked = run("source_context", id=pid)
        assert not blocked["image"] and not blocked["glyphs"]


def test_text_without_sidecar_never_rereads_the_file(tmp_path, monkeypatch):
    folder = tmp_path / "slides"
    folder.mkdir()
    path = folder / "notes.md"
    path.write_text("Series resistors carry the same current.", encoding="utf-8")
    run = partial(service.handle, tmp_path / "db", course=COURSE)
    run("ingest", path=folder, offline=True)
    reads = []
    original = Path.open

    def track(self, *args, **kwargs):
        if self == path:
            reads.append(self)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", track)
    page = run("source_context", id=1)
    assert "Series resistors" in page["body"] and not page["image"]
    assert not reads


def test_reveal_allows_writes_during_render_but_rejects_changed_page(
    slides, monkeypatch
):
    data, _, pid, run = slides
    preview = pdf_anchors._preview
    with closing(db.connect(data)) as other:
        other.execute("PRAGMA busy_timeout=0")

        def edit(*args):
            with other:
                other.execute("BEGIN IMMEDIATE")
                other.execute("UPDATE pages SET body='changed' WHERE id=?", (pid,))
            return preview(*args)

        monkeypatch.setattr(pdf_anchors, "_preview", edit)
        with pytest.raises(LookupError, match="Source changed"):
            run("source_context", id=pid, reveal=True)


@pytest.mark.parametrize("reveal", [False, True])
def test_exam_started_during_preview_blocks_result(slides, monkeypatch, reveal):
    _, _, pid, run = slides
    preview = pdf_anchors._preview

    def start_exam(*args):
        result = preview(*args)
        run("mock_create", mode="closed", count=1)
        return result

    monkeypatch.setattr(pdf_anchors, "_preview", start_exam)
    with pytest.raises(sprint.ExamLocked):
        run("source_context", id=pid, reveal=reveal)


def test_card_save_can_return_current_links_without_another_preview(slides):
    _, _, pid, run = slides
    page = run("source_context", id=pid)
    source = dict(
        page_id=pid, page_version=page["page_version"], scope_id=page["scope_id"]
    )
    excerpt = dict(source, mode="excerpt", front="Which resistance?", back="R2")
    legacy = run("study_cards", **excerpt)
    assert legacy.keys() == {"card_ids"}
    reply = run("study_cards", **excerpt, include_links=True)
    assert reply["card_ids"] == legacy["card_ids"]
    assert reply["linked_cards"] == run("source_context", id=pid)["linked_cards"]
    assert reply["page_version"] == page["page_version"]
    assert reply["scope_id"] == page["scope_id"]
    image = page["image"]
    reply = run(
        "study_cards",
        **source,
        mode="one",
        front="Name the component",
        mime=image["mime"],
        image=image["data"],
        include_links=True,
        masks=[dict(x=0.1, y=0.1, w=0.25, h=0.25, label="R1")],
    )
    assert reply["linked_cards"] == run("source_context", id=pid)["linked_cards"]
    assert len(reply["linked_cards"]) == 2
    assert all("back" not in card for card in reply["linked_cards"])


@pytest.mark.parametrize("change", ["page", "exam"])
def test_card_competing_write_during_decode_prevents_stale_commit(
    slides, monkeypatch, change
):
    data, _, pid, run = slides
    page = run("source_context", id=pid)
    normalize = media._normalize
    with closing(db.connect(data)) as other:
        other.execute("PRAGMA busy_timeout=0")

        def race(*args):
            with other:
                other.execute("BEGIN IMMEDIATE")
                if change == "page":
                    other.execute("UPDATE pages SET body='changed' WHERE id=?", (pid,))
            if change == "exam":
                run("mock_create", mode="closed", count=1)
            return normalize(*args)

        monkeypatch.setattr(media, "_normalize", race)
        with pytest.raises(LookupError if change == "page" else sprint.ExamLocked):
            run(
                "study_cards",
                scope_id=page["scope_id"],
                page_id=pid,
                page_version=page["page_version"],
                mode="one",
                front="Resistor",
                mime=page["image"]["mime"],
                image=page["image"]["data"],
                masks=[dict(x=0.1, y=0.1, w=0.25, h=0.25, label="R1")],
            )
        assert not other.execute("SELECT 1 FROM card_anchors").fetchone()
        assert not other.execute("SELECT 1 FROM media").fetchone()
