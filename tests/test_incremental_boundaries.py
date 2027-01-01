"""State transitions at the boundary between local ingestion and AI publication."""

from contextlib import closing
import json

from PIL import Image
import pytest
from test_phase1_index_scope import preview, publish, respond

from cram_coach import index_scope, providers, service
from cram_coach.db import connect


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "private"))
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    monkeypatch.setattr(providers, "run", lambda d, t, p, *a, **kw: respond(p))
    return tmp_path / "library"


def add(data, folder, *topics, **kwargs):
    root = data.parent / folder
    root.mkdir(exist_ok=True)
    for i, topic in enumerate(topics):
        (root / f"{i}.md").write_text(f"Anchor: {topic}\n{folder} material {i}", "utf8")
    return service.handle(data, "ingest", "Scope", path=root, **kwargs)


def assigned(*labels):
    nodes = [dict(chapter=chapter, title=title, pages=[i], stars=2, prereqs=[])
             for i, (chapter, title) in enumerate(labels, 1)]
    return dict(provider="local", text=json.dumps(dict(concepts=nodes)))


def test_empty_course_does_not_advertise_or_send_a_full_payload(data, monkeypatch):
    service.handle(data, "setup", "Scope")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("No sendable excerpts"))
    for forced in (False, True):
        approved = preview(data, force=forced)
        assert approved["scope"] == "empty" and not approved["fields"]
        assert approved["page_count"] == approved["file_count"] == 0
        assert not publish(data, approved)["published"]


def test_legacy_publication_also_covers_manually_locked_sources(data, monkeypatch):
    add(data, "OLD", "Speed", "Energy")
    service.handle(data, "concept_edit", "Scope", id=2, chapter="Manual")
    assert publish(data, preview(data))["published"]
    with closing(connect(data)) as db, db:
        # An upgraded v7.1 database has the new table but no coverage rows.
        db.execute("DELETE FROM outline_sources")
        assert db.execute("SELECT origin FROM concepts WHERE locked").fetchone()[0] == "auto"
    assert preview(data)["scope"] == "empty"
    add(data, "NEW", "Pressure")
    calls = []

    def send(d, task, payload, *args, **kwargs):
        calls.append(payload)
        return respond(payload)

    monkeypatch.setattr(providers, "run", send)
    assert publish(data, preview(data))["published"]
    assert len(calls) == 1 and "NEW material" in str(calls) and "OLD material" not in str(calls)


def test_matching_titles_in_different_chapters_keep_distinct_sources(data, monkeypatch):
    add(data, "old", "Speed", "Energy")
    labels = [("Mechanics", "Work"), ("Thermodynamics", "Work")]
    for cid, (chapter, title) in enumerate(labels, 1):
        service.handle(data, "concept_edit", "Scope", id=cid, chapter=chapter, title=title)
    add(data, "extra", "Force", "Expansion")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: assigned(*labels))
    assert publish(data, preview(data))["published"]
    with closing(connect(data)) as db:
        links = db.execute(
            """SELECT concept_id,page_id FROM concept_pages JOIN concepts ON id=concept_id
               WHERE active ORDER BY page_id"""
        )
        assert [tuple(row) for row in links] == [(1, 1), (2, 2), (1, 3), (2, 4)]


def test_restore_retired_file_before_append_does_not_reopen_legacy_course(data):
    add(data, "old", "Pressure", "Velocity")
    with closing(connect(data)) as db, db:
        db.execute("INSERT INTO retired_files VALUES(2)")
    folder = data.parent / "more"
    folder.mkdir()
    (folder / "0.md").write_bytes((data.parent / "old" / "1.md").read_bytes())
    (folder / "1.md").write_text("Anchor: Torque\nNEW material", "utf8")
    service.handle(data, "ingest", "Scope", path=folder)
    approved = preview(data)
    assert approved["scope"] == "incremental" and approved["page_count"] == 1
    assert "NEW material" in str(approved["samples"])


def test_reclassifying_append_removes_only_the_new_auto_link_and_undo_restores_it(data, monkeypatch):
    add(data, "old", "Work")
    add(data, "extra", "Work")
    before = service.handle(data, "tree", "Scope")
    monkeypatch.setattr(providers, "run", lambda *args, **kw: assigned(("Mechanics", "Torque")))
    result = publish(data, preview(data))
    with closing(connect(data)) as db:
        links = db.execute(
            """SELECT c.title,p.page_id FROM concept_pages p JOIN concepts c ON c.id=p.concept_id
               WHERE c.active ORDER BY p.page_id"""
        )
        assert [tuple(row) for row in links] == [("Work", 1), ("Torque", 2)]
    service.handle(data, "outline_undo", "Scope", undo_id=result["undo_id"])
    assert service.handle(data, "tree", "Scope") == before


