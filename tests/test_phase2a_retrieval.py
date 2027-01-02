"""Full-course literal retrieval and range binding against a changing library."""

from contextlib import closing

import pytest

from cram_coach import db, ingest, retrieval, search, source_refs


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("CRAM_COACH_EMBEDDING_PROVIDER", "offline")
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO courses(name) VALUES('A')")
        conn.execute("INSERT INTO files(id,course,path) VALUES(1,'A','lecture.md')")
        yield conn


def page(conn, text, number=1, *, file_id=1, ocr=False):
    # Exercise the insertion triggers without a separately populated legacy idx.
    return conn.execute(
        """INSERT INTO pages(course,file_id,filename,num,title,body,ocr,anchor)
           VALUES('A',?,'lecture.md',?,'课件',?,?,'')""",
        (file_id, number, text, ocr),
    ).lastrowid


@pytest.mark.parametrize("needle,near,exact", [
    ("x=2", ["x+2", "x-2", "x=20", "x=2.5"], "x=2"),
    ("C#", ["C++", "C"], "C#"),
    ("a < b > c", ["a > b < c", "a b c"], "a < b > c"),
    ("2**3", ["2*3", "2+3"], "2**3"),
    ("id=42", ["id<42", "id=420"], "id = 42"),
    ("∑", ["∏"], "∑"),
    ("x²", ["x2"], "x²"),
    ("école", ["ecole"], "école"),
    ("C++", ["C", "C#"], "C++"),
])
def test_symbols_outrank_fts_equivalents_and_point_to_raw_text(conn, needle, near, exact):
    for distractor in near:
        page(conn, distractor)
    pid = page(conn, "📝 例句。" + exact + "。下一句。")
    search_hits = search.search(conn, "A", needle)
    assert search_hits[0]["id"] == pid and search_hits[0]["match"] == "exact"
    assert all(p["match"] == "related" for p in search_hits[1:])
    recalled, _ = retrieval.recall(conn, "A", needle)
    assert recalled[0]["id"] == pid and recalled[0]["verified"]
    ref = source_refs.lookup(conn, "A", needle, limit=1)[0]
    assert ref["quote"] == exact + "。" and ref["page_id"] == pid
    assert ref["span"] == {"start": 5, "end": 6 + len(exact)}
    assert source_refs.resolve(conn, "A", ref)["quote"] == ref["quote"]


def test_late_page_new_material_and_formula_after_long_intro(conn):
    cid = conn.execute(
        "INSERT INTO concepts(course,title,chapter) VALUES('A','基础','第一章')"
    ).lastrowid
    for n in range(1, 45):
        pid = page(conn, f"普通课件 {n}，这里没有目标。", n)
        conn.execute("INSERT INTO concept_pages VALUES(?,?,?)", (cid, pid, n))
    pid = page(conn, "前言" * 3100 + "\n孤立词星轨，公式 F = m × a。后文。", 45)
    for query in ("孤立词星轨", "第 45 页的公式", "page 45 F=m×a", "请解释 F=m×a"):
        ref = source_refs.lookup(conn, "A", query, width=120)[0]
        assert ref["page_id"] == pid and ref["num"] == 45
        assert ref["quote"] == "孤立词星轨，公式 F = m × a。"
        assert ref["span"]["start"] == 6201 and ref["partial"]
    pages, clipped = retrieval.recall(conn, "A", "F=m×a", cid=cid, budget=120)
    assert clipped and pages[0]["id"] == pid and "F = m × a" in pages[0]["body"]
    assert not source_refs.lookup(conn, "A", "新增关键字")
    conn.execute("INSERT INTO files(id,course,path) VALUES(2,'A','extra.md')")
    fresh = page(conn, "新增关键字 New45.", 46, file_id=2)
    assert source_refs.lookup(conn, "A", "新增关键字")[0]["page_id"] == fresh
    assert not source_refs.lookup(conn, "A", "新增关键字", file_id=1)
    assert source_refs.lookup(conn, "A", "", page_id=fresh)[0]["file_id"] == 2
    conn.execute("INSERT INTO retired_files VALUES(2)")
    assert not source_refs.lookup(conn, "A", "新增关键字")


def test_formula_only_request_and_unversionable_legacy_file(conn):
    for number in range(1, 45):
        page(conn, "公式推导见后文。", number)
    pid = page(conn, "引" * 6200 + "\nP=U×I", 45)
    [ref] = source_refs.lookup(conn, "A", "公式", limit=1, width=180)
    assert ref["page_id"] == pid and ref["quote"] == "P=U×I"
    assert source_refs.resolve(conn, "A", ref)["quote"] == ref["quote"]
    orphan = page(conn, "孤立的旧摘录", 46, file_id=None)
    unverified = source_refs.bind(conn, "A", dict(page_id=orphan, quote="孤立的旧摘录"))
    assert not unverified["verified"] and unverified["match"] == "unverified"


