"""A canvas never grants permission to send answers or to edit study state."""

from contextlib import closing
from http.client import HTTPConnection
import json
import os
from threading import Event, Thread

import pytest

from cram_coach import db as storage, logic_canvas, providers, service, source_refs, sprint, web
from cram_coach.db import connect


@pytest.fixture
def library(tmp_path, monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_REASONING_MODEL", "teacher-a")
    for name in ("A", "B"):
        service.handle(tmp_path, "setup", name)
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO files(course,path) VALUES('A','PRIVATE_FOLDER/讲义.pdf')")
        for i, (chapter, title, body, stars, parents) in enumerate((
            ("运动", "速度", "速度是描述物体运动快慢和方向的物理量。\n【演讲者备注】\n答案：PRIVATE_SPEAKER", 2, "[]"),
            ("动力", "加速度", "考试重点：加速度是速度的变化率。\nAnswer: PRIVATE_INLINE", 1, "[1]"),
            ("动力", "摩擦", "摩擦力与相对运动或相对运动趋势有关。", 1, "[]"),
            ("动力", "弹性", "弹簧伸长量与所受拉力的关系。", 1, "[]"),
        ), 1):
            db.execute("""INSERT INTO concepts(course,chapter,title,stars,prereqs)
                          VALUES('A',?,?,?,?)""", (chapter, title, stars, parents))
            db.execute("""INSERT INTO pages(course,file_id,num,title,body,filename,anchor)
                          VALUES('A',1,?,?,?,'讲义.pdf',?)""", (i, title, body, title))
            db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (i, i))
        db.execute("INSERT INTO concepts(course,chapter,title) VALUES('B','其他','PRIVATE_OTHER')")
        db.execute("INSERT INTO concepts(course,chapter,title,active) VALUES('A','旧章','PRIVATE_OLD',0)")
        db.execute("INSERT INTO concept_notes(concept_id,note) VALUES(1,'PRIVATE_NOTE')")
        db.execute("INSERT INTO private_page_text VALUES(1,'PRIVATE_ORIGINAL')")
        db.execute("""INSERT INTO questions(course,page_id,stem,answer,analysis)
                      VALUES('A',4,'如何求弹簧伸长量？','PRIVATE_KEY','PRIVATE_ANALYSIS')""")
    return tmp_path


def read(data):
    return service.handle(data, "logic_canvas", "A")


def request(data):
    return dict(task="logic_canvas_generate", course="A",
                route_token=service.handle(data, "settings")["reasoning_route_token"])


def answer():
    node = dict(id=1, exam_weight="core", weight_reason="跨章基础", logic_summary="先分清方向与大小。",
                title="FAKE", status="mastered", source_ref={"page_id": 999}, cluster_id="FAKE")
    edge = dict(source=1, target=3, relation="apply", cross_chapter=False,
                label="应用", rationale="判断摩擦力时需要考虑相对运动方向。")
    return json.dumps(dict(
        nodes=[dict(node, id=True), node, dict(node, exam_weight="context"), dict(node, id=5),
               dict(node, id=6), dict(node, id=3, exam_weight="bad"), dict(node, id=2, logic_summary="<svg>")],
        edges=[edge, edge, dict(edge, target=1), dict(edge, target=5), dict(edge, target=6),
               dict(edge, target=4, relation="unknown"), dict(edge, source=True, target=2)],
    ), ensure_ascii=False)


def lock(db):
    db.execute("""INSERT INTO mock_exams(course,title,duration_min,total_points,started_at,mode)
                  VALUES('A','closed',60,100,'2030-01-01T12:00:00+00:00','closed')""")


