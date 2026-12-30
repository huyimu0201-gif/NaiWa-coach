"""Regression tests for confirmed outbound scope, identity and checkpoint reuse."""

from contextlib import closing
import json
from threading import Event

import pytest

from cram_coach import ai_index, course_compiler, index_scope, live_tutor, providers, service
from cram_coach.db import connect


def prepare(tmp_path, monkeypatch, *, bank=True):
    data, source = tmp_path / "data", tmp_path / "source"
    source.mkdir()
    (source / "private.md").write_text(
        "Anchor: Area\nWhich figure covers the unit square?"
        + ("\nQ: Select the rectangle\nA. Circle\nB. Square\n答案：SECRET" if bank else ""),
        encoding="utf8",
    )
    if bank:
        (source / "progress.md").write_text("Private progress notes", encoding="utf8")
    service.handle(data, "ingest", "Scope", path=source, include_meta=True, index_mode="directory")
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_INDEX_MODEL", "model-a")
    monkeypatch.setenv("NAIWA_COACH_CONTEXT_LIMIT", "16000")
    return data


def preview(data, force=False):
    return service.handle(data, "index_preview", "Scope", force_recompute=force)


def publish(data, approved, **args):
    return service.handle(data, "index", "Scope", index_mode="ai", preview_token=approved["preview_token"],
                          **({"force_recompute": approved["force_recompute"]} | args))["index"]


def respond(payload):
    topic = dict(title="Measurement", chapter="Geometry", stars=3, prereqs=[])
    ids = [r["id"] for r in payload["pages"]]
    if payload.get("protocol") == "course-v1":
        obj = dict(concepts=[topic]) if payload["stage"] == "map" else dict(assign=[[i, 1] for i in ids])
    else:
        obj = dict(concepts=[dict(topic, pages=ids)])
    return dict(provider="local", text=json.dumps(obj))


def test_index_preview_matches_outbound_builder_and_rejects_expansion(tmp_path, monkeypatch):
    data = prepare(tmp_path, monkeypatch)
    requests = []

    def run(data, task, payload, *a, **kw):
        assert task == "index"
        requests.append(payload)
        return respond(payload)

    monkeypatch.setattr(providers, "run", run)
    approved = preview(data)
    assert not requests
    assert approved["provider"] == "local" and approved["model"] == "model-a"
    assert approved["question_count"] == 1
    assert {"pages[].text", "pages[].q", "terms", "catalog"} <= set(approved["fields"])
    with closing(connect(data)) as db:
        units = list(course_compiler._collect(db, "Scope", Event()).units.values())
    expected = course_compiler._plan_request(units, 16000)
    assert approved["samples"] == [x["text"] for x in expected["pages"][:3]]
    assert "Select the rectangle" in str(expected) and "Circle" in str(expected)
    assert "SECRET" not in str(expected) and "private.md" not in str(expected)
    with pytest.raises(ValueError):
        publish(data, approved, recognize_scans=True)
    with pytest.raises(index_scope.Changed):
        publish(data, approved, force_recompute=True)
    with monkeypatch.context() as patch:
        batches = course_compiler._batches

        def expand(units, topics, budget, assignments):
            for batch in batches(units, topics, budget, assignments):
                if topics:
                    batch["pages"][0]["analysis"] = "not approved"
                yield batch

        patch.setattr(course_compiler, "_batches", expand)
        with pytest.raises(index_scope.Changed):
            publish(data, approved)
        assert requests == [expected]
        requests.clear()
    assert not requests
    assert publish(data, preview(data, force=True))["published"]
    assert requests[0] == expected and len(requests) == 2
    assert "SECRET" not in str(requests)


@pytest.mark.parametrize("bank", [False, True])
def test_reoutline_checkpoint_reuse_binds_model_prompt_pages_and_force(tmp_path, monkeypatch, bank):
    data = prepare(tmp_path, monkeypatch, bank=bank)
    requests = []

    def run(data, task, payload, *a, **kw):
        requests.append(payload)
        return respond(payload)

    monkeypatch.setattr(providers, "run", run)

    def build(force=False):
        requests.clear()
        approval = preview(data, force)
        result = publish(data, approval)
        assert result["published"] == (approval["scope"] != "empty")
        return [p["stage"] for p in requests]

    assert build() == ["map", "reduce"]
    assert build() == []
    saved = preview(data)
    monkeypatch.setenv("NAIWA_COACH_INDEX_MODEL", "model-b")
    with pytest.raises(index_scope.Changed):
        publish(data, saved)
    assert not requests
    # A cache miss no longer grants consent to resubmit previously published material.
    assert build() == []
    assert build(force=True) == ["map", "reduce"]
    saved = preview(data, force=True)
    if bank:
        monkeypatch.setattr(course_compiler, "PLAN", course_compiler.PLAN + " updated")
    else:
        monkeypatch.setattr(ai_index, "MAP", ai_index.MAP + " updated")
    with pytest.raises(index_scope.Changed):
        publish(data, saved)
    assert build() == []
    assert build(force=True) == ["map", "reduce"]
    saved = preview(data)
    with closing(connect(data)) as db, db:
        db.execute("UPDATE pages SET body=body || ' ' WHERE course='Scope'")
    with pytest.raises(index_scope.Changed):
        publish(data, saved)
    assert build() == []
    assert build(force=True) == ["map", "reduce"]
    monkeypatch.setattr(index_scope, "PARSER_VERSION", index_scope.PARSER_VERSION + 1)
    assert build() == []
    assert build(force=True) == ["map", "reduce"]
    if bank:
        saved = preview(data)
        with closing(connect(data)) as db, db:
            db.execute("UPDATE source_roots SET include_meta=0")
        with pytest.raises(index_scope.Changed):
            publish(data, saved)
        assert build() == []
        assert build(force=True) == ["map", "reduce"]
        assert "Private progress notes" not in str(requests)


def test_index_rechecks_destination_before_each_send_and_offline_never_sends(tmp_path, monkeypatch):
    data = prepare(tmp_path, monkeypatch)
    requests = []

    def run(data, task, payload, *a, **kw):
        requests.append(payload)
        monkeypatch.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:11556")
        return respond(payload)

    monkeypatch.setattr(providers, "run", run)
    service.handle(data, "index", "Scope", index_mode="ai", offline=True, recognize_scans=True)
    assert not requests
    with pytest.raises(index_scope.Changed):
        publish(data, preview(data))
    assert [p["stage"] for p in requests] == ["map"]
    assert not any(x["title"] == "Measurement" for x in service.handle(data, "outline", "Scope")["concepts"])


def test_teacher_confirmation_binds_actual_reasoning_transport(tmp_path, monkeypatch):
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_REASONING_MODEL", "teacher-a")
    monkeypatch.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:11999")
    settings = service.handle(tmp_path, "settings")
    assert settings["reasoning_effective_model"] == "teacher-a"
    assert settings["reasoning_destination"] == "http://127.0.0.1:11999"
    token = settings["reasoning_route_token"]
    monkeypatch.setattr(providers, "_complete", lambda *a, **k: pytest.fail("unexpected transport"))
    with providers.confirmed_tutor_route(tmp_path, token):
        monkeypatch.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:11998")
        with pytest.raises(providers.RouteChanged):
            providers.run(tmp_path, "tutor_live", {"message": "private"}, Event())
    with pytest.raises(providers.RouteChanged):
        live_tutor.dispatch(None, tmp_path, "Scope", {"route_token": token}, Event(), None, False)