@pytest.mark.parametrize("action, args", [
    ("study_feedback", dict(concept_id=2, mastery_level=1)),
    ("memory_save", dict(concept_id=2, layer="L2", text="Check the units")),
])
def test_incremental_merge_keeps_topics_with_only_learner_feedback(data, action, args):
    add(data, "old", "Velocity")
    add(data, "extra", "Pressure")
    approved = preview(data)
    service.handle(data, action, "Scope", **args)
    assert publish(data, approved)["published"]
    node = service.handle(data, "concept", "Scope", id=2)["concept"]
    assert node["title"] == "Pressure" and not node["verified_mastery"]


@pytest.mark.parametrize("action, args", [
    ("placement", dict(answers=[dict(id=1, assessment=0)])),
    ("lesson_skip", dict(concept_id=1)),
    ("study_feedback", dict(concept_id=1, mastery_level=1)),
    ("memory_save", dict(concept_id=1, layer="L2", text="Check the units")),
])
def test_sync_keeps_learning_history_when_the_only_page_is_replaced(data, action, args):
    add(data, "notes", "Pressure")
    service.handle(data, action, "Scope", **args)
    (data.parent / "notes/0.md").write_text("Anchor: Speed\nA different topic", "utf8")
    assert service.handle(data, "sync", "Scope")["updated"] == 1
    nodes = {node["title"]: node for node in service.handle(data, "outline", "Scope")["concepts"]}
    assert nodes["Pressure"]["id"] == 1
    assert not nodes["Speed"]["verified_mastery"] and not nodes["Speed"]["assessed"]
    if action == "lesson_skip":
        assert nodes["Pressure"]["in_remediation"] and not nodes["Speed"]["in_remediation"]


def test_coverage_only_commit_blocks_competing_inflight_merge_and_preserves_undo(data, monkeypatch):
    add(data, "old", "Entropy")
    add(data, "extra", "Entropy")
    before = service.handle(data, "tree", "Scope")
    approved = preview(data)
    winner = {}

    def competing(*args, **kwargs):
        # The local mapper already attached the page. This second connection
        # publishes coverage without changing any concepts or page links.
        with monkeypatch.context() as patch:
            patch.setattr(providers, "run", lambda *a, **kw: assigned(("Entropy", "Entropy")))
            winner.update(publish(data, approved))
        return assigned(("Other", "Competing"))

    monkeypatch.setattr(providers, "run", competing)
    with pytest.raises(index_scope.Changed):
        publish(data, approved)
    assert winner["published"] and preview(data)["scope"] == "empty"
    assert service.handle(data, "tree", "Scope") == before
    service.handle(data, "outline_undo", "Scope", undo_id=winner["undo_id"])
    assert preview(data)["scope"] == "incremental"


def test_local_rename_with_inherited_messages_is_not_a_disposable_placeholder(data):
    add(data, "old", "BaseTopic")
    add(data, "extra", "NewTopic")
    with closing(connect(data)) as db, db:
        db.execute("INSERT INTO concept_messages(concept_id,role,content) VALUES(2,'user','Keep me')")
    local = service.handle(data, "index", "Scope", index_mode="auto", force_recompute=True)
    cid, = local["index"]["id_map"]["2"]
    assert cid != 2
    history = service.handle(data, "concept", "Scope", id=cid)["messages"]
    assert history == [dict(role="user", content="Keep me")]
    assert publish(data, preview(data))["published"]
    assert service.handle(data, "concept", "Scope", id=cid)["messages"] == history


def test_append_and_cli_index_never_recognize_old_scans(data, monkeypatch):
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    monkeypatch.setenv("NAIWA_COACH_VISION_PROVIDER", "local")
    old = data.parent / "old"
    old.mkdir()
    Image.new("RGB", (128, 96), "red").save(old / "scan.png")
    assert add(data, "old", "Energy")["ocr"] == 1
    calls = []

    def record(d, task, payload, *args, **kwargs):
        calls.append(task)
        return respond(payload) if task == "index" else dict(provider="local", text="{}")

    monkeypatch.setattr(providers, "run", record)
    add(data, "extra", "Force", recognize_scans=True)
    assert not calls
    assert service.handle(data, "index", "Scope", index_mode="ai")["index"]["published"]
    assert calls == ["index"]
