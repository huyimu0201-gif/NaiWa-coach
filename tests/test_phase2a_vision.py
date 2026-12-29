"""Vision provenance applies to both page snippets and independent formula anchors."""

from contextlib import closing
import json

import pytest

from cram_coach import db, embeddings, ingest, media, providers, service, source_refs, verification
from cram_coach.demo_data import diagram


@pytest.fixture
def screenshot(tmp_path, monkeypatch):
    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    monkeypatch.setattr(embeddings, "_route", lambda *_: pytest.fail("unexpected embedding request"))
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO courses(name) VALUES('Lab')")
        conn.execute("INSERT INTO files(id,course,path) VALUES(1,'Lab','lecture.md')")
        conn.execute("INSERT INTO concepts(id,course,title,chapter) VALUES(1,'Lab','Torque','Lab')")
        for pid in range(1, 9):
            anchor = "Torque = r × F" if pid == 1 else f"Torque = PRIVATE{pid}"
            text = "Torque depends on the lever arm." if pid == 1 else f"Torque PRIVATE{pid}"
            if pid == 4:
                text += "\n" + ingest.OCR_LABEL + "\nPENDING"
            conn.execute(
                "INSERT INTO pages VALUES(?,'Lab',1,'lecture.md',?,'Notes',?,?,?)",
                (pid, pid, text, pid == 3, anchor),
            )
            conn.execute("INSERT INTO concept_pages VALUES(1,?,?)", (pid, pid))
        conn.executemany("INSERT INTO paper_sealed VALUES(?,?)", [(2, 0), (5, 1)])
        conn.execute("INSERT INTO scan_drafts VALUES(6,'version','local','draft')")
        conn.executemany(
            "INSERT INTO questions(course,page_id,concept_id,stem,answer) VALUES('Lab',?,1,?,?)",
            [(7, "Incomplete...", "Unknown"), (8, "2 × 4", "8"), (8, "71 × 3", "213")],
        )
        pool = verification.Pool(conn, "Lab")
        assert pool.pages == {8} and pool.invalid_pages == {7}
        mid = media.upload(conn, "Lab", "image/png", diagram("formula", 7))["id"]
    return dict(media_id=mid, question="Torque", diagnose=True, concept_id=1)


def reply(pid=1):
    return dict(provider="local", text=json.dumps(dict(
        question="Torque", formula="Torque=r×F", diagnosis="Check the units.", page_ids=[pid],
    )))


def test_vision_sends_only_verified_current_pages_and_anchors(tmp_path, screenshot, monkeypatch):
    sent = []

    def solve(data, task, material, cancel, **kwargs):
        sent.append(material)
        return reply()

    monkeypatch.setattr(providers, "run", solve)
    result = service.model(tmp_path, "vision_solve", "Lab", **screenshot)
    [material] = sent
    assert "PRIVATE" not in str(material) and "PENDING" not in str(material)
    assert [p["id"] for p in material["pages"]] == [1]
    assert [p["id"] for p in material["formulas"]] == [1]
    [receipt] = result["context_manifest"]["requests"]
    assert len(receipt["sources"]) == 2 and all(r["verified"] for r in receipt["sources"])
    assert result["sources"] == [dict(page_id=1, cite="(lecture.md p.1)")]
    [ref] = result["citations"]
    assert ref["span"]["field"] == "anchor"
    with closing(db.connect(tmp_path)) as conn:
        assert source_refs.resolve(conn, "Lab", ref)["quote"] == "Torque = r × F"


def test_vision_refuses_a_claim_outside_sent_evidence(tmp_path, screenshot, monkeypatch):
    monkeypatch.setattr(providers, "run", lambda *a, **kw: reply(2))
    result = service.model(tmp_path, "vision_solve", "Lab", **screenshot)
    assert result["code"] == "invalid_vision_result" and "solution_id" not in result
    with closing(db.connect(tmp_path)) as conn:
        assert not conn.execute("SELECT 1 FROM vision_solutions").fetchone()


@pytest.mark.parametrize("edit", [
    "UPDATE pages SET anchor='Torque = changed' WHERE id=1",
    "INSERT INTO paper_sealed VALUES(1,0)",
])
def test_vision_rechecks_version_and_scope_after_inference(tmp_path, screenshot, monkeypatch, edit):
    def change(data, task, material, cancel, **kwargs):
        with closing(db.connect(data)) as conn, conn:
            conn.execute(edit)
        return reply()

    monkeypatch.setattr(providers, "run", change)
    with pytest.raises(ValueError, match="Source changed"):
        service.model(tmp_path, "vision_solve", "Lab", **screenshot)
    with closing(db.connect(tmp_path)) as conn:
        assert not conn.execute("SELECT 1 FROM vision_solutions").fetchone()


def test_vision_cannot_send_sealed_image_via_duplicate_upload(tmp_path, screenshot, monkeypatch):
    with closing(db.connect(tmp_path)) as conn, conn:
        assert media.attach(conn, "Lab", 2, diagram("formula", 7))["id"] == screenshot["media_id"]
    monkeypatch.setattr(providers, "run", lambda *a, **k: pytest.fail("sealed image sent"))
    with pytest.raises(LookupError, match="Unavailable image"):
        service.model(tmp_path, "vision_solve", "Lab", **screenshot)


def test_vision_rechecks_image_after_transcription(tmp_path, screenshot, monkeypatch):
    with closing(db.connect(tmp_path)) as conn, conn:
        mid = media.attach(conn, "Lab", 1, diagram("formula", 3))["id"]

    def transcribe(data, task, material, cancel, **kwargs):
        assert task == "vision_transcribe"
        with closing(db.connect(data)) as conn, conn:
            conn.execute("INSERT INTO paper_sealed VALUES(1,0)")
        return dict(provider="local", text='{"text":"Torque"}')

    monkeypatch.setattr(providers, "run", transcribe)
    with pytest.raises(LookupError, match="Unavailable image"):
        service.model(tmp_path, "vision_solve", "Lab", media_id=mid)
