"""Deduplication is a projection. It must not rewrite historical or model evidence."""

from contextlib import closing
import json

import pytest

from cram_coach import conversation, db, retrieval, service, source_refs


@pytest.fixture
def library(tmp_path):
    service.handle(tmp_path, "setup", "A")
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO files(course,path) VALUES('A','Lecture.pdf')")
        conn.execute("INSERT INTO concepts(course,title,chapter) VALUES('A','速度','力学')")
        for pid, num in enumerate((4, 2, 3, 8), 1):
            conn.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                VALUES('A',1,'Lecture.pdf',?,'速度',?,'')""",
                         (num, f"速度是矢量，例 {num}。\n# 略去的标题\n方向改变时速度也会改变。"))
            conn.execute("INSERT INTO concept_pages VALUES(1,?,?)", (pid, pid))
    return tmp_path


def test_split_handout_retains_each_precise_anchor_once(library):
    state = service.handle(library, "tutor_live", "A", id=1)
    thread = service.handle(library, "tutor_thread", "A", concept_id=1)
    turn = state["turns"][0]["meta"]
    for owner, key in ((state["live"], "sources"), (turn, "citations"),
                       (thread["messages"][0], "citations"), (thread, "citations")):
        refs = owner[key]
        assert [ref["page_id"] for ref in refs] == [1, 2, 3, 4]
        assert owner["citation_groups"] == [
            dict(file_id=1, filename="Lecture.pdf", pages=[2, 3, 4, 8],
                 page_label="2–4, 8", indexes=[0, 1, 2, 3])
        ]
        assert all(ref["verified"] and len(ref["references"]) == 2 for ref in refs)
    assert thread["messages"][0]["meta"]["citations"] == turn["citations"]
    first = turn["citations"][0]
    assert first["quote"] == "速度是矢量，例 4。"
    assert first["references"][1]["quote"] == "方向改变时速度也会改变。"
    for ref in [first, *first["references"]]:
        assert service.handle(library, "source_resolve", "A", reference=ref)["quote"] == ref["quote"]
    # The model gets both verified excerpts, never a fabricated join or duplicate span.
    assert list(retrieval.passages([first, first, first["references"][0]])) == first["references"]


def test_legacy_history_exact_quote_page_label_and_stale_are_distinct(library):
    state = service.handle(library, "tutor_live", "A", id=1)
    first = state["turns"][0]["meta"]["citations"][0]["references"][0]
    legacy = dict(page_id=1, file_id=None, quote=first["quote"], span=None, source_revision="")
    old = dict(first, source_revision="old")
    label = dict(cite="（  LECTURE.pdf  p.4 ）", quote=first["quote"])
    refs = [legacy, first, label] * 10 + [old, old, "(lecture.pdf p.8)"]
    before = json.dumps(dict(state["turns"][0]["meta"], citations=refs))
    with closing(db.connect(library)) as conn, conn:
        conn.execute("UPDATE tutor_turns SET meta_json=? WHERE id=?", (before, state["turns"][0]["id"]))
    live = service.handle(library, "tutor_live", "A", id=1)
    thread = service.handle(library, "tutor_thread", "A", concept_id=1)
    refs = live["turns"][0]["meta"]["citations"]
    assert refs == thread["messages"][0]["citations"] == thread["citations"]
    exact, stale, page = refs
    assert exact == first and exact["verified"]
    assert not stale["verified"] and stale["source_revision"] == "old"
    assert page["match"] == "page" and page["num"] == 8
    assert service.handle(library, "source_resolve", "A", reference=page)["verified"]
    with pytest.raises(ValueError):
        service.handle(library, "source_resolve", "A", reference=stale)
    with closing(db.connect(library)) as conn:
        assert conn.execute("SELECT meta_json FROM tutor_turns").fetchone()[0] == before


def test_same_basename_ambiguous_or_hidden_never_guesses(library):
    with closing(db.connect(library)) as conn, conn:
        conn.execute("INSERT INTO files(course,path) VALUES('A','folder/Lecture.pdf')")
        conn.execute("""INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                        SELECT course,2,'folder/Lecture.pdf',num,title,body,anchor FROM pages WHERE id=1""")
        conn.execute("INSERT INTO paper_sealed VALUES(2,1)")
        citations = conversation.Citations(conn, "A")
        ambiguous, hidden, pointer = citations.pages([
            "(Lecture.pdf p.4)", "(Lecture.pdf p.2)", dict(page_id=3, quote=""),
        ])
        assert not any(r["verified"] for r in (ambiguous, hidden, pointer))
        locators = [source_refs.bind(conn, "A", dict(page_id=pid, quote="速度是矢量")) for pid in (1, 5)]
        pages = citations.pages(locators)
        assert len(pages) == len(conversation.citation_groups(pages)) == 2
        assert all(ref["verified"] and ref["filename"] == "Lecture.pdf" for ref in pages)
        assert not citations.pages([dict(locators[0], quote="错误的引文")])[0]["verified"]


def test_legacy_combined_prompts_require_matching_version_and_all_constituents(library):
    with closing(db.connect(library)) as conn, conn:
        first = source_refs.bind(conn, "A", dict(page_id=1, quote="速度是矢量"))
        old = dict(first, span=None, quote="速度是矢量\n题干：方向改变时速度也会改变。")
        citations = conversation.Citations(conn, "A")
        [entry] = citations.turn(old.copy())
        assert entry["verified"] and len(entry["references"]) == 2
        [fake] = citations.pages([dict(old, quote="速度是矢量\n题干：不存在的引文")])
        assert not fake["verified"]
        conn.execute("UPDATE pages SET body=body || '修订。' WHERE id=1")
        [stale] = conversation.Citations(conn, "A").pages([old])
        assert not stale["verified"] and stale["source_revision"] == old["source_revision"]