def test_fallback_is_local_deterministic_and_uses_current_graph(library, monkeypatch):
    monkeypatch.setattr(providers, "run", lambda *a, **k: pytest.fail("unexpected AI"))
    local = read(library)
    assert local == read(library)
    assert local["mode"] == "fallback" and local["exam_focus_detected"] and not local["stale"]
    assert [c["title"] for c in local["clusters"]] == ["运动", "动力"]
    assert {n["exam_weight"] for n in local["nodes"]} == {"core", "key", "context"}
    assert local["nodes"][1]["exam_weight"] == "core"
    assert local["edges"][0]["relation"] == "prereq" and local["edges"][0]["cross_chapter"]
    assert "PRIVATE" not in str(local)
    with closing(connect(library)) as db:
        for node in local["nodes"][:3]:
            assert source_refs.resolve(db, "A", node["source_ref"])["verified"]
    assert read(library)["scope_id"] != service.handle(library, "logic_canvas", "B")["scope_id"]
    for flag in ("offline", "local_only"):
        assert service.model(library, **request(library), **{flag: True})["mode"] == "fallback"


def test_generation_uses_public_material_then_revalidates_live_state_and_sources(library, monkeypatch):
    calls = []

    def run(data, task, payload, cancel, **options):
        assert task == logic_canvas.TASK and options["bypass_cache"]
        assert options["expected_route"]["model"] == "teacher-a"
        assert "PRIVATE" not in str(payload) and "速度" in str(payload)
        calls.append(payload)
        return dict(provider="local", text=answer())

    monkeypatch.setattr(providers, "run", run)
    original = read(library)
    result = service.model(library, **request(library))
    assert result["mode"] == "ai" and "FAKE" not in str(result)
    assert [n["id"] for n in result["nodes"]] == [1, 2, 3, 4]
    assert result["nodes"][0]["exam_weight"] == "core"
    assert result["nodes"][1:] == original["nodes"][1:]
    assert result["nodes"][0]["source_ref"] == original["nodes"][0]["source_ref"]
    assert [(e["source"], e["target"]) for e in result["edges"] if e["cross_chapter"]] == [(1, 2), (1, 3)]
    assert len(result["edges"]) == len(original["edges"]) + 1
    assert service.model(library, **request(library))["generated_at"] == result["generated_at"]
    assert len(calls) == 1
    with closing(connect(library)) as db, db:
        db.execute("UPDATE concepts SET mastery_level=1 WHERE id=1")
        payload = db.execute("SELECT payload FROM logic_canvas_cache").fetchone()[0]
        assert "source_ref" not in payload and "FAKE" not in payload and "PRIVATE" not in payload
    fresh = read(library)
    assert fresh["source_revision"] == result["source_revision"] and fresh["mode"] == "ai"
    assert fresh["nodes"][0]["status"] == "weak" and fresh["nodes"][0]["mastery_level"] == 1
    service.model(library, **request(library), force=True)
    assert calls == [calls[0], calls[0]]
    with closing(connect(library)) as db, db:
        db.execute("UPDATE pages SET body='速度有方向，速率没有方向。' WHERE id=1")
    stale = read(library)
    assert stale["source_revision"] != result["source_revision"] and stale["stale"]
    assert stale["mode"] == "fallback" and "跨章基础" not in str(stale)
    assert stale["nodes"][0]["source_ref"] != original["nodes"][0]["source_ref"]
    service.model(library, **request(library))
    assert read(library)["mode"] == "ai" and not read(library)["stale"]
    assert len(calls) == 3


def test_symmetric_link_updates_the_same_offline_edge_on_generate_and_reload(library, monkeypatch):
    original = read(library)
    link = next(e for e in original["edges"] if (e["source"], e["target"]) == (3, 4))
    assert link["relation"] == "system"
    reverse = dict(source=4, target=3, relation="system", label="同类力", rationale="都需要分析接触条件。")
    reply = json.dumps(dict(edges=[reverse, reverse]))
    monkeypatch.setattr(providers, "run", lambda *a, **kw: dict(provider="local", text=reply))
    for result in (service.model(library, **request(library)), read(library)):
        assert result["mode"] == "ai"
        assert [e["id"] for e in result["edges"]] == [e["id"] for e in original["edges"]]
        assert next(e for e in result["edges"] if e["id"] == link["id"])["label"] == "同类力"


