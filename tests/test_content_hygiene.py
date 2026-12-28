from contextlib import closing
from html import unescape
import json
import re

from cram_coach import scoring_card, service
from cram_coach.db import connect
from cram_coach.digest import node_digest


TITLE = "网络安全事件分类分级"
CITE = "(regulation.md p.4)"
FACT = "网络安全事件分类分级应当依据影响范围与损害程度。"
NOISY = """<h2>网络安全事件分类分级</h2>
<div>今天，我们召开一个网络安全和信息化工作座谈。</div>
文件编号：202512345678
<span>record_id=824612789 no_idea</span>
《网络安全事件分类分级规定要求核对原页。
说，网络安全事件分类分级应当核对影响范围，
Q: 技术支持机构应当如何开展监督检查？
"""


def test_scoring_card_keeps_whole_matching_evidence_and_falls_back_with_citation():
    node = {"title": TITLE}
    sources = [{"page_id": 1, "cite": CITE, "quote": NOISY}]
    result = scoring_card.handout(node, sources)
    assert result.endswith(f"暂未提炼到可靠要点\n\n{CITE}")
    assert "踩分关键词" not in result
    sources[0]["quote"] += f"<tr><td>{FACT}</td></tr>"
    result = scoring_card.handout(node, sources)
    assert FACT in result and CITE in result
    for garbage in ("<", "no_idea", "召开", "技术支持机构", "《", "202512345678"):
        assert garbage not in result
    sources[0].update(quote=FACT, body_evidence=[])
    assert "暂未提炼到可靠要点" in scoring_card.handout(node, sources)


def _page(db, *, title=TITLE, anchor="", body="", number=4, filename="regulation.md"):
    page = db.execute(
        "INSERT INTO pages(course,filename,num,title,anchor,body) VALUES('Policy',?,?,?,?,?)",
        (filename, number, title, anchor, body),
    ).lastrowid
    topic = db.execute(
        "INSERT INTO concepts(course,chapter,title) VALUES('Policy','导论',?)", (title,)
    ).lastrowid
    db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (topic, page))
    return page, topic


def test_quick_card_uses_page_citation_when_definition_is_only_a_stem(tmp_path):
    title = "网络安全事件分类分级"
    stem = "请简述网络安全事件分类分级的适用条件。"
    source = tmp_path / "source"
    source.mkdir()
    (source / "regulation.md").write_text(
        f"# {title}\nAnchor: {stem}\nQ: {stem}\nAnswer: 按照影响范围和损害程度。\n",
        encoding="utf-8",
    )
    data = tmp_path / "data"
    service.handle(data, "ingest", "Policy", path=source, offline=True)
    topic = service.handle(data, "outline", "Policy")["concepts"][0]["id"]
    result = service.handle(
        data, "tutor_start", "Policy", id=topic, mode="quick_card", offline=True
    )
    card = result["turns"][0]["meta"]["card"]
    assert (
        "暂未提炼到可靠要点" in card["definition"]
        and CITE.replace("p.4", "p.1") in card["definition"]
    )
    assert stem not in card["definition"] and card["checks"] == []


def test_reopened_classroom_renders_legacy_handout_from_grounded_sources(tmp_path):
    service.handle(tmp_path, "demo")
    initial = service.handle(tmp_path, "tutor_live", "Orbit", id=1)
    sid = initial["session"]["id"]
    with closing(connect(tmp_path)) as db, db:
        raw = db.execute(
            "SELECT lesson_json FROM tutor_sessions WHERE id=?", (sid,)
        ).fetchone()[0]
        lesson = json.loads(raw)
        for source in lesson["sources"]:
            source.pop("body_evidence")
            source["quote"] = NOISY
        db.execute(
            "UPDATE tutor_sessions SET lesson_json=? WHERE id=?",
            (json.dumps(lesson, ensure_ascii=False), sid),
        )
        db.execute(
            "UPDATE tutor_turns SET content='今天，我们召开座谈。' WHERE session_id=?",
            (sid,),
        )
    reopened = service.handle(tmp_path, "tutor_live", "Orbit", id=1)
    assert reopened["session"]["id"] == sid
    assert "暂未提炼到可靠要点" in reopened["turns"][0]["content"]
    assert reopened["live"]["sources"][0]["cite"] in reopened["turns"][0]["content"]
    with closing(connect(tmp_path)) as db:
        assert (
            db.execute(
                "SELECT content FROM tutor_turns WHERE session_id=?", (sid,)
            ).fetchone()[0]
            == "今天，我们召开座谈。"
        )


