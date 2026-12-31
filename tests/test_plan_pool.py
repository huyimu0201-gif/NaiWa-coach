"""Plan reads can borrow idle SQLite handles, but must not retain extra ones."""

from contextlib import ExitStack, closing
import sqlite3
from unittest.mock import patch

import pytest
from test_v5_platform import local_server

from cram_coach import db, service


def test_http_plan_reads_reuse_connections_and_see_new_commits(tmp_path):
    service.handle(tmp_path, "demo")
    with local_server(tmp_path) as api:
        topic = api(action="outline", course="Orbit")["concepts"][0]["id"]

        def read(action):
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                result = api(action=action, course="Orbit")
                connect.assert_not_called()
            assert api.headers["Cache-Control"] == "no-store"
            assert "ETag" not in api.headers
            return result

        assert read("study_batch")["resume"] is None
        assert not read("remediation_queue")["items"]
        state = service.handle(tmp_path, "tutor_live", "Orbit", id=topic, offline=True)
        assert read("study_batch")["resume"]["target_id"] == state["session"]["id"]
        service.handle(tmp_path, "lesson_skip", "Orbit", concept_id=topic)
        assert read("remediation_queue")["items"][0]["concept_id"] == topic


def test_busy_pool_does_not_retain_plan_connections(tmp_path):
    service.handle(tmp_path, "demo")
    with closing(db.ConnectionPool(tmp_path)) as pool, pool.lease() as busy:
        busy.execute("BEGIN IMMEDIATE")
        for action in ("study_batch", "remediation_queue"):
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                assert service.handle(tmp_path, action, "Orbit", _pool=pool)
                connect.assert_called_once()
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            with pool.lease():
                connect.assert_called_once()


@pytest.mark.parametrize("plan_first", [True, False])
def test_overlapping_plan_and_regular_reads_keep_one_spare(tmp_path, plan_first):
    with closing(db.ConnectionPool(tmp_path)) as pool:
        with pool.lease() as warm:
            pass
        with ExitStack() as plan, ExitStack() as regular:
            borrowed = plan.enter_context(pool.lease(reuse_only=True))
            other = regular.enter_context(pool.lease())
            assert borrowed is warm and other is not borrowed
            first, last = (plan, other) if plan_first else (regular, borrowed)
            first.close()
            assert last.execute("SELECT 1").fetchone()[0] == 1
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            with pool.lease(), pool.lease():
                connect.assert_called_once()


def test_failed_rollback_does_not_leave_a_spare_for_the_next_read(tmp_path):
    with closing(db.ConnectionPool(tmp_path)) as pool:
        with pool.lease():
            pass
        with pytest.raises(sqlite3.ProgrammingError):
            with pool.lease(reuse_only=True) as broken:
                broken.close()
        with pool.lease(reuse_only=True) as fresh:
            assert fresh.execute("SELECT 1").fetchone()[0] == 1
        with pytest.raises(sqlite3.ProgrammingError):
            fresh.execute("SELECT 1")