def test_transport_rechecks_approved_destination(library, monkeypatch):
    req = request(library)
    monkeypatch.setattr(providers, "_complete", lambda *a, **k: pytest.fail("unapproved transport"))
    for token in (None, "stale"):
        with pytest.raises(providers.RouteChanged):
            service.model(library, **dict(req, route_token=token))
    for field in ("scope_id", "source_revision"):
        with pytest.raises(ValueError, match="source changed"):
            service.model(library, **req, **{field: "obsolete"})
    run = providers.run

    def switch(*args, **kwargs):
        monkeypatch.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:11998")
        return run(*args, **kwargs)

    monkeypatch.setattr(providers, "run", switch)
    with pytest.raises(providers.RouteChanged):
        service.model(library, **req)
    assert read(library)["mode"] == "fallback"


@pytest.mark.parametrize("change", ["lock", "revision", "cancel"])
def test_pending_response_cannot_publish_after_change(library, monkeypatch, change):
    entered, release = Event(), Event()

    def delayed(*args, **kwargs):
        entered.set()
        assert release.wait(8)
        return dict(provider="local", text=answer())

    monkeypatch.setattr(providers, "run", delayed)
    jobs = web.Jobs(library)
    params = dict(request(library), operation_id="logic-canvas-race")
    key = jobs.start(params)["job"]
    try:
        assert entered.wait(5)
        assert jobs.start(params)["job"] == key
        with pytest.raises(web.JobsBusy):
            jobs.start(dict(params, operation_id="logic-canvas-second", force=True))
        active, = jobs.active(dict(task=params["task"], course="A"))["jobs"]
        assert active["job"] == key and active["operation_id"] == params["operation_id"]
        assert not jobs.active(dict(params, course="B"))["jobs"]
        if change == "cancel":
            assert jobs.poll(None, True, operation_id=params["operation_id"])["state"] == "cancel_requested"
        else:
            with closing(connect(library)) as db, db:
                if change == "lock":
                    lock(db)
                else:
                    db.execute("UPDATE concepts SET title='新定义' WHERE id=1")
    finally:
        release.set()
    with jobs.lock:
        job = jobs.table[key]
        assert jobs.lock.wait_for(lambda: job.result is not None, 5)
        if change == "cancel":
            assert job.phase == "cancelled"
        elif change == "lock":
            assert job.result["error"] == "exam_locked"
        else:
            assert job.result["code"] == "stale_check"
    with closing(connect(library)) as db:
        assert db.execute("SELECT count(*) FROM logic_canvas_cache").fetchone()[0] == 0


def test_http_start_sse_poll_and_guard(library, monkeypatch):
    sent = []

    def complete(self, prompt, cancel, on_delta):
        sent.append(prompt)
        return answer()

    monkeypatch.setattr(providers.LocalProvider, "complete", complete)
    with web.server(library, 0) as server:
        thread = Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()

        def post(action, status=200, **params):
            with closing(HTTPConnection(*server.server_address, timeout=6)) as conn:
                conn.request("POST", "/api", json.dumps(dict(params, action=action, course="A")),
                             {"Content-Type": "application/json"})
                reply = conn.getresponse()
                result = json.load(reply)
                assert reply.status == status, result
                return result

        try:
            assert post("logic_canvas")["mode"] == "fallback" and not sent
            params = request(library)
            post("start", 400, **params)
            params.update(operation_id="http-canvas-generate")
            assert post("start", 409, **dict(params, route_token="wrong"))["error"] == "route_changed"
            key = post("start", **params)["job"]
            with closing(HTTPConnection(*server.server_address, timeout=6)) as conn:
                conn.request("GET", f"/events/{key}?format=sse")
                stream = conn.getresponse().read().decode()
            assert "event: done" in stream and "event: delta" not in stream and "FAKE" not in stream
            final = post("poll", operation_id=params["operation_id"])
            assert final["state"] == "completed" and final["result"]["mode"] == "ai"
            assert post("logic_canvas")["generated_at"] == final["result"]["generated_at"]
            assert len(sent) == 1 and "PRIVATE" not in sent[0]
            with closing(connect(library)) as db, db:
                lock(db)
            assert post("start", 423, **params)["error"] == "exam_locked"
            assert post("logic_canvas", 423)["error"] == "exam_locked"
            assert post("poll", 423, job=key)["error"] == "exam_locked"
            with pytest.raises(sprint.ExamLocked):
                service.model(library, **request(library))
        finally:
            server.shutdown()
            thread.join(2)