def test_cheatsheet_preview_and_exports_share_clean_deduplicated_entries(tmp_path):
    service.handle(tmp_path, "demo")
    stem = "怎样核验这块光帆的面积？"
    formula = "S = a × b"
    with closing(connect(tmp_path)) as db, db:
        db.execute(
            "UPDATE pages SET anchor=?,body=? WHERE id=1",
            (
                f"<span>{formula}</span> record_id=884120677",
                f"<tr><td>{formula}</td></tr>\n<div>�������� = 88888888888888</div>",
            ),
        )
        for text in (
            f"<div>{stem} no_idea</div>",
            f"<span>{stem}</span> question_id: 372864123",
        ):
            question = db.execute(
                "INSERT INTO questions(course,page_id,stem,answer) VALUES('Orbit',1,?,?)",
                (text, "<div>统计单位格</div>"),
            ).lastrowid
            db.execute(
                "INSERT INTO attempts(course,qid,score,mistake_tag) VALUES('Orbit',?,0,'no_idea')",
                (question,),
            )
    md = service.handle(tmp_path, "cheatsheet", "Orbit", mode="closed", format="md")
    html = service.handle(tmp_path, "cheatsheet", "Orbit", mode="closed", format="html")
    assert md["pitfalls"] == html["pitfalls"] and md["formulas"] == html["formulas"]
    pitfalls = [item for item in md["pitfalls"] if item["stem"] == stem]
    assert len(pitfalls) == 1 and pitfalls[0]["tag"] == "无从下手"
    assert (
        len(
            [
                item
                for item in md["formulas"]
                if item["formula"] == formula and item["page_id"] == 1
            ]
        )
        == 1
    )
    for sheet in (md, html):
        assert sheet["content"].count(stem) == 1
        assert f"{formula} (questions.md p.3)" in sheet["content"]
        rendered = unescape(json.dumps(sheet, ensure_ascii=False))
        assert not re.search(
            r"<(?:span|tr|td|div)\b|no_idea|record_id|884120677|372864123|�", rendered
        )
    assert "size:A4" in html["content"]


def test_graph_keeps_filenames_in_citations_and_empty_page_reference(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Policy')")
        pid, topic = _page(
            db,
            anchor="2025123456789.pdf",
            body=f"<div>2025123456789.pdf</div>\n<span>{FACT}</span>\n适用条件：无法核验的《规定",
        )
        empty_pid, empty_topic = _page(
            db,
            title="事故复盘",
            body="<div>本页无可提取文字</div>",
            anchor="2025123456790.pdf",
            number=5,
        )
        core = node_digest(db, "Policy", topic)
        assert core["core"] == FACT
        assert core["core_source"] == dict(page_id=pid, cite=CITE, quote=FACT)
        empty = node_digest(db, "Policy", empty_topic)
        assert empty["core"] == "原页无可提取文字"
        assert empty["core_source"]["page_id"] == empty_pid
    data = service.handle(tmp_path, "graph", "Policy", trace=True, concept_id=topic)[
        "steps"
    ][-1]
    assert data["condition"] is None and data["formula"] is None
    assert data["core"] == dict(page_id=pid, cite=CITE, quote=FACT)
    data = service.handle(
        tmp_path, "graph", "Policy", trace=True, concept_id=empty_topic
    )["steps"][-1]
    assert data["core"] == dict(
        page_id=empty_pid, cite="(regulation.md p.5)", quote="原页无可提取文字"
    )


def test_audio_counts_skipped_entries_before_building_script(tmp_path):
    with closing(connect(tmp_path)) as db, db:
        db.execute("INSERT INTO courses(name) VALUES('Policy')")
        current, _ = _page(db, anchor=TITLE, body=f"<div>{FACT}</div>")
        _page(
            db,
            title="扫描件",
            anchor="扫描件",
            body="<span>本页无可提取文字</span>",
            number=5,
        )
        unseen, _ = _page(
            db, title="讲义", body="<div>本页无可提取文字</div>", number=6
        )
        db.execute(
            "INSERT INTO questions(course,page_id,stem,answer) VALUES('Policy',?,?,?)",
            (unseen, "怎样计算？", "<div>本页无可提取文字</div>"),
        )
    brief = service.handle(tmp_path, "audio_brief", "Policy")
    assert brief["count"] == brief["playable_count"] == len(brief["items"]) == 1
    assert brief["skipped_count"] == sum(brief["skipped_reasons"].values()) == 2
    turn = brief["items"][0]
    assert turn["page_id"] == current
    for name in ("text", "markdown"):
        assert turn["question"] in brief[name] and turn["answer"] in brief[name]
        assert "<div>" not in brief[name] and "无可提取文字" not in brief[name]
