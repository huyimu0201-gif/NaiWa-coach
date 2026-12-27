"""Explicit prerequisites for scenarios that start with a learned deck."""

from contextlib import closing

import pytest

from cram_coach.db import connect


@pytest.fixture
def learned_deck(tmp_path):
    """Set just the old lesson state without adding cards or fake review logs."""

    def seed(course="Orbit", *, data=tmp_path):
        with closing(connect(data)) as db, db:
            assert db.execute(
                "UPDATE concepts SET lesson_passed=1 WHERE course=? AND active",
                (course,),
            ).rowcount

    return seed
