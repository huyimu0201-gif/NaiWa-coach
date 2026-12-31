from contextlib import closing

import pytest

from cram_coach import db, service, web


def test_resume_identifies_topic_and_reconnect_checks_only_the_current_session(tmp_path):
    service.handle(tmp_path, "demo")
    topics = service.handle(tmp_path, "outline", "Orbit")["concepts"]
    topic = next(row["id"] for row in topics if row["id"] != 1)
    state = service.handle(tmp_path, "tutor_live", "Orbit", id=topic, offline=True)
    sid = state["session"]["id"]
    assert sid != topic
    for action in ("dashboard", "study_batch"):
        row = service.handle(tmp_path, action, "Orbit")["resume"]
        assert row["target_id"] == sid and row["concept_id"] == topic
    jobs = web.Jobs(tmp_path)
    args = dict(task="tutor_live", course="Orbit", scope_id=state["scope_id"], session_id=sid,
                last_turn_id=state["turns"][-1]["id"], check_id=state["live"]["check"]["check_id"])
    assert jobs.active(args) == {"jobs": [], "unchanged": True}
    assert not jobs.active(dict(args, last_turn_id=0))["unchanged"]
    assert not jobs.active(dict(args, check_id="old"))["unchanged"]
    with pytest.raises(LookupError):
        jobs.active(dict(args, scope_id="different"))
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE concepts SET active=0 WHERE id=?", (topic,))
    assert not jobs.active(args)["unchanged"]
    assert service.handle(tmp_path, "study_batch", "Orbit")["resume"] is None