def test_resolve_requires_current_version_course_file_and_exact_span(conn):
    pid = page(conn, "🪐 物体匀速。" + "\n保留运算符 x=2。")
    raw = search.page(conn, "A", pid)
    ref = source_refs.bind(conn, "A", dict(page_id=pid, quote="x=2"))
    assert ref["source_revision"] == raw["source_revision"] and ref["verified"]
    assert raw["body"][ref["span"]["start"]:ref["span"]["end"]] == "x=2"
    assert not source_refs.bind(conn, "A", dict(page_id=pid, quote="x-2"))["verified"]
    for change in (
        dict(file_id=2), dict(file_id=True), dict(span=dict(start=0, end=True)),
        dict(span=dict(start=0, end=10**6)), dict(quote="x+2"), dict(source_revision="stale"),
    ):
        with pytest.raises(ValueError):
            source_refs.resolve(conn, "A", ref | change)
    with pytest.raises(ValueError):
        source_refs.resolve(conn, "B", ref)
    conn.execute("UPDATE pages SET body=body||'新内容。' WHERE id=?", (pid,))
    with pytest.raises(ValueError):
        source_refs.resolve(conn, "A", ref)
    rebound = source_refs.bind(conn, "A", ref)
    assert not rebound["verified"] and rebound["source_revision"] == ref["source_revision"]


def test_separate_formula_anchor_and_display_scripts_reopen_exact_original(conn):
    pid = page(conn, "3 × 4 = ?\nE=mc<sup>2</sup>")
    conn.execute("UPDATE pages SET anchor='S = a × b' WHERE id=?", (pid,))
    ref = source_refs.lookup(conn, "A", "请解释公式 S=a×b")[0]
    assert ref["span"] == dict(field="anchor", start=0, end=9)
    assert source_refs.resolve(conn, "A", ref)["quote"] == "S = a × b"
    [hit] = search.search(conn, "A", "S=a×b")
    assert hit["span"]["field"] == "anchor" and hit["excerpt"] == "S = a × b"
    html = source_refs.bind(conn, "A", dict(page_id=pid, quote="E=mc^{2}"))
    assert source_refs.resolve(conn, "A", html)["quote"] == "E=mc<sup>2</sup>"
    row = dict(conn.execute("SELECT * FROM pages WHERE id=?", (pid,)).fetchone())
    remapped = dict(row, course="New", id=100, file_id=90)
    assert source_refs.revision(remapped) == ref["source_revision"]
    conn.execute("UPDATE pages SET anchor='S = a + b' WHERE id=?", (pid,))
    with pytest.raises(ValueError):
        source_refs.resolve(conn, "A", ref)
    conn.execute("UPDATE pages SET ocr=1 WHERE id=?", (pid,))
    assert not source_refs.bind(conn, "A", dict(page_id=pid, quote="S = a + b"))["verified"]


def test_operator_in_student_prose_has_priority_over_generic_words(conn):
    for n in range(1, 45):
        page(conn, "解释符号的含义。", n)
    pid = page(conn, "∑ 代表求和。", 45)
    [ref] = source_refs.lookup(conn, "A", "请解释符号 ∑ 的含义", limit=1)
    assert ref["page_id"] == pid and ref["quote"] == "∑ 代表求和。"


def test_quiz_badge_retains_match_without_exposing_supporting_sentence(conn):
    from cram_coach import live_tutor

    pid = page(conn, "可见原文。", ocr=True)
    ref = live_tutor._exercise_source(conn, "A", pid, "可见原文。")
    assert ref["verified"] and ref["match"] == "exact" and ref["filename"] and ref["num"]
    assert "quote" not in ref and "body" not in ref
    legacy = {k: v for k, v in ref.items() if k not in ("match", "filename", "num")}
    assert live_tutor._exercise_locator(source_refs.bind(conn, "A", legacy)) == ref
    conn.execute("UPDATE pages SET body='changed' WHERE id=?", (pid,))
    assert not live_tutor._exercise_locator(source_refs.bind(conn, "A", legacy))["verified"]


def test_scan_with_native_text_accepts_only_exact_public_body(conn):
    pid = page(conn, "📝 原文有文字。\n" + ingest.OCR_LABEL + "\n未核转写", ocr=True)
    conn.execute("UPDATE pages SET anchor='另一个公式' WHERE id=?", (pid,))
    ref = source_refs.bind(conn, "A", dict(page_id=pid, quote="原文有文字"))
    assert ref["verified"] and ref["match"] == "exact"
    assert ref["span"] == {"start": 2, "end": 7}
    assert source_refs.resolve(conn, "A", ref)["quote"] == ref["quote"]
    for quote in ("未核转写", "另一个公式", "原文没文字"):
        assert not source_refs.bind(conn, "A", dict(page_id=pid, quote=quote))["verified"]
    conn.execute("INSERT INTO paper_sealed VALUES(?,1)", (pid,))
    with pytest.raises(ValueError):
        source_refs.resolve(conn, "A", ref)


def test_ocr_keys_holdouts_hidden_and_blank_text_are_not_source_spans(conn):
    pid = page(conn, "已核正文。\n" + ingest.OCR_LABEL + "\nDRAFTONLY")
    page(conn, "本页无可提取文字")
    page(conn, "LOWCONF", ocr=True)
    page(conn, "介绍。\nAnswer: SECRETKEY")
    hidden = page(conn, "x=2")
    conn.execute("INSERT INTO paper_sealed VALUES(?,1)", (hidden,))
    assert not search.search(conn, "A", "DRAFTONLY")[0]["verified"]
    assert source_refs.lookup(conn, "A", "已核正文")[0]["page_id"] == pid
    assert not source_refs.bind(conn, "A", dict(page_id=pid, quote="DRAFTONLY"))["verified"]
    for query in ("DRAFTONLY", "无可提取文字", "LOWCONF", "SECRETKEY", "x=2"):
        assert not source_refs.lookup(conn, "A", query)
    with pytest.raises(ValueError):
        retrieval.recall(conn, "A", "", selected=[hidden])
    assert not search.search(conn, "A", "x=2")
