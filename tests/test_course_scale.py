"""Loopback-scale acceptance: python -m pytest -q -s tests/test_course_scale.py"""

from contextlib import closing
from datetime import UTC, datetime, timedelta
from http.client import HTTPConnection
import json
from math import ceil
from threading import Thread
from time import perf_counter_ns

import pytest

from cram_coach import (
    db,
    graph,
    learn,
    live_tutor,
    mastery,
    outline,
    service,
    sprint,
    srs,
    web,
)


COURSE = "Synthetic"
SECRET = "not-in-list-responses"


def populate(data, files=20, pages_per_file=50):
    """20 files, 1,000 pages, 2,000 original exercises, 200 topics and due cards."""
    with closing(db.connect(data)) as conn, conn:
        conn.execute("INSERT INTO courses(name) VALUES(?)", (COURSE,))
        for i in range(files):
            path = f"lecture-{i:03}.md"
            fid = conn.execute(
                "INSERT INTO files(course,path) VALUES(?,?)", (COURSE, path)
            ).lastrowid
            conn.execute(
                "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(?,?,?,'rule')",
                (fid, COURSE, f"T{i % 3}"),
            )
            for j in range(pages_per_file):
                if not j % 5:
                    title = f"Counting groups {i}.{j // 5}"
                    cid = conn.execute(
                        """INSERT INTO concepts(course,chapter,title,section,stars)
                           VALUES(?,?,?,?,?)""",
                        (COURSE, f"Chapter {i}", title, f"Unit {j // 10}", 1 + j % 3),
                    ).lastrowid
                pid = conn.execute(
                    """INSERT INTO pages(course,file_id,filename,num,title,body,ocr,anchor)
                       VALUES(?,?,?,?,?,?,0,?)""",
                    (
                        COURSE,
                        fid,
                        path,
                        j + 1,
                        title,
                        "When counting two disjoint groups, add their sizes. " * 20
                        + SECRET,
                        title,
                    ),
                ).lastrowid
                conn.execute("INSERT INTO concept_pages VALUES(?,?,?)", (cid, pid, j))
                for n in (2 * pid - 1, 2 * pid):
                    qid = conn.execute(
                        """INSERT INTO questions(course,page_id,stem,answer,analysis,concept_id)
                           VALUES(?,?,?,?,?,?)""",
                        (COURSE, pid, f"Calculate {n} + 3.", str(n + 3), SECRET, cid),
                    ).lastrowid
                if not j % 5:
                    conn.execute(
                        """INSERT INTO attempts(course,qid,response,score,mistake_tag)
                           VALUES(?,?,?,0,'misread')""",
                        (COURSE, qid, SECRET),
                    )
                    conn.execute(
                        """INSERT INTO srs_cards(course,concept_id,question_id,card_type,
                           front,back,source_ref,fsrs_state_json,due_at,created_at)
                           VALUES(?,?,?,'question','prompt',?,'page','{}','2020','2020')""",
                        (COURSE, cid, qid, SECRET),
                    )


def _post(client, action):
    body = {"action": action, "timezone": "UTC"}
    if action != "overview":
        body["course"] = COURSE
    start = perf_counter_ns()
    client.request(
        "POST", "/api", json.dumps(body), {"Content-Type": "application/json"}
    )
    response = client.getresponse()
    raw = response.read()
    result = json.loads(raw)
    elapsed = (perf_counter_ns() - start) / 1_000_000
    assert response.status == 200, result
    assert SECRET.encode() not in raw and b'"body":' not in raw
    return elapsed, len(raw), result


