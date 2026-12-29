"""Publication must preserve original work, ownership and the event ledger."""

from contextlib import closing

import pytest

from cram_coach import learning_evidence, learn, outline, service, snapshots
from cram_coach.db import connect


def topic(title, pages):
    return dict(title=title, chapter="Chapter", pages=pages, stars=3, prereqs=[])


@pytest.fixture
def course(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Orbit'),('Elsewhere')")
        db.execute(
            "INSERT INTO concepts(id,course,title,chapter) VALUES(1,'Orbit','Initial','Chapter')"
        )
        for pid in (1, 2):
            db.execute(
                """INSERT INTO pages(id,course,filename,num,title,anchor,body)
                   VALUES(?,'Orbit','lesson.md',?,'Sample','Sum','Calculate a sum')""",
                (pid, pid),
            )
            db.execute("INSERT INTO concept_pages VALUES(1,?,?)", (pid, pid))
            db.execute(
                """INSERT INTO questions(id,course,concept_id,page_id,stem,answer)
                   VALUES(?,'Orbit',1,?,?,?)""",
                (pid, pid, f"{pid}+7", str(pid + 7)),
            )
        db.execute("INSERT INTO concept_notes(concept_id,note) VALUES(1,'my own note')")
        db.execute(
            "INSERT INTO concept_messages(concept_id,role,content) VALUES(1,'user','my message')"
        )
        learning_evidence.passed(db, "Orbit", 1, "holdout")
    return tmp_path


def publish(path, nodes):
    with closing(connect(path)) as db, db:
        return outline.replace(db, "Orbit", nodes, {1, 2})


def test_rename_preserves_notes_messages_and_replayable_mastery(course):
    result = publish(course, [topic("New", [2, 1])])
    cid = result["concepts"][0]["id"]
    assert result["id_map"] == {"1": [cid]} and not result["pending_ids"]
    for metadata in (True, False):
        current = service.handle(
            course, "concept", "Orbit", id=cid, metadata_only=metadata
        )
        assert current["note"] == "my own note"
        assert current["messages"] == [dict(role="user", content="my message")]
        assert current["concept"]["verified_mastery"]
    with closing(connect(course)) as db, db:
        learning_evidence._replay(db, "Orbit", cid)
        assert learning_evidence.states(db, "Orbit")[cid]["verified_mastery"]
        assert db.execute("SELECT concept_id FROM learning_events").fetchone()[0] == cid
        assert {q[0] for q in db.execute("SELECT concept_id FROM questions")} == {cid}
    archived = service.handle(course, "concept", "Orbit", archived=True, id=1)
    assert (
        archived["note"] == current["note"]
        and archived["messages"] == current["messages"]
    )


def test_split_merge_history_links_never_multiply_certificates_or_expand_prompt(course):
    split = publish(course, [topic("Half A", [1]), topic("Half B", [2])])
    children = sorted(n["id"] for n in split["concepts"])
    assert split["id_map"] == {"1": children}
    assert sorted(split["pending_ids"]) == children
    for cid in children:
        detail = service.handle(course, "concept", "Orbit", id=cid)
        assert detail["note"] == "my own note"
        assert detail["messages"] == [dict(role="user", content="my message")]
        assert detail["concept"]["pending_verification"]
        assert not detail["concept"]["verified_mastery"]
        assert detail["source_history"][0]["event_count"] == 1
        with closing(connect(course)) as db:
            assert not learn.saved_material(db, "Orbit", cid, for_model=True)[
                "messages"
            ]
    service.handle(course, "note", "Orbit", id=children[0], note="first child")
    service.handle(course, "note", "Orbit", id=children[1], note="second child")
    merged = publish(course, [topic("Merged", [1, 2])])
    target = merged["concepts"][0]["id"]
    assert merged["id_map"] == {str(cid): [target] for cid in children}
    view = service.handle(course, "concept", "Orbit", id=target, metadata_only=True)
    assert all(
        s in view["note"] for s in ("first child", "second child", "my own note")
    )
    assert len(view["messages"]) == 1
    assert (
        view["concept"]["pending_verification"]
        and not view["concept"]["verified_mastery"]
    )
    with closing(connect(course)) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM learning_events WHERE via='holdout'"
            ).fetchone()[0]
            == 1
        )


