"""Grouped local checks use only synthetic standards and injected registry replies."""

from contextlib import closing

import pytest

from cram_coach import db, legal_freshness, legal_registry, service, source_refs


@pytest.fixture
def course(tmp_path, monkeypatch):
    folder, data = tmp_path / "notes", tmp_path / "library"
    folder.mkdir()
    (folder / "slides.md").write_text(
        "## Page 1\nGB 1-2019，GB 178-2020，GB 1785-2021，GB 17859-2022。\n"
        "## Page 2\n同页有两版 GB / T 9876-2013 与 GB/T 9876-2024。\n"
        "## Page 3\n复习 GB/T 9876—2013。\n"
        "## Page 4\n《示例法》第1条\n《示例法》第2条", encoding="utf-8"
    )
    service.handle(data, "ingest", "X", path=folder, offline=True)
    monkeypatch.setattr(legal_registry, "verify", lambda *a: pytest.fail("unexpected request"))
    return data


def test_grouped_check_prioritizes_edition_and_preserves_exact_span(course, monkeypatch):
    def status(**kwargs):
        return service.handle(course, "legal_status", "X", **kwargs)

    assert status()["total"] == 8 and len(status()["items"]) == 6
    grouped = status(grouped=True, limit=10)
    assert grouped["total"] == len(grouped["items"]) == 7
    assert grouped["anomaly_count"] == 0 and not status(anomalies_only=True)["items"]
    assert len({(r["title"], r["article"]) for r in grouped["items"]}) == 7

    def registry(title, article):
        assert (title, article) == ("GB/T 9876", "")
        return dict(
            full_title="GB/T 9876-2024", published="2024-01-01", effective_date="2024-07-01",
            latest_text="", status="current",
        )

    monkeypatch.setattr(legal_registry, "verify", registry)
    report = service.handle(
        course, "legal_verify", "X", consent=True, title="GB/T 9876", grouped=True, limit=1
    )
    assert report["has_more"] and report["anomaly_count"] == 1
    [first] = report["items"]
    assert first["reason"] == "edition" and first["page_count"] == 2
    assert first["source"]["quote"] == "GB / T 9876-2013"
    assert [(e["year"], e["status"], e["page_count"]) for e in first["editions"]] == [
        ("2013", "updated", 2), ("2024", "current", 1),
    ]
    assert status(anomalies_only=True)["items"] == [first]
    assert status(grouped=True, offset=7)["items"] == []
    with closing(db.connect(course)) as conn, conn:
        assert source_refs.resolve(conn, "X", first["source"])["quote"] == "GB / T 9876-2013"
        ref = first["source"]
        [amended] = legal_freshness.teaching_sources(conn, "X", None, [ref])
        assert amended["legal_update"] and not amended["verified"] and amended["span"] is None
        assert amended["match"] == "unverified" and not amended["source_revision"]
        assert ref["verified"] and ref["span"]
        conn.execute("UPDATE pages SET body='Replaced' WHERE id=?", (first["page_id"],))
        with pytest.raises(ValueError):
            source_refs.resolve(conn, "X", first["source"])


def test_grouped_filters_do_not_reveal_answer_pages(course):
    with closing(db.connect(course)) as conn, conn:
        conn.execute(
            """INSERT INTO questions(course,page_id,stem,answer)
               VALUES('X',1,'Example?','SECRET')"""
        )
    report = service.handle(course, "legal_status", "X", grouped=True, limit=20)
    assert all(r["source"] is None for r in report["items"] if r["page_id"] == 1)
    assert "SECRET" not in str(report)
    for invalid in (
        dict(grouped=1), dict(anomalies_only="false"), dict(grouped=True, limit=51),
        dict(grouped=True, limit=False),
    ):
        with pytest.raises(ValueError):
            service.handle(course, "legal_status", "X", **invalid)