def test_large_course_loopback(tmp_path):
    """Measure cold projection then 40 warm HTTP requests, including JSON decoding."""
    populate(tmp_path)
    with web.server(tmp_path, 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with closing(HTTPConnection(*server.server_address, timeout=30)) as client:
                for action, ceiling in (
                    ("overview", 12_000),
                    ("dashboard", 24_000),
                    ("tree", 80_000),
                    ("outline", 240_000),
                ):
                    # Invalidate all projections between cold samples. Keep
                    # the same database, process and loopback server running.
                    service.handle(tmp_path, "setup", COURSE, term=action)
                    cold, size, result = _post(client, action)
                    if action == "dashboard":
                        assert len(result["due_cards"]) == 50
                    if action == "tree":
                        assert len(result["chapters"]) == 20
                    if action == "outline":
                        assert len(result["concepts"]) == 200
                        assert (
                            sum(c["question_count"] for c in result["concepts"]) == 2000
                        )
                    samples = sorted(_post(client, action)[0] for _ in range(40))
                    p95 = samples[ceil(0.95 * len(samples)) - 1]
                    print(
                        f"{action}: cold={cold:.2f}ms warm_p95={p95:.2f}ms bytes={size}"
                    )
                    assert size < ceiling
                    assert p95 < 150
        finally:
            server.shutdown()
            thread.join()


def test_list_pagination_and_private_detail(tmp_path):
    populate(tmp_path, files=55, pages_per_file=1)

    def read(action, **args):
        return service.handle(tmp_path, action, COURSE, **args)

    for action, field, key in (
        ("file_tiers", "files", "file_id"),
        ("pages", "pages", "id"),
        ("question_bank", "questions", "id"),
    ):
        first = read(action)
        last = read(action, offset=50, limit=200)
        assert first["offset"] == 0 and first["has_more"] and len(first[field]) == 50
        assert not last["has_more"] and last["offset"] == 50
        entries = first[field] + last[field]
        assert (
            len({r[key] for r in entries})
            == len(entries)
            == first["total"]
            == last["total"]
        )
        assert SECRET not in str(entries)
        assert all(not {"answer", "analysis", "body"}.intersection(r) for r in entries)
        for bad in (dict(offset=-1), dict(limit=201), dict(limit=True)):
            with pytest.raises(ValueError):
                read(action, **bad)
    assert read("file_tiers", query="LECTURE-054")["total"] == 1
    assert read("file_tiers", query="t1")["total"] == 18
    assert read("pages", concept_id=1, file_id=2)["total"] == 0
    assert read("question_bank", page_id=2, concept_id=1)["total"] == 0
    detail = read("concept", id=1, metadata_only=True)
    assert SECRET not in str(detail) and "body" not in detail["pages"][0]
    assert SECRET in read("page", id=detail["pages"][0]["id"])["body"]
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE questions SET stem='broken...' WHERE page_id=1")
        conn.execute("INSERT INTO retired_files VALUES(2)")
        conn.execute("INSERT INTO paper_sealed VALUES(3,1)")
        conn.execute(
            """INSERT INTO pages(course,file_id,filename,num,title,body)
               VALUES(?,1,'lecture.md',2,'Principle',?)""",
            (COURSE, "Count the disjoint groups. " * 12 + SECRET),
        )
    assert read("question_bank", page_id=1)["questions"] == []
    item = read("pages", file_id=1)["pages"][1]
    assert (
        0 < len(item["snippet"]) <= 140
        and "body" not in item
        and SECRET not in str(item)
    )
    for pid in (2, 3):
        assert not read("pages", file_id=pid)["pages"]
        assert not read("question_bank", page_id=pid)["questions"]


def test_revision_is_transactional_scoped_and_read_only(tmp_path, monkeypatch):
    populate(tmp_path, files=2, pages_per_file=5)
    service.handle(tmp_path, "setup", "Other")

    # Freeze the minute boundary so an actual change of dashboard time
    # cannot be mistaken for a failed cache hit.
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 1, 1, 12, tzinfo=UTC).astimezone(tz)

    monkeypatch.setattr(sprint, "datetime", Clock)
    with closing(db.connect(tmp_path)) as conn:

        def rev(course=COURSE):
            return conn.execute(
                "SELECT course_rev FROM course_revisions WHERE course=?", (course,)
            ).fetchone()[0]

        old, other = rev(), rev("Other")
        actions = ("overview", "dashboard", "tree", "outline", "graph")
        cold = [service.handle(tmp_path, action, COURSE) for action in actions]
        with monkeypatch.context() as m:

            def fail(*args, **kwargs):
                pytest.fail("recomputed an unchanged projection")

            m.setattr(graph, "_chains", fail)
            m.setattr(mastery, "_progress", fail)
            m.setattr(srs, "_radar_snapshot", fail)
            assert (
                mastery.progress(conn, COURSE, variants=False) == cold[1]["t0_mastery"]
            )
            assert srs._radar(conn, COURSE)["weak_points"][:5] == cold[1]["weak_points"]
            assert graph.weak_chains(conn, COURSE)[:5] == cold[1]["weak_chains"]
        with monkeypatch.context() as m:
            m.setattr(outline, "unassigned", fail)
            m.setattr(outline, "_nodes", fail)
            m.setattr(sprint, "_course_stats", fail)
            m.setattr(sprint, "_dashboard", fail)
            assert [
                service.handle(tmp_path, action, COURSE) for action in actions
            ] == cold
        cold[1]["due_cards"].clear()
        assert sprint.dashboard(conn, COURSE)["due_cards"]
        assert rev() == old
        conn.execute("UPDATE courses SET term='rollback' WHERE name=?", (COURSE,))
        assert sprint.dashboard(conn, COURSE)["term"] == "rollback"
        conn.rollback()
        assert rev() == old
        with conn:
            conn.execute("UPDATE courses SET term='current' WHERE name=?", (COURSE,))
        assert rev() > old
        assert sprint.dashboard(conn, COURSE)["term"] == "current"
        old = rev()
        for query in (
            "UPDATE concepts SET title='Renamed' WHERE id=1 AND course=?",
            "INSERT INTO attempts(course,qid,score) VALUES(?,2,0)",
            """INSERT INTO review_logs(card_id,rating,state,review_time_ms,duration_ms,
                  timezone,day_start,mastery_level,note,flagged)
               SELECT id,1,1,1000,10,'UTC',0,0,'',1 FROM srs_cards WHERE course=? LIMIT 1""",
            "INSERT INTO pages(course,filename,title,anchor,body) VALUES(?,'new.md','New','New','Example')",
        ):
            with conn:
                conn.execute(query, (COURSE,))
            assert rev() > old and rev("Other") == other
            old = rev()
        assert sprint.dashboard(conn, COURSE)["term"] == "current"
        tree = service.handle(tmp_path, "tree", COURSE)
        assert "Renamed" in str(tree) and "New" in str(tree)
        with monkeypatch.context() as m:
            m.setattr(outline, "unassigned", fail)
            assert service.handle(tmp_path, "tree", COURSE) == tree
        service.handle(tmp_path, "course_delete", "Other", confirm="Other")
        service.handle(tmp_path, "setup", "Other", term="recreated")
        assert sprint.dashboard(conn, "Other")["term"] == "recreated"


