"""The two print views share only source-validated, explicitly approved generations."""

from contextlib import closing
from http.client import HTTPConnection
import json
import os
from threading import Event, Thread

import pytest

from cram_coach import content_hygiene, providers, service, source_refs, web
from cram_coach.db import connect


@pytest.fixture
def library(tmp_path, monkeypatch):
    for name in tuple(os.environ):
        if name.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_REASONING_MODEL", "tutor-local")
    service.handle(tmp_path, "setup", "A")
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO files(course,path) VALUES('A','private/讲义.pdf')")
        for n, (chapter, topic, body) in enumerate([
            ("几何", "面积", "矩形面积是长与宽的乘积。\nS = a × b"),
            ("力学", "速度", "速度包含方向，速率只表示大小。"),
            ("力学", "加速度", "加速度描述速度的变化率。"),
        ], 1):
            db.execute("""INSERT INTO concepts(course,chapter,title,stars)
                          VALUES('A',?,?,?)""", (chapter, topic, n))
            db.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                          VALUES('A',1,'讲义.pdf',?,?,?,?)""", (n + 6, topic, body, topic))
            db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (n, n))
        db.execute("""INSERT INTO questions(course,page_id,stem,answer)
                      VALUES('A',2,'速度是矢量吗？','PRIVATE ANSWER')""")
    return tmp_path


def preview(data, **kw):
    return service.handle(data, "cheatsheet_preview", "A", **kw)


def answer(*items):
    return dict(provider="local", text="⚠️ " + json.dumps(dict(items=items), ensure_ascii=False))


AREA = dict(
    page_id=1, priority=95, topic="矩形面积", triggers=["长和宽", "铺砖"], quote="矩形面积是长与宽的乘积。",
    concept="先量长和宽", rule="长度单位要相同", formula="S = a × b",
    contrast="周长用长度单位", essay="定义 → 代入 → 写平方单位", location="看矩形面积公式的推导",
)
SPEED = dict(
    page_id=2, priority=75, topic="速度", triggers=["方向"], quote="速度包含方向，速率只表示大小。",
    contrast="速度有方向", location="看速度和速率的区别",
)


@pytest.mark.parametrize("kind", ["setting", "filename", "heading"])
def test_explicit_points_bind_both_views_and_cache(library, monkeypatch, kind):
    with closing(connect(library)) as db, db:
        if kind == "setting":
            db.execute("UPDATE courses SET focus='矩形面积'")
        elif kind == "filename":
            db.execute("INSERT INTO files(course,path) VALUES('A','期末考点.md')")
            db.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                          VALUES('A',2,'期末考点.md',1,'考试提纲','矩形面积','')""")
        else:
            db.execute("UPDATE pages SET body=body||char(10)||'高频题型：矩形面积' WHERE id=1")
    calls = []

    def run(data, task, material, cancel, **kw):
        assert task == "cheatsheet" and kw["bypass_cache"]
        assert kw["expected_route"]["model"] == "tutor-local"
        calls.append(material)
        return answer(AREA)

    monkeypatch.setattr(providers, "run", run)
    first = service.handle(library, "cheatsheet", "A")
    assert first["provider"] == "offline" and first["preview_required"]
    approved = preview(library)
    assert not calls and approved["available"] and approved["basis"] == "explicit"
    assert "矩形面积" in approved["material"]["exam_points"]
    assert "速度" not in str(approved) and "private" not in str(approved)
    result = service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"], mode="closed")
    assert calls == [approved["material"]] and result["provider"] == "local"
    assert not result["cache_hit"] and not result["preview_required"]
    assert all(AREA[k] in result["content"] for k in ("concept", "rule", "formula", "contrast", "essay"))
    assert "速度" not in result["content"]
    with closing(connect(library)) as db, db:
        assert source_refs.resolve(db, "A", result["items"][0]["source"])["quote"] == AREA["quote"]
        db.execute("UPDATE concepts SET mastery=2 WHERE id=1")
    opened = service.handle(library, "cheatsheet", "A", mode="open", format="html")
    assert opened["cache_hit"] and len(calls) == 1 and opened["items"] == result["items"]
    assert "长和宽 / 铺砖 → (讲义.pdf p.7) → 看矩形面积公式的推导" in opened["content"]
    assert "速度" not in opened["content"]
    refresh = preview(library, regenerate=True)
    service.model(library, "cheatsheet", "A", preview_token=refresh["preview_token"], regenerate=True)
    assert len(calls) == 2


def test_infer_priority_from_lecture_and_bank(library, monkeypatch):
    approval = preview(library)
    assert approval["basis"] == "inferred" and not approval["material"]["exam_points"]
    row = next(r for r in approval["material"]["pages"] if r["page_id"] == 2)
    assert row["counts"] == {"lecture_pages": 2, "practice_count": 1}
    assert "PRIVATE ANSWER" not in str(approval)
    monkeypatch.setattr(providers, "run", lambda *a, **kw: answer(SPEED, AREA, AREA))
    result = service.handle(library, "cheatsheet", "A", preview_token=approval["preview_token"])
    assert [i["priority"] for i in result["items"]] == [95, 75]
    assert result["basis"] == "inferred"
    with closing(connect(library)) as db, db:
        db.execute("UPDATE pages SET body=body||'新版本' WHERE id=3")
    assert preview(library)["source_revision"] != approval["source_revision"]
    assert not service.handle(library, "cheatsheet", "A")["cache_hit"]


def test_preview_rejects_changed_scope_and_transport(library, monkeypatch):
    approved = preview(library)
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("unconfirmed call"))
    for args in (dict(regenerate=True), dict(lang="en"), dict(offline=True)):
        with pytest.raises(providers.RouteChanged):
            service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"], **args)
    with monkeypatch.context() as edit:
        edit.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:9988/v1")
        with pytest.raises(providers.RouteChanged):
            service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"])
    with closing(connect(library)) as db, db:
        db.execute("UPDATE pages SET body=body||'修订' WHERE id=1")
    with pytest.raises(providers.RouteChanged):
        service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"])


