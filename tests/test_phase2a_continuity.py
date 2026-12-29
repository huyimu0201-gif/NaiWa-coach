"""Live classroom identity across snapshot offsets and outline publications."""

from contextlib import closing
import json

import pytest

from cram_coach import outline, service, snapshots
from cram_coach.db import connect


def _send(path, state, intent, **args):
    return service.handle(
        path, "tutor_live", state["session"]["course"], intent=intent,
        session_id=state["session"]["id"], scope_id=state["scope_id"],
        last_turn_id=state["turns"][-1]["id"], check_id=state["live"]["check"]["check_id"], **args,
    )


def _lesson(path, course="Orbit"):
    service.handle(path, "setup", course, study_mode="cram")
    with closing(connect(path)) as db, db:
        db.execute("INSERT INTO files(id,course,path) VALUES(1,?,'math.md')", (course,))
        for title in ("Math", "Reading"):
            db.execute("INSERT INTO concepts(course,title,chapter) VALUES(?,?,'Chapter')", (course, title))
        for pid, body in enumerate(("Arithmetic exercises.", "Calculate a sum in the blue sample.", "Reading."), 1):
            db.execute(
                """INSERT INTO pages(id,file_id,course,filename,num,title,anchor,body)
                   VALUES(?,1,?,'math.md',?,'Sample','',?)""", (pid, course, pid, body)
            )
            db.execute("INSERT INTO concept_pages VALUES(?,?,?)", (1 if pid < 3 else 2, pid, pid))
        db.executemany(
            """INSERT INTO questions(course,concept_id,page_id,stem,answer) VALUES(?,1,1,?,?)""",
            [(course, f"3 × {i} = ?", str(3 * i)) for i in range(10, 21)],
        )
    state = service.handle(path, "tutor_live", course, id=1)
    service.handle(path, "outline_order", course, scope_id=state["scope_id"], order=[2, 1],
                   order_revision=state["progression"]["order_revision"])
    parent = state["turns"][-1]
    selection = dict(turn_id=parent["id"], quote=parent["content"][:3], span=dict(start=0, end=3))
    state = _send(path, state, "ask", message="blue", selection=selection)
    key = dict(session_id=state["session"]["id"], check_id=state["live"]["check"]["check_id"],
               purpose="ask", scope_id=state["scope_id"], attempt=state["live"]["attempt"],
               parent_turn_id=parent["id"], anchor="blue")
    service.handle(path, "tutor_draft", course, **key, text=course + " draft", revision=0)
    return state, key


def _topic(title, pages):
    return dict(title=title, chapter="Chapter", pages=pages, stars=2, prereqs=[])


def _publish(path, *topics):
    with closing(connect(path)) as db, db:
        return outline.replace(db, "Orbit", [*topics, _topic("Reading", [3])], {1, 2, 3})


def test_restore_remaps_retired_bank_items_and_preserves_selection_draft_and_citation(tmp_path):
    state, key = _lesson(tmp_path)
    src = state["turns"][-1]["meta"]["citations"][0]
    rotated = _send(tmp_path, state, "bank")
    dest = tmp_path / "destination"
    _lesson(dest, "Other")  # Collide in all ID ranges before restoring the other course.
    assert snapshots.restore(dest, snapshots.backup(tmp_path, "Orbit"), "Orbit")["remapped"]
    cid = service.handle(dest, "outline_order", "Orbit")["order"][-1]
    cur = service.handle(dest, "tutor_live", "Orbit", id=cid)
    assert cur["session"]["id"] != state["session"]["id"]
    assert cur["live"]["check"]["check_id"] == rotated["live"]["check"]["check_id"]
    parent, user, reply, _ = cur["turns"]
    assert parent["id"] != key["parent_turn_id"]
    assert parent["id"] == user["meta"]["selection"]["turn_id"] == reply["meta"]["parent_turn_id"]
    ref = reply["meta"]["citations"][0]
    assert ref["file_id"] != src["file_id"] and ref["page_id"] != src["page_id"]
    assert ref["source_revision"] == src["source_revision"]
    assert service.handle(dest, "source_resolve", "Orbit", reference=ref)["quote"] == src["quote"]
    key.update(session_id=cur["session"]["id"], scope_id=cur["scope_id"], parent_turn_id=parent["id"])
    assert service.handle(dest, "tutor_draft", "Orbit", **key)["draft"]["text"] == "Orbit draft"
    following = _send(dest, cur, "bank")
    assert following["live"]["check"]["stem"] not in {
        state["live"]["check"]["stem"], rotated["live"]["check"]["stem"]
    }