def test_summary_write_does_not_hide_inherited_notes_but_explicit_clear_does(course):
    result = publish(course, [topic("Half A", [1]), topic("Half B", [2])])
    cid = result["concepts"][0]["id"]
    with closing(connect(course)) as db, db:
        db.execute(
            """INSERT INTO concept_notes(concept_id,digest) VALUES(?,?)
               ON CONFLICT(concept_id) DO UPDATE SET digest=excluded.digest""",
            (cid, '["summary"]'),
        )
    assert service.handle(course, "concept", "Orbit", id=cid)["note"] == "my own note"
    service.handle(course, "note", "Orbit", id=cid, note="")
    assert not service.handle(course, "concept", "Orbit", id=cid)["note"]
    assert (
        service.handle(course, "concept", "Orbit", id=1, archived=True)["note"]
        == "my own note"
    )


def test_publication_undo_restores_owners_and_refuses_newer_edits(course):
    renamed = publish(course, [topic("New", [1, 2])])
    ticket = renamed["undo_id"]
    with pytest.raises(ValueError):
        service.handle(course, "outline_undo", "Elsewhere", undo_id=ticket)
    reverted = service.handle(course, "outline_undo", "Orbit", undo_id=ticket)
    assert (
        reverted["concepts"][0]["id"] == 1
        and reverted["concepts"][0]["verified_mastery"]
    )
    with closing(connect(course)) as db:
        assert {q[0] for q in db.execute("SELECT concept_id FROM questions")} == {1}
        assert db.execute("SELECT concept_id FROM learning_events").fetchone()[0] == 1
    with pytest.raises(ValueError):
        service.handle(course, "outline_undo", "Orbit", undo_id=ticket)
    current = publish(course, [topic("Third", [1, 2])])
    cid = current["concepts"][0]["id"]
    service.handle(course, "note", "Orbit", id=cid, note="edited after publication")
    service.handle(course, "tutor_live", "Orbit", id=cid)
    with pytest.raises(ValueError):
        service.handle(course, "outline_undo", "Orbit", undo_id=current["undo_id"])
    assert (
        service.handle(course, "concept", "Orbit", id=cid)["note"]
        == "edited after publication"
    )


@pytest.mark.parametrize("prior_session", [False, True])
def test_passive_lesson_open_keeps_undo_and_restores_previous_resume(
    course, prior_session
):
    if prior_session:
        prior = service.handle(course, "tutor_live", "Orbit", id=1)["session"]["id"]
    result = publish(course, [topic("Half A", [1]), topic("Half B", [2])])
    cid = result["concepts"][0]["id"]
    sid = service.handle(course, "tutor_live", "Orbit", id=cid)["session"]["id"]
    with closing(connect(course)) as db:
        views = db.execute("SELECT count(*) FROM question_views").fetchone()[0]
        assert views > 0
    reverted = service.handle(
        course, "outline_undo", "Orbit", undo_id=result["undo_id"]
    )
    assert reverted["concepts"][0]["id"] == 1
    resume = service.handle(course, "dashboard", "Orbit")["resume"]
    if prior_session:
        assert resume["target_id"] == prior
    else:
        assert resume is None
    with closing(connect(course)) as db:
        assert db.execute("SELECT count(*) FROM question_views").fetchone()[0] == views
        assert db.execute(
            "SELECT 1 FROM tutor_turns WHERE session_id=?", (sid,)
        ).fetchone()


def test_retained_title_cannot_mask_a_merge_on_shared_pages(course):
    with closing(connect(course)) as db, db:
        db.execute(
            "INSERT INTO concepts(id,course,title,chapter) VALUES(2,'Orbit','Extra','Chapter')"
        )
        db.execute("INSERT INTO concept_pages VALUES(2,1,1)")
        db.execute("INSERT INTO concept_notes(concept_id,note) VALUES(2,'other note')")
    result = publish(course, [topic("Initial", [1, 2])])
    cid = result["concepts"][0]["id"]
    assert cid not in (1, 2)
    assert result["id_map"] == {"1": [cid], "2": [cid]}
    detail = service.handle(course, "concept", "Orbit", id=cid)
    assert "other note" in detail["note"] and "my own note" in detail["note"]
    assert detail["concept"]["pending_verification"]


