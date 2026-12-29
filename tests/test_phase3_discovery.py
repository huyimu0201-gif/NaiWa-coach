"""Local HTTP regression cases for the command palette and bilingual manual."""
from contextlib import closing
import json
import re
import threading
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from cram_coach import db, web


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setenv("NAIWA_COACH_EMBEDDING_PROVIDER", "offline")
    with closing(db.connect(tmp_path)) as conn, conn:
        for name, number in (("A", 213), ("B", 28)):
            conn.execute("INSERT INTO courses(name) VALUES(?)", (name,))
            file = conn.execute("INSERT INTO files(course,path) VALUES(?,?)", (name, name + ".md"))
            conn.executemany(
                """INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                   VALUES(?,?,?,?,'课件','astro prism example',?)""",
                [(name, file.lastrowid, name + ".md", i, f"Topic {i}") for i in range(number)],
            )
    with web.server(tmp_path, 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def read(route="/api", **args):
            body = json.dumps(args).encode() if args else None
            req = Request(f"http://127.0.0.1:{server.server_port}{route}", body,
                          {"Content-Type": "application/json"})
            with urlopen(req, timeout=10) as response:
                return json.load(response)

        try:
            yield read
        finally:
            server.shutdown()
            thread.join()


def test_palette_paginates_past_100_hits_and_200_anchors(library):
    def find(**args):
        return library(action="search_evidence", query="prism", page_size=25, **args)

    batches = [find(offset=start) for start in range(0, 241, 25)]
    assert all(batch["total"] == 241 for batch in batches)
    assert batches[0]["truncated"] and not batches[-1]["truncated"]
    assert len({hit["id"] for batch in batches for hit in batch["results"]}) == 241
    assert {hit["course"] for hit in batches[8]["results"]} == {"A", "B"}
    last = find(course="A", offset=200)
    assert last["total"] == 213 and len(last["results"]) == 13
    anchors = library(action="info", course="A", anchor_offset=200)
    assert anchors["total"] == 213 and anchors["anchors"][-1]["anchor"] == "Topic 212"
    with pytest.raises(HTTPError) as error:
        find(offset=-1)
    assert error.value.code == 400


def test_palette_total_excludes_locked_course(library, monkeypatch):
    from cram_coach import mock_exam
    monkeypatch.setattr(mock_exam, "closed_lock", lambda db, course: course == "A")
    data = library(action="search_evidence", query="prism", offset=0)
    assert data["total"] == 28 and {hit["course"] for hit in data["results"]} == {"B"}


def test_manual_language_parity_and_shortcuts(library):
    zh, en = (library("/api/manual?lang=" + lang) for lang in ("zh", "en"))
    assert zh["language"] == "zh-CN" and en["language"] == "en"
    assert len(zh["sections"]) == len(en["sections"]) == 7
    for original, translated in zip(zh["sections"], en["sections"], strict=True):
        assert translated["id"] == original["id"]
        assert translated["route_target"] == original["route_target"]
        assert len(translated["items"]) == len(original["items"])
        assert all(item["title"] and item["body"] for item in translated["items"])
        assert not re.search("[一-龥]", json.dumps(translated, ensure_ascii=False))
    for guide in (zh, en):
        for symbol in ("F1", "Ctrl+/", "Alt+4", "PNG", "MCP", "[", "]"):
            assert symbol in str(guide["sections"])
