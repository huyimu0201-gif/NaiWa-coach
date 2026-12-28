"""Live tutor cadence across requests, sessions and local calendar days."""

from contextlib import closing
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from io import BytesIO
import json
import sqlite3
from zipfile import ZipFile

import pytest

from cram_coach import (
    db,
    live_tutor,
    providers,
    scoring_card,
    service,
    snapshots,
    study_settings,
)


@pytest.fixture
def library(tmp_path):
    service.handle(tmp_path, "demo")
    return tmp_path


def teach(data, cid=1, course="Orbit"):
    return service.model(
        data, "tutor_live", course, id=cid, timezone="Asia/Shanghai", defer_check=True
    )


def test_daily_intake_is_course_scoped_even_with_overlapping_sections(
    library, monkeypatch
):
    class Clock(datetime):
        instant = datetime(2030, 7, 1, 15, 59, tzinfo=UTC)

        @classmethod
        def now(cls, tz=None):
            return cls.instant.astimezone(tz)

    monkeypatch.setattr(study_settings, "datetime", Clock)
    allowed = []

    def teacher(data, task, material, cancel, *, instruction, on_delta):
        assert (live_tutor.FIRST_INTAKE in instruction) != (
            live_tutor.NO_INTAKE in instruction
        )
        allowed.append(live_tutor.FIRST_INTAKE in instruction)
        if len(allowed) == 1:
            # The first request is still generating. A second section can write
            # immediately, but cannot also request the student's schedule.
            teach(data, 2)
        return dict(provider="agy", text="先看例子。")

    monkeypatch.setattr(providers, "run", teacher)
    teach(library)
    teach(library)
    teach(library, 3, "Atlas")
    Clock.instant += timedelta(minutes=1)
    teach(library, 2)
    teach(library)
    service.handle(
        library,
        "study_settings",
        "Atlas",
        intake=dict(baseline="熟悉", remaining_hours=0),
    )
    teach(library, 3, "Atlas")
    assert allowed == [True, False, False, True, True, False, False]


def test_unseen_intake_is_released_after_cancel_or_offline(library, monkeypatch):
    def teacher(data, task, material, cancel, *, instruction, on_delta):
        assert live_tutor.FIRST_INTAKE in instruction
        if stop:
            cancel.set()
        return dict(provider="offline")

    monkeypatch.setattr(providers, "run", teacher)
    initial = service.handle(library, "tutor_live", "Orbit", id=1)
    for stop in (True, False, False):
        result = teach(library)
        if stop:
            assert result["error"] == "Cancelled"
            assert service.handle(library, "tutor_live", "Orbit", id=1) == initial


@pytest.mark.parametrize("intent", ["ask", "example", "simplify"])
def test_focused_followup_keeps_question_and_stream_without_lecture(
    library, monkeypatch, intent
):
    state = service.handle(library, "tutor_live", "Orbit", id=1)
    message = "为什么每排都得一样长？" if intent == "ask" else ""
    chunks = []
    output = "一个例子。" * 1000

    def teacher(data, task, material, cancel, *, instruction, on_delta):
        assert task == "tutor_live" and material["request"] == intent
        assert live_tutor.NO_INTAKE in instruction
        assert live_tutor.INTENTS[intent] in instruction
        assert (
            scoring_card.VOICE not in instruction
            and live_tutor.VOICE not in instruction
        )
        assert (
            not {
                "chapter",
                "strategy",
                "objective",
                "related_questions",
                "error_profile",
            }
            & material.keys()
        )
        assert material["student"] == message
        assert (
            material["current_check"]["stem"]
            and "answer" not in material["current_check"]
        )
        assert material["previous"] and material["sources"][0]["cite"]
        on_delta(output)
        return dict(provider="agy", text=output)

    monkeypatch.setattr(providers, "run", teacher)
    result = service.model(
        library,
        "tutor_live",
        "Orbit",
        intent=intent,
        message=message,
        session_id=state["session"]["id"],
        last_turn_id=state["turns"][-1]["id"],
        on_delta=chunks.append,
    )
    assert chunks == [output] and result["turns"][-1]["content"].startswith(output)
    assert result["live"]["check"] == state["live"]["check"]
    with closing(db.connect(library)) as conn:
        assert (
            conn.execute(
                "SELECT intake_prompt_day FROM courses WHERE name='Orbit'"
            ).fetchone()[0]
            is None
        )


def test_legacy_library_and_snapshot_without_intake_day(library):
    with ZipFile(BytesIO(snapshots.backup(library, "Orbit"))) as archive:
        raw = {name: archive.read(name) for name in archive.namelist()}
    legacy = library / "legacy"
    legacy.mkdir()
    path = legacy / "study.sqlite"
    path.write_bytes(raw["study.sqlite"])
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute("ALTER TABLE courses DROP COLUMN intake_prompt_day")
    raw["study.sqlite"] = path.read_bytes()
    manifest = json.loads(raw["manifest.json"])
    manifest["database_sha256"] = sha256(raw["study.sqlite"]).hexdigest()
    raw["manifest.json"] = json.dumps(manifest)
    payload = BytesIO()
    with ZipFile(payload, "w") as archive:
        for name, content in raw.items():
            archive.writestr(name, content)
    restored = library / "restored"
    snapshots.restore(restored, payload.getvalue(), "Orbit")
    for location in (legacy, restored):
        with closing(db.connect(location)) as conn:
            assert study_settings.claim_intake(conn, "Orbit")
            assert not study_settings.claim_intake(conn, "Orbit")