def test_split_and_undo_relink_review_cards_without_duplicating_logs(course):
    from cram_coach import srs

    with closing(connect(course)) as db, db:
        card = srs.record(db, "Orbit", 1, 1, 4)
        log_id = db.execute("SELECT id FROM review_logs").fetchone()[0]
    result = publish(course, [topic("Half A", [1]), topic("Half B", [2])])
    first = next(n["id"] for n in result["concepts"] if n["title"] == "Half A")
    for expected in (first, 1):
        if expected == 1:
            service.handle(course, "outline_undo", "Orbit", undo_id=result["undo_id"])
        with closing(connect(course)) as db:
            rows = db.execute(
                """SELECT l.id,s.id,s.concept_id FROM review_logs l
                   JOIN srs_cards s ON s.id=l.card_id"""
            )
            assert [tuple(row) for row in rows] == [(log_id, card["id"], expected)]


def test_publication_failure_rolls_back_inside_owned_transaction(course):
    with closing(connect(course)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        bad = topic("Broken", [1, 2])
        bad["prereqs"] = ["Broken"]
        with pytest.raises(ValueError, match="Circular"):
            outline.replace(db, "Orbit", [bad], {1, 2})
        assert db.in_transaction
        assert db.execute("SELECT id FROM concepts WHERE active").fetchone()[0] == 1
        assert db.execute("SELECT concept_id FROM learning_events").fetchone()[0] == 1
        assert not db.execute("SELECT * FROM concept_lineage").fetchall()


def test_lineage_restores_with_course_id_offsets(course):
    publish(course, [topic("Half A", [1]), topic("Half B", [2])])
    archive = snapshots.backup(course, "Orbit")
    destination = course / "copy"
    with closing(connect(destination)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Other')")
        db.execute(
            "INSERT INTO concepts(id,course,title,chapter) VALUES(1,'Other','Foreign','Chapter')"
        )
        db.execute(
            "INSERT INTO concept_notes(concept_id,note) VALUES(1,'foreign note')"
        )
    snapshots.restore(destination, archive, "Orbit")
    for node in service.handle(destination, "outline", "Orbit")["concepts"]:
        detail = service.handle(destination, "concept", "Orbit", id=node["id"])
        assert detail["note"] == "my own note"
        assert detail["source_history"][0]["id"] != 1
        assert detail["concept"]["pending_verification"]


def test_lens_recycle_restore_export_keeps_original_private(tmp_path):
    fields = dict(
        title="My title", summary="My summary", template="Private guidance for analysis"
    )
    key = service.handle(tmp_path, "lens_save", **fields)["id"]
    assert (
        service.handle(tmp_path, "lens_export", id=key)["lenses"][0]["template"]
        == fields["template"]
    )
    assert service.handle(tmp_path, "lens_delete", id=key)["restorable"]
    assert not service.handle(tmp_path, "lens_export")["lenses"]
    trash = service.handle(tmp_path, "lens_list", trashed=True)
    assert [lens["id"] for lens in trash["lenses"]] == [key] and fields[
        "template"
    ] not in str(trash)
    with pytest.raises(LookupError):
        service.handle(tmp_path, "lens_export", id=key)
    destination = tmp_path / "copy"
    snapshots.restore(destination, snapshots.backup(tmp_path))
    assert not service.handle(destination, "lens_export")["lenses"]
    assert service.handle(destination, "lens_restore", id=key)["lens"]["id"] == key
    assert (
        service.handle(destination, "lens_export", id=key)["lenses"][0]["template"]
        == fields["template"]
    )
    with pytest.raises(LookupError):
        service.handle(destination, "lens_restore", id=key)
