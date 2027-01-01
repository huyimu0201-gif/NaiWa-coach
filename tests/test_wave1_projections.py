"""Regression boundaries for shared course reads and asynchronous publication."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import UTC, datetime
from http.client import HTTPConnection
import json
from threading import Barrier, Thread
from unittest.mock import patch

import pytest

from cram_coach import (
    course_cache, course_compiler, db, graph, indexing, index_scope, mastery, outline, service,
    source_refs, sprint, srs, verification, web,
)
from test_course_scale import COURSE, populate


def draft(conn):
    conn.execute("""INSERT INTO tutor_drafts VALUES(?,1,'',0,'ask',0,'','text',4,1,CURRENT_TIMESTAMP)""",
                 (COURSE,))


def test_unknown_snapshot_fails_before_computing_even_without_a_course(tmp_path):
    with closing(db.connect(tmp_path)) as conn, pytest.raises(KeyError, match="graph.typo"):
        course_cache.snapshot(conn, COURSE, "graph.typo", (), lambda: pytest.fail("unregistered"))


def test_existing_v5_library_upgrades_tokens_and_triggers(tmp_path):
    populate(tmp_path, files=1, pages_per_file=5)
    with closing(db.connect(tmp_path)) as conn, conn:
        # The previous v5 schema already had source_token, so a user_version
        # or single-column check would skip the new revision triggers.
        conn.execute("DROP TABLE course_revisions")
        conn.execute("""CREATE TABLE course_revisions(
            course TEXT PRIMARY KEY, course_rev INTEGER NOT NULL DEFAULT 0,
            token BLOB NOT NULL DEFAULT (randomblob(16)), source_token BLOB, order_token BLOB,
            exposure_token BLOB, study_token BLOB, dashboard_token BLOB)""")
        conn.execute("INSERT INTO course_revisions(course,course_rev) VALUES(?,37)", (COURSE,))
        conn.execute("DROP TRIGGER rev_study_feedback_insert")
        conn.execute("DROP TRIGGER rev_legal_cache_insert")
    db._migrated.pop(tmp_path.resolve())
    with closing(db.connect(tmp_path)) as conn, conn:
        def revision():
            return dict(conn.execute("SELECT * FROM course_revisions").fetchone())

        initial = revision()
        assert initial["course_rev"] == 37 and all(initial.values())
        conn.execute("INSERT INTO study_feedback(course,concept_id,mastery_level) VALUES(?,1,2)", (COURSE,))
        rated = revision()
        conn.execute("INSERT INTO legal_cache VALUES(?,'Law','1',0,'{}')", (COURSE,))
        for old, new in ((initial, rated), (rated, revision())):
            assert {k for k in new if old[k] != new[k]} == {"course_rev", "token", "lesson_token"}
        assert graph.graph(conn, COURSE)["nodes"]


def test_lesson_context_and_resume_do_not_evict_independent_projections(tmp_path):
    populate(tmp_path, files=1, pages_per_file=5)
    with closing(db.connect(tmp_path)) as conn, conn:
        def read():
            return (graph.graph(conn, COURSE), graph.weak_chains(conn, COURSE),
                    srs._radar(conn, COURSE), mastery.progress(conn, COURSE),
                    sprint.overview(conn, {}))

        before = read()
        original = conn.execute("SELECT token FROM course_revisions").fetchone()[0]
        conn.execute("INSERT INTO study_feedback(course,concept_id,mastery_level) VALUES(?,1,2)", (COURSE,))
        conn.execute("INSERT INTO legal_cache VALUES(?,'Law','1',0,'{}')", (COURSE,))
        conn.execute("INSERT INTO study_resume(course,kind,target_id) VALUES(?,'practice',2)", (COURSE,))
        assert conn.execute("SELECT token FROM course_revisions").fetchone()[0] != original
        with patch.object(course_cache, "_put", side_effect=AssertionError("unrelated cache miss")):
            assert read() == before
        assert sprint.dashboard(conn, COURSE)["resume"]["target_id"] == 2


def test_projection_dependencies_follow_evidence_and_variant_edits(tmp_path):
    populate(tmp_path, files=1, pages_per_file=5)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("DELETE FROM attempts")
        assert not graph.weak_chains(conn, COURSE) and not srs._radar(conn, COURSE)["weak_points"]
        assert graph.graph(conn, COURSE)["nodes"][0]["status"] == "unstarted"
        assert sprint.dashboard(conn, COURSE)["red_count"] == 0
        conn.execute("INSERT INTO t0_mastery(course,qid,red_card) VALUES(?,2,1)", (COURSE,))
        assert sprint.overview(conn, {})["courses"][0]["red_count"] == 1
        assert sprint.dashboard(conn, COURSE)["t0_mastery"]["red_card"] == 1
        assert graph.weak_chains(conn, COURSE)[0]["t0_red"] == 1
        assert graph.graph(conn, COURSE)["nodes"][0]["status"] == "weak"
        conn.execute("INSERT INTO attempts(course,qid,score,mistake_tag) VALUES(?,2,0,'calculation')", (COURSE,))
        assert srs._radar(conn, COURSE)["by_tag"] == {"calc_error": 1}
        conn.execute("""INSERT INTO questions(course,page_id,stem,options,parent)
                        VALUES(?,1,'variation','old',2)""", (COURSE,))
        assert mastery.progress(conn, COURSE)["recommendations"][0]["variant"]["options"] == "old"
        conn.execute("UPDATE questions SET options='revised' WHERE parent=2")
        assert mastery.progress(conn, COURSE)["recommendations"][0]["variant"]["options"] == "revised"


def test_activity_does_not_change_course_sources(tmp_path):
    populate(tmp_path, files=1, pages_per_file=10)
    with closing(db.connect(tmp_path)) as conn, conn:
        def keys():
            return {k: course_cache._key(conn, COURSE, k, ()) for k in
                    ("tree", "outline", "logic_canvas", "dashboard", "bank.teaching")}

        revision = index_scope._version(conn, COURSE)
        initial = keys()
        draft(conn)
        conn.execute("UPDATE tutor_drafts SET text=''")
        conn.execute("DELETE FROM tutor_drafts")
        conn.execute("INSERT INTO concept_notes(concept_id,note) VALUES(1,'note')")
        conn.execute("UPDATE questions SET pending_hint=1 WHERE id=1")
        assert keys() == initial
        conn.execute("UPDATE srs_cards SET due_at='2050' WHERE id=1")
        assert {k for k, value in keys().items() if value != initial[k]} == {"dashboard"}
        conn.execute("""INSERT INTO questions(course,page_id,stem,parent)
                        VALUES(?,1,'variation',1)""", (COURSE,))
        assert keys()["tree"] == initial["tree"]
        assert keys()["bank.teaching"] != initial["bank.teaching"]
        assert index_scope._version(conn, COURSE) == revision
        conn.execute("UPDATE questions SET stem='corrected question' WHERE id=1")
        assert index_scope._version(conn, COURSE) != revision
        assert keys()["tree"] != initial["tree"]


def test_today_concurrent_reads_build_one_bank_and_one_schedule(tmp_path):
    populate(tmp_path, files=2, pages_per_file=10)
    actions = ["outline", "study_batch", "dashboard", "tree", "concept", "tutor_thread"]
    start = Barrier(len(actions))

    def read(action):
        start.wait(timeout=10)
        options = {"concept": dict(id=1, metadata_only=True), "tutor_thread": dict(concept_id=1)}
        return service.handle(tmp_path, action, COURSE, **options.get(action, {}))

    with patch.object(verification, "Pool", wraps=verification.Pool) as pool, \
            patch.object(outline, "_nodes", wraps=outline._nodes) as schedule, \
            ThreadPoolExecutor(len(actions)) as executor:
        results = dict(zip(actions, executor.map(read, actions)))
        assert pool.call_count == schedule.call_count == 1
    expected = next(c for c in results["outline"]["concepts"] if c["id"] == 1)
    assert results["concept"]["concept"] == expected
    assert results["tutor_thread"]["progression"]["order"] == [
        c["id"] for chapter in results["tree"]["chapters"]
        for section in chapter["sections"] for c in section["concepts"]
    ]


def test_single_topic_does_not_build_the_full_response(tmp_path):
    populate(tmp_path, files=2, pages_per_file=10)
    with patch.object(outline, "_overview", side_effect=AssertionError), \
            patch.object(indexing, "_tree", side_effect=AssertionError):
        service.handle(tmp_path, "concept", COURSE, id=1, metadata_only=True)
        service.handle(tmp_path, "tutor_thread", COURSE, concept_id=1)


def test_graph_and_canvas_share_evidence_but_due_counts_are_live(tmp_path):
    populate(tmp_path, files=1, pages_per_file=10)
    with patch.object(graph, "_weaknesses", wraps=graph._weaknesses) as evidence:
        full = service.handle(tmp_path, "graph", COURSE)
        canvas = service.handle(tmp_path, "logic_canvas", COURSE)
        assert evidence.call_count == 1
        assert [n["status"] for n in full["nodes"]] == [n["status"] for n in canvas["nodes"]]
        with closing(db.connect(tmp_path)) as conn, conn:
            conn.execute("UPDATE srs_cards SET due_at='2099'")
        assert not any(n["fsrs_due_count"] for n in service.handle(tmp_path, "logic_canvas", COURSE)["nodes"])
        assert evidence.call_count == 2


def test_canvas_skips_unneeded_bodies_and_updates_signals(tmp_path):
    populate(tmp_path, files=1, pages_per_file=20)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("DELETE FROM questions")
    with patch.object(source_refs, "public_body", wraps=source_refs.public_body) as extract:
        first = service.handle(tmp_path, "logic_canvas", COURSE)
        assert all(node["source_ref"] for node in first["nodes"])
        assert extract.call_count <= 2 * len(first["nodes"])
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE pages SET body='Exam outline: counting' WHERE id=5")
        row = conn.execute("SELECT * FROM pages WHERE id=5").fetchone()
        signals = conn.execute("SELECT revision,may_focus FROM page_signals WHERE page_id=5").fetchone()
        assert tuple(signals) == (source_refs.revision(row), 1)
    second = service.handle(tmp_path, "logic_canvas", COURSE)
    assert second["source_revision"] != first["source_revision"]
    assert second["nodes"][0]["exam_weight"] == "core"


@pytest.mark.parametrize("exam", [False, True])
def test_local_publish_rechecks_access_without_collecting_again(tmp_path, exam):
    populate(tmp_path, files=1, pages_per_file=10)
    calls = []

    def progress(stage, current, *_):
        if stage == "publish" and current == 0:
            if exam:
                service.handle(tmp_path, "mock_create", COURSE, mode="closed", count=1)
            else:
                with closing(db.connect(tmp_path)) as other, other:
                    draft(other)
            calls.append(stage)

    with patch.object(course_compiler, "_collect", wraps=course_compiler._collect) as collect:
        if exam:
            with pytest.raises(sprint.ExamLocked):
                service.run_index(tmp_path, COURSE, "index", progress=progress, index_mode="auto")
        else:
            service.run_index(tmp_path, COURSE, "index", progress=progress, index_mode="auto")
        assert calls == ["publish"]
        assert collect.call_count == 1


def test_validators_do_not_encode_again_or_bypass_permissions(tmp_path, monkeypatch):
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 1, 1, 12, tzinfo=UTC).astimezone(tz)

    monkeypatch.setattr(sprint, "datetime", Clock)
    populate(tmp_path, files=2, pages_per_file=20)
    with web.server(tmp_path, 0) as app, closing(HTTPConnection("127.0.0.1", app.server_port, timeout=10)) as client:
        worker = Thread(target=app.serve_forever, daemon=True)
        worker.start()

        def request(action, tag=None):
            headers = {"Content-Type": "application/json", "Accept-Encoding": "gzip"}
            if tag:
                headers["If-None-Match"] = "W/" + tag
            client.request("POST", "/api", json.dumps(dict(action=action, course=COURSE)), headers)
            response = client.getresponse()
            body = response.read()
            if response.status == 304:
                assert not body and response.getheader("Content-Length") is None
            return response.status, response.getheader("ETag")

        try:
            tags = {a: request(a)[1] for a in ("tree", "outline", "dashboard")}
            with closing(db.connect(tmp_path)) as conn, conn:
                draft(conn)
            with patch.object(web.gzip, "compress", side_effect=AssertionError), \
                    patch.object(web.hashlib, "sha256", side_effect=AssertionError):
                for action, tag in tags.items():
                    assert tag and request(action, tag) == (304, tag)
            with closing(db.connect(tmp_path)) as conn, conn:
                conn.execute("UPDATE concepts SET title='changed' WHERE id=1")
            assert request("tree", tags["tree"])[0] == 200
            service.handle(tmp_path, "mock_create", COURSE, count=1, mode="closed")
            assert request("outline", tags["outline"])[0] == 423
            assert request("dashboard", tags["dashboard"])[0] == 200
        finally:
            app.shutdown()
            worker.join(timeout=5)
