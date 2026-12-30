"""Exercise both desktop upload paths against an existing course, without a model."""

from contextlib import closing
from time import monotonic, sleep

import pytest
from test_desktop_intake import desktop

from cram_coach import db, indexing, ingest, material_health, providers, service


def _wait(post, job):
    deadline = monotonic() + 10
    while monotonic() < deadline:
        state = post("poll", job=job)
        if state["state"] == "done":
            assert "error" not in state["result"], state
            return state["result"]
        sleep(0.02)
    pytest.fail("Upload did not complete")


@pytest.mark.parametrize("background", [False, True])
def test_desktop_append_only_indexes_new_upload(tmp_path, monkeypatch, background):
    data, folder = tmp_path / "library", tmp_path / "original"
    folder.mkdir()
    (folder / "old.md").write_text("Anchor: Velocity\nOld velocity lesson.", encoding="utf8")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setenv("NAIWA_COACH_EMBEDDING_PROVIDER", "offline")
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    service.handle(data, "ingest", "Physics", path=folder, index_mode="directory")
    with closing(db.connect(data)) as conn, conn:
        cid, = conn.execute("SELECT id FROM concepts").fetchone()
        conn.execute("INSERT INTO concept_notes(concept_id,note) VALUES(?, 'Keep')", (cid,))
        conn.execute("UPDATE concepts SET mastery=2 WHERE id=?", (cid,))
        before = tuple(conn.execute("SELECT * FROM concepts WHERE id=?", (cid,)).fetchone())

    decoded, mapped, sent, audits = [], [], [], []
    decode, map_page, summary = ingest.decode, indexing.map_page, material_health.summary

    def record_decode(blob, *args, **kwargs):
        decoded.append(blob)
        return decode(blob, *args, **kwargs)

    def record_map(row, *args, **kwargs):
        mapped.append(row["filename"])
        return map_page(row, *args, **kwargs)

    def record_audit(conn, name):
        audits.append(name)
        return summary(conn, name)

    def reject_model(*args, **kwargs):
        sent.append(args[1])
        raise AssertionError("Upload must not invoke a model")

    monkeypatch.setattr(ingest, "decode", record_decode)
    monkeypatch.setattr(indexing, "map_page", record_map)
    monkeypatch.setattr(material_health, "summary", record_audit)
    monkeypatch.setattr(providers, "run", reject_model)
    content = b"Anchor: Pressure\nBarometer measures atmospheric pressure."
    with desktop(data) as post:
        path = post(upload={"name": "extra.md"}, body=content)["path"]
        if background:
            # A stale client may send its previously selected AI setting. The
            # background continuation still must not bypass index_preview.
            job = post("ingest", course="Physics", path=path, index_mode="ai")
        else:
            job = post("start", task="ingest", course="Physics", path=path)
        result = _wait(post, job["job"])
        assert not sent
        assert result["index"]["mode"] == "auto"
        assert result["index"]["pages"] == 1
        assert decoded == [content] and mapped == ["extra.md"]
        hit, = post("search", course="Physics", query="Barometer")["results"]
        assert "Barometer" in post("page", course="Physics", id=hit["id"])["body"]
        copy = post(upload={"name": "copy.md"}, body=content)["path"]
        repeated = post("start", task="ingest", course="Physics", path=copy)
        duplicate = _wait(post, repeated["job"])
        assert duplicate["duplicates"] == 1 and duplicate["index"]["pages"] == 0
    assert not audits and not sent
    assert decoded == [content] and mapped == ["extra.md"]
    with closing(db.connect(data)) as conn:
        assert tuple(conn.execute("SELECT * FROM concepts WHERE id=?", (cid,)).fetchone()) == before
        assert conn.execute("SELECT note FROM concept_notes WHERE concept_id=?", (cid,)).fetchone()[0] == "Keep"


def test_explicit_local_incremental_keeps_directory_and_skips_old_pages(tmp_path, monkeypatch):
    data, folder = tmp_path / "library", tmp_path / "original"
    folder.mkdir()
    (folder / "old.md").write_text(
        "\n".join(f"## Page {n}\nAnchor: Momentum {n}\nA sample." for n in range(1, 131)),
        encoding="utf8",
    )
    service.handle(data, "ingest", "Physics", path=folder, index_mode="directory")
    before = service.handle(data, "tree", "Physics")
    result = service.handle(data, "index", "Physics", index_mode="auto", force_recompute=False)
    assert result["index"]["pages"] == 0
    assert service.handle(data, "tree", "Physics") == before
    (folder / "new.md").write_text("Anchor: Pressure\nP = F / A", encoding="utf8")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("Sync invoked AI"))
    result = service.handle(data, "sync", "Physics", index_mode="ai")
    assert result["unchanged"] == 1
    assert result["index"]["pages"] == result["files"] == 1


def test_new_uploads_accumulate_until_explicit_ai_organization(tmp_path, monkeypatch):
    data = tmp_path / "library"
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("Unexpected AI call"))

    def source(name, topic):
        folder = tmp_path / name
        folder.mkdir()
        (folder / "lesson.md").write_text(f"Anchor: {topic}\nA lesson on {topic}.", "utf8")
        return folder

    def run(action, **kwargs):
        return service.handle(data, action, "Physics", **kwargs)

    initial = [source("part1", "Velocity"), source("part2", "Gravity")]
    assert run("ingest", paths=initial)["files"] == 2
    assert run("sync")["unchanged"] == 2
    assert run("ingest", path=source("duplicate", "Velocity"))["duplicates"] == 1
    assert run("index_preview")["scope"] == "full"
    additions = [source("part3", "Pressure"), source("part4", "Voltage")]
    assert run("ingest", paths=additions)["index"]["pages"] == 2
    assert run("ingest", path=source("part5", "Resistance"))["index"]["pages"] == 1
    assert run("sync")["index"]["pages"] == 0
    preview = run("index_preview")
    assert preview["scope"] == "incremental"
    assert preview["file_count"] == preview["page_count"] == 3
    assert run("index_preview", force_recompute=True)["page_count"] == 5