def test_due_boundary_is_not_hidden_by_cache(tmp_path, monkeypatch):
    populate(tmp_path, files=1, pages_per_file=5)

    class Clock(datetime):
        instant = datetime(2026, 1, 1, 12, 0, 1, tzinfo=UTC)

        @classmethod
        def now(cls, tz=None):
            return cls.instant.astimezone(tz)

    monkeypatch.setattr(sprint, "datetime", Clock)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute(
            "UPDATE srs_cards SET due_at=?",
            ((Clock.instant + timedelta(seconds=1)).isoformat(),),
        )
        assert sprint.dashboard(conn, COURSE)["due_count"] == 0
        Clock.instant += timedelta(seconds=2)
        assert sprint.dashboard(conn, COURSE)["due_count"] == 1


def test_query_plans_on_real_navigation_and_lesson_sql(tmp_path):
    populate(tmp_path, files=3, pages_per_file=10)
    pool = db.ConnectionPool(tmp_path)
    queries = set()
    try:
        with pool.lease() as conn:
            assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
            assert conn.execute("PRAGMA temp_store").fetchone()[0] == 2
            assert conn.execute("PRAGMA cache_size").fetchone()[0] < 0
            conn.set_trace_callback(queries.add)
        for action in (
            "overview",
            "dashboard",
            "tree",
            "outline",
            "graph",
            "file_tiers",
            "pages",
            "question_bank",
            "t0_mastery",
            "mistake_radar",
        ):
            service.handle(tmp_path, action, COURSE, _pool=pool)
        service.handle(tmp_path, "pages", COURSE, file_id=1, _pool=pool)
        service.handle(
            tmp_path, "concept", COURSE, id=1, metadata_only=True, _pool=pool
        )
        with pool.lease() as conn:
            topic = learn.topic(conn, COURSE, 1)
            lesson = live_tutor._plan(conn, tmp_path, COURSE, {"id": 1})
            live_tutor._material(conn, topic, "brief", lesson, 1, [], "teach", "", {})
            conn.set_trace_callback(None)
            plans = {
                query: [r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + query)]
                for query in queries
                if query.lstrip().startswith(("SELECT", "WITH"))
            }
            # Only derived CTEs, window subqueries and short json_each lists
            # may be scanned. A physical table scan, including an alias, fails.
            derived = {
                "SCAN e": "FROM errors e",
                "SCAN owners": "FROM owners",
                "SCAN ft": "FROM due ft",
                "SCAN CONSTANT ROW": "WITH RECURSIVE sources(id) AS",
                "SCAN s": "FROM sources s CROSS JOIN concept_lineage l",
            }
            scans = set()
            for query, plan in plans.items():
                if "WITH RECURSIVE sources(id) AS" in query:
                    # Both scans of s are the recursive work table. A historical
                    # edge lookup must use BOTH keys, even on a large course.
                    assert any("SEARCH l " in step and "course=? AND concept_id=?" in step
                               for step in plan), plan
                for step in plan:
                    if not step.startswith("SCAN ") or "VIRTUAL TABLE" in step:
                        continue
                    if step.startswith("SCAN (subquery-"):
                        continue
                    scans.add(step)
                    assert step in derived and derived[step] in query, (query, step)
            print(
                f"EXPLAIN: {len(plans)} SQL statements, derived scans {sorted(scans)}"
            )
            text = " ".join(step for plan in plans.values() for step in plan)
            for index in (
                "questions_by_source",
                "pages_by_file",
                "by_page",
                "mapped_by_position",
                "by_attempt",
                "review_chronology",
                "srs_due",
            ):
                assert index in text
    finally:
        pool.close()
