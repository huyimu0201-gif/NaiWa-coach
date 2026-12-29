"""Exercise the Wave 2B boundary with a real localhost server and temporary courses."""

from contextlib import closing
from datetime import UTC, datetime, time, timedelta
import json
from zoneinfo import ZoneInfo

from test_v5_platform import local_server

from cram_coach import db, service
from cram_coach.providers import cli


def test_http_followup_after_real_incremental_import(tmp_path):
    src, data = tmp_path / "source", tmp_path / "data"
    src.mkdir()
    (src / "01.md").write_text("# 原始资料\n根据施力方向确定加速度方向。", encoding="utf8")
    service.handle(data, "ingest", "力学", path=src, index_mode="directory")
    with local_server(data) as api:
        course = "力学"
        cid = api(action="outline", course=course)["concepts"][0]["id"]
        state = api(action="tutor_live", course=course, id=cid, offline=True)
        assert state["live"]["practice_only"]
        (src / "02.md").write_text("# 次日新增\n唯一星轨 New456 F=m×a。", encoding="utf8")
        service.handle(data, "sync", course, index_mode="directory")
        scope = dict(course=course, scope_id=state["scope_id"])
        key = dict(scope, session_id=state["session"]["id"], check_id=state["live"]["check"]["check_id"])
        draft = api(action="tutor_draft", **key, attempt=0, purpose="ask", text="New456", revision=0)
        assert draft["draft"]["revision"] == 1
        ticket = api(action="start", task="tutor_live", intent="ask", message="New456", **key,
                     operation_id="physics-followup", offline=True, last_turn_id=state["turns"][-1]["id"])
        events = api("/events/" + ticket["job"])
        result = json.loads(events.decode().strip().splitlines()[-1][6:])["result"]
        ref = result["turns"][-1]["meta"]["citations"][0]
        assert ref["file_id"] in result["source_changes"]["added_file_ids"]
        assert ref["filename"] == "02.md" and ref["match"] == "exact"
        assert api(action="source_resolve", reference=ref, **scope)["quote"] == "唯一星轨 New456 F=m×a。"
        history = api(action="tutor_thread", concept_id=cid, **scope)
        assert history["rounds"] == 1 and history["conversation_id"] == state["conversation_id"]
        assert history["messages"][-1]["citations"][0] == ref
        batch = api(action="study_batch", minutes=10, **scope)
        assert batch["stop_after"] == len(batch["queue"]) and 0 < batch["planned_minutes"] <= 10
        assert batch["reason"] and not batch["practice_available"]
        assert batch["drafts"][0]["session_id"] == state["session"]["id"]


def test_local_discovery_does_not_erase_sign_in_failure(tmp_path, monkeypatch):
    def failed(*args, **kwargs):
        raise cli.Failed("CLI authentication required")

    monkeypatch.setattr(cli, "executable", lambda *a: "example")
    monkeypatch.setattr(cli.CliSubprocessProvider, "complete", failed)
    monkeypatch.setattr(cli, "_tool_models", lambda *a: {})
    monkeypatch.setattr(cli, "_agy_models", lambda *a: {})
    monkeypatch.setattr("cram_coach.providers._probe_json", lambda *a: {})
    connection = service.handle(tmp_path, "save", values={"reasoning_provider": "codex"})["connection"]
    assert connection["config_saved"] and connection["binary_detected"]
    assert connection["connection_reachable"] is None and not connection["turn_ready"]
    probe = service.model(tmp_path, "test_teacher")["connection"]
    assert probe["last_error"] == "not_signed_in" and not probe["turn_ready"]
    tool = service.handle(tmp_path, "local_tools")["codex"]
    assert tool["auth_status"] == "unauthenticated" and tool["binary_detected"]
    assert tool["connection"] == service.handle(tmp_path, "settings")["connection"] == probe


def test_exam_reminder_observes_local_day_and_preserves_fsrs(tmp_path):
    zone = ZoneInfo("Asia/Shanghai")
    today = datetime.now(zone).date()
    midnight = datetime.combine(today + timedelta(days=1), time.min, zone).astimezone(UTC)
    service.handle(tmp_path, "sample_trial")
    service.handle(tmp_path, "setup", "Atlas", exam=today.isoformat(), goal="系统学习")
    with closing(db.connect(tmp_path)) as conn, conn:
        card = conn.execute("""INSERT INTO srs_cards(course,card_type,front,back,source_ref,
            fsrs_state_json,due_at,created_at) VALUES('Atlas','check','题目','原文','出处','{}',?,?)""",
            (midnight.isoformat(), datetime.now(UTC).isoformat())).lastrowid
    args = dict(timezone=zone.key, minutes=10)
    active = service.handle(tmp_path, "study_batch", "Atlas", **args)
    assert card in active["exam_retest_card_ids"]
    assert not service.handle(tmp_path, "study_batch", "Atlas", exam_reminder=False, **args)["exam_retest_card_ids"]
    with closing(db.connect(tmp_path)) as conn:
        row = conn.execute("SELECT due_at,fsrs_state_json FROM srs_cards WHERE id=?", (card,)).fetchone()
        assert tuple(row) == (midnight.isoformat(), "{}")
