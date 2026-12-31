"""One desktop tab may confirm only its latest classroom selection."""

from contextlib import closing

import pytest

from cram_coach import db, service


@pytest.fixture()
def library(tmp_path):
    service.handle(tmp_path, "demo")
    return tmp_path


def snapshot(path):
    with closing(db.connect(path)) as conn:
        return [
            list(map(tuple, conn.execute(f"SELECT * FROM {table}")))
            for table in ("study_resume", "tutor_sessions", "question_views", "tutor_turns", "course_revisions")
        ]


def select(path, cid, seq, **extra):
    return service.handle(path, "tutor_live", "Orbit", id=cid, offline=True,
                          selection_tab="classroom-tab", selection_seq=seq, **extra)


def test_preview_has_no_exposure_and_late_choice_cannot_open(library):
    before = snapshot(library)
    first = select(library, 1, 1, preview=True)
    second = select(library, 2, 2, preview=True)
    assert before == snapshot(library)
    assert set(first) == {"open_token", "scope_id"}
    with pytest.raises(ValueError, match="selection"):
        select(library, 1, 1, **first)
    assert before == snapshot(library)
    lesson = select(library, 2, 2, **second)
    assert lesson["session"]["concept_id"] == 2
    after = snapshot(library)
    assert any(row[1:3] == ("tutor", lesson["session"]["id"]) for row in after[0])
    assert select(library, 2, 3, preview=True)["session"] == lesson["session"]
    assert after == snapshot(library)


def test_new_selection_during_planning_wins_even_when_already_open(library, monkeypatch):
    from cram_coach import live_tutor

    existing = service.handle(library, "tutor_live", "Orbit", id=2)
    first = select(library, 1, 1, preview=True)
    before = snapshot(library)
    plan = live_tutor._plan

    def switch(*args, **kwargs):
        lesson = plan(*args, **kwargs)
        assert select(library, 2, 2, preview=True)["session"] == existing["session"]
        return lesson

    monkeypatch.setattr(live_tutor, "_plan", switch)
    with pytest.raises(ValueError, match="selection"):
        select(library, 1, 1, **first)
    assert before == snapshot(library)


def test_leave_for_another_course_while_planning_without_selecting_a_new_topic(library, monkeypatch):
    from cram_coach import live_tutor

    first = select(library, 1, 1, preview=True)
    before = snapshot(library)
    plan = live_tutor._plan

    def leave(*args, **kwargs):
        lesson = plan(*args, **kwargs)
        assert select(library, 1, 1, **first, withdraw_open=True) == {"withdrawn": True}
        return lesson

    monkeypatch.setattr(live_tutor, "_plan", leave)
    with pytest.raises(ValueError, match="selection"):
        select(library, 1, 1, **first)
    with pytest.raises(ValueError, match="selection"):
        select(library, 1, 1, preview=True)
    assert before == snapshot(library)


def test_confirmation_requires_same_scope_topic_and_revision(library):
    first = select(library, 1, 1, preview=True)
    with pytest.raises(LookupError):
        select(library, 1, 1, **(first | {"scope_id": "wrong"}))
    with pytest.raises(ValueError, match="selection"):
        select(library, 2, 1, **first)
    service.handle(library, "setup", "Orbit", term="another")
    before = snapshot(library)
    with pytest.raises(ValueError, match="selection"):
        select(library, 1, 1, **first)
    assert before == snapshot(library)


def test_stale_resume_can_offer_same_topic_without_implicitly_opening(library):
    service.handle(library, "study_settings", "Orbit", study_mode="deep")
    lesson = service.handle(library, "tutor_live", "Orbit", id=2)
    service.handle(library, "study_settings", "Orbit", study_mode="cram")
    sid = lesson["session"]["id"]
    before = snapshot(library)
    with pytest.raises(LookupError):
        service.handle(library, "tutor_state", "Orbit", session_id=sid)
    with pytest.raises(LookupError):
        service.handle(library, "tutor_state", "Atlas", session_id=sid, allow_stale=True)
    out = service.handle(library, "tutor_state", "Orbit", session_id=sid,
                         scope_id=lesson["scope_id"], allow_stale=True)
    assert out == {"stale_lesson": True, "concept_id": 2}
    assert before == snapshot(library)