@pytest.mark.parametrize("undo", [False, True])
def test_one_to_one_rename_keeps_the_same_lesson_and_parent_chain(tmp_path, undo):
    state, key = _lesson(tmp_path)
    publication = _publish(tmp_path, _topic("Sums", [2, 1]))
    [cid] = publication["id_map"]["1"]
    current = service.handle(tmp_path, "tutor_live", "Orbit", id=cid)
    assert current["session"]["id"] == key["session_id"]
    assert current["progression"]["order"] == [2, cid]
    if undo:
        service.handle(tmp_path, "outline_undo", "Orbit", undo_id=publication["undo_id"])
        cid = 1
        current = service.handle(tmp_path, "tutor_live", "Orbit", id=cid)
    assert current["session"] == state["session"] | dict(concept_id=cid)
    assert current["turns"] == state["turns"]
    assert current["progression"]["order"] == [2, cid]
    assert service.handle(tmp_path, "tutor_draft", "Orbit", **key)["draft"]["text"] == "Orbit draft"
    with closing(connect(tmp_path)) as db:
        lesson = json.loads(db.execute("SELECT lesson_json FROM tutor_sessions WHERE id=?", (key["session_id"],)).fetchone()[0])
        assert {c["concept_id"] for c in lesson["checks"]} == {cid}
    reply = _send(tmp_path, current, "ask", message="blue", parent_turn_id=key["parent_turn_id"])
    assert reply["turns"][-1]["meta"]["parent_turn_id"] == key["parent_turn_id"]


@pytest.mark.parametrize("change", ["body", "answer", "file"])
def test_rename_cannot_revalidate_stale_rubric_or_source(tmp_path, change):
    state, key = _lesson(tmp_path)
    with closing(connect(tmp_path)) as db, db:
        if change == "body":
            db.execute("UPDATE pages SET body='New content.' WHERE id=2")
        elif change == "file":
            db.execute("INSERT INTO files(id,course,path) VALUES(2,'Orbit','new.md')")
            db.execute("UPDATE pages SET file_id=2 WHERE id=2")
        else:
            db.execute("UPDATE questions SET answer='changed' WHERE id=?", (state["live"]["check"]["question_id"],))
    [cid] = _publish(tmp_path, _topic("Sums", [1, 2]))["id_map"]["1"]
    history = service.handle(tmp_path, "tutor_thread", "Orbit", concept_id=cid)
    assert history["rounds"] == 1
    assert {m["concept_id"] for m in history["messages"]} == {1}
    assert service.handle(tmp_path, "tutor_live", "Orbit", id=cid)["session"]["id"] != key["session_id"]
    assert service.handle(tmp_path, "tutor_draft", "Orbit", **key)["draft"]["text"] == "Orbit draft"


def test_split_and_merge_keep_history_without_transplanting_the_live_check(tmp_path):
    state, key = _lesson(tmp_path)
    children = _publish(tmp_path, _topic("A", [1]), _topic("B", [2]))["id_map"]["1"]
    for cid in children:
        assert service.handle(tmp_path, "tutor_thread", "Orbit", concept_id=cid)["rounds"] == 1
    [merged] = _publish(tmp_path, _topic("Merged", [1, 2]))["id_map"][str(children[0])]
    history = service.handle(tmp_path, "tutor_thread", "Orbit", concept_id=merged)
    assert history["rounds"] == 1 and len(history["messages"]) == len(state["turns"])
    assert service.handle(tmp_path, "tutor_live", "Orbit", id=merged)["session"]["id"] != key["session_id"]