@pytest.mark.parametrize("response", [dict(text="junk"), dict(text=answer(), partial=True),
                                      dict(text='{"nodes":[{"id":999}]}')])
def test_rejects_invalid_or_partial_responses(library, monkeypatch, response):
    monkeypatch.setattr(providers, "run", lambda *a, **k: dict(response, provider="local"))
    result = service.model(library, **request(library))
    assert result["mode"] == "fallback" and result["warning"]
    assert read(library)["mode"] == "fallback"


def test_additive_migration_and_cache_lifecycle(library, monkeypatch):
    before = read(library)
    with closing(connect(library)) as db, db:
        db.execute("DROP TABLE logic_canvas_cache")
    storage._migrated.pop(library.resolve(), None)
    with closing(connect(library)) as db:
        assert [r["name"] for r in db.execute("PRAGMA table_info(logic_canvas_cache)") if r["pk"]] == [
            "course", "scope_id", "source_revision",
        ]
    monkeypatch.setattr(providers, "run", lambda *a, **k: dict(provider="local", text=answer()))
    ai = service.model(library, **request(library))
    assert ai["mode"] == "ai" and ai["scope_id"] == before["scope_id"]
    monkeypatch.setattr(providers, "run", lambda *a, **k: dict(provider="local", text="bad"))
    failed = service.model(library, **request(library), force=True)
    assert failed["warning"] and failed["generated_at"] == ai["generated_at"]
    service.handle(library, "course_rename", "A", new_name="C")
    migrated = service.handle(library, "logic_canvas", "C")
    assert migrated["mode"] == "ai" and migrated["scope_id"] == ai["scope_id"]
    service.handle(library, "course_delete", "C", confirm="C")
    with closing(connect(library)) as db:
        assert not db.execute("SELECT 1 FROM logic_canvas_cache").fetchone()


def test_standalone_focus_page_and_sealed_paper(library):
    with closing(connect(library)) as db, db:
        db.execute("UPDATE pages SET body='期末考点：弹性、加速度。' WHERE id=2")
        db.execute("UPDATE pages SET body='PRIVATE_PAPER' WHERE id=3")
        db.execute("INSERT INTO paper_sealed VALUES(3,1)")
    canvas = read(library)
    assert {n["id"] for n in canvas["nodes"] if n["exam_weight"] == "core"} == {2, 4}
    assert canvas["nodes"][2]["source_ref"] is None
    assert "PRIVATE" not in str(logic_canvas._material(canvas, 12000))


def test_real_demo_anchors_reopen_without_exercise_keys(tmp_path):
    service.handle(tmp_path, "demo")
    canvas = service.handle(tmp_path, "logic_canvas", "Orbit")
    with closing(connect(tmp_path)) as db:
        for node in canvas["nodes"]:
            ref = source_refs.resolve(db, "Orbit", node["source_ref"])
            assert ref["span"]["field"] == "anchor" and ref["quote"] == node["title"]
    payload = logic_canvas._material(canvas, 12000)
    assert len(payload["nodes"]) == len(canvas["nodes"])
    assert "缎带" not in str(payload) and "单位格" not in str(payload)


def test_legacy_markdown_keys_do_not_enter_source_or_prompt(library):
    for hidden in ("Answer Key: PRIVATE", "**Answer**: PRIVATE", "**答案**：PRIVATE",
                   "答案&#58; PRIVATE", "答案为PRIVATE", "答\u200b案：PRIVATE", "<b>Solution</b>: PRIVATE",
                   "解析 | PRIVATE", "Answer — PRIVATE"):
        with closing(connect(library)) as db, db:
            db.execute("UPDATE pages SET body=? WHERE id=1", ("速度是矢量 " + hidden,))
        canvas = read(library)
        assert "PRIVATE" not in str(canvas)
        canvas["nodes"][0]["source_ref"] = {"quote": "速度是矢量 " + hidden}
        assert "PRIVATE" not in str(logic_canvas._material(canvas, 12000))