@pytest.mark.parametrize("failure", ["partial", "invented", "unrelated", "unavailable", "cancelled", "edited"])
def test_unvalidated_results_never_publish(library, monkeypatch, failure):
    with closing(connect(library)) as db, db:
        db.execute("UPDATE courses SET focus='矩形面积'")
    approved = preview(library)
    stop = Event()

    def run(*args, **kwargs):
        if failure == "cancelled":
            stop.set()
        if failure == "edited":
            with closing(connect(library)) as db, db:
                db.execute("UPDATE pages SET body='新资料' WHERE id=1")
        return {
            "partial": dict(answer(AREA), partial=True),
            "invented": answer(dict(AREA, quote="原页没有的内容")),
            "unrelated": answer(dict(AREA, topic="加速度")),
            "unavailable": dict(provider="offline", text="PRIVATE PROMPT"),
        }.get(failure, answer(AREA))

    monkeypatch.setattr(providers, "run", run)
    if failure in ("cancelled", "edited"):
        with pytest.raises(ValueError):
            service.model(library, "cheatsheet", "A", cancel=stop, preview_token=approved["preview_token"])
    else:
        result = service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"])
        assert result["provider"] == "offline" and result["warning"] and "PRIVATE" not in str(result)
    assert not preview(library)["cache_hit"]


def test_local_print_sanitizes_all_projections(library, monkeypatch):
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "offline")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("offline"))
    with closing(connect(library)) as db, db:
        db.execute("""UPDATE pages SET title='**面积**',anchor='**面积**',
                      body='[矩形面积](https://example.com/?x=9&amp;wfr=spider) 是长宽乘积。'
                      ||char(10)||'**S = a × b** &amp;wfr=spider'
                      ||char(10)||'![](https://example.com/a.jpg)'""")
        db.execute("UPDATE concepts SET title='**面积**', chapter='### 几何 **'")
    for mode in ("open", "closed"):
        result = service.handle(library, "cheatsheet", "A", mode=mode)
        assert result["provider"] == "offline" and not result["preview_required"]
        assert not any(s in str(result) for s in ("example.com", "spider", "**", "&amp;", "![]", "###"))
        assert result["content"].count("## 几何") == 1
        assert result["content"].count("S = a × b") == 1
        assert result["content"].count("是长宽乘积") == 1
        assert len(result["items"]) == 1
        with closing(connect(library)) as db:
            original = source_refs.resolve(db, "A", result["items"][0]["source"])
        assert original["verified"] and "https://example.com" in original["quote"]


def test_focus_preference_and_math_do_not_change_the_source(library, monkeypatch):
    for expression in ("-2x = 6", "> 0", "x**-2"):
        assert content_hygiene.sheet_text(expression) == expression.replace("**", "^")
    with closing(connect(library)) as db, db:
        db.execute("UPDATE courses SET focus='先讲边界'")
        db.execute("UPDATE pages SET body=body||char(10)||'-2x = 6' WHERE id=1")
    approved = preview(library)
    assert approved["basis"] == "inferred" and "先讲边界" not in str(approved)
    monkeypatch.setattr(providers, "run", lambda *a, **kw: answer(dict(AREA, formula="2x = 6")))
    result = service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"])
    assert result["provider"] == "offline" and "-2x = 6" in result["content"]


def test_same_page_is_not_evidence_for_an_unrelated_focus(library, monkeypatch):
    with closing(connect(library)) as db, db:
        db.execute("UPDATE pages SET body='期末考点：矩形面积。速度是矢量。' WHERE id=1")
    approved = preview(library)
    wrong = dict(SPEED, topic=AREA["topic"], page_id=1, quote="速度是矢量。")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: answer(wrong))
    result = service.model(library, "cheatsheet", "A", preview_token=approved["preview_token"])
    assert result["provider"] == "offline" and not preview(library)["cache_hit"]


def test_http_preview_job_and_material_on_wire(library, monkeypatch):
    sent = []

    def complete(self, prompt, cancel, on_delta):
        sent.append(json.loads(prompt.split("<<<MATERIAL ", 1)[1].split("\n", 2)[1]))
        return answer(AREA)["text"].removeprefix("⚠️ ")

    monkeypatch.setattr(providers.LocalProvider, "complete", complete)
    with web.server(library, 0) as server:
        thread = Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()

        def post(status=200, **args):
            with closing(HTTPConnection(*server.server_address, timeout=6)) as conn:
                conn.request("POST", "/api", json.dumps(dict(course="A", **args)),
                             {"Content-Type": "application/json"})
                reply = conn.getresponse()
                result = json.load(reply)
                assert reply.status == status, result
                return result

        try:
            request = dict(action="start", task="cheatsheet", operation_id="approved-sheet-1")
            assert post(409, **request)["error"] == "cheatsheet_preview_required"
            assert post(409, action="cheatsheet", preview_token="stale")["error"] == "cheatsheet_preview_required"
            approved = post(action="cheatsheet_preview")
            assert not sent
            key = post(**request, preview_token=approved["preview_token"])["job"]
            with server.jobs.lock:
                assert server.jobs.lock.wait_for(lambda: server.jobs.table[key].result is not None, 5)
            result = post(action="poll", job=key)["result"]
            assert result["provider"] == "local" and "矩形面积" in result["content"]
            assert post(action="cheatsheet", mode="open")["cache_hit"]
            assert sent == [approved["material"]]
        finally:
            server.shutdown()
            thread.join(2)
