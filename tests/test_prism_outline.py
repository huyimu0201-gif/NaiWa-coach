"""Re-outline live materials, preserving the publication and evidence contracts."""

from contextlib import closing
import json

import pytest

from cram_coach import indexing, learning_evidence, providers, service
from cram_coach.db import connect


def _write(root, name, text):
    source = root / name
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text(text, encoding="utf8")


def test_local_reoutline_revisits_applied_pages_and_keeps_evidence(tmp_path, monkeypatch):
    data, root = tmp_path / "db", tmp_path / "materials"
    _write(root, "00_副本/杂项/001.md", "Anchor: 03-03-面积综合案例（副本）\n必考：计算铺砖成本。")
    _write(root, "00_副本/杂项/002.md", "Anchor: 02_第2讲 矩形面积\n期末考点：长乘宽。")
    _write(root, "PPT/副本/003.md", "Anchor: 01.01 面积基础\n单位方格的意义。")
    _write(root, "复习资料/004.md", "Anchor: 【课件】02_矩形面积\n画出单位方格。")
    _write(root, "资料/05_05_周长公式-副本.md", "两倍的长宽之和。")
    _write(root, "真题/006.md", "Anchor: 矩形面积\nQ: 求矩形面积\n答案：SECRET")
    monkeypatch.setattr(providers, "run", lambda *a, **kw: pytest.fail("unexpected AI call"))

    def run(action, **args):
        return service.handle(data, action, "Geo", **args)

    run("ingest", path=root)
    before = run("outline")["concepts"]
    base = next(n["id"] for n in before if n["title"] == "面积基础")
    with closing(connect(data)) as db, db:
        # Simulate an already mapped noisy v6 topic, with a prior certificate.
        db.execute("UPDATE concepts SET title='01 旧名', chapter='PPT' WHERE id=?", (base,))
        db.execute("INSERT INTO concept_notes(concept_id,note) VALUES(?, '我的笔记')", (base,))
        db.execute("INSERT INTO concept_messages(concept_id,role,content) VALUES(?, 'user','原对话')", (base,))
        learning_evidence.passed(db, "Geo", base, "holdout")
        assert db.execute("SELECT count(*) FROM page_maps WHERE applied").fetchone()[0] == 6

    publication = run("index", index_mode="auto")["index"]
    assert publication["published"] and publication["pages"] == 6
    assert publication["model_calls"] == 0
    replacement, = publication["id_map"][str(base)]
    detail = run("concept", id=replacement)
    assert detail["note"] == "我的笔记"
    assert detail["messages"] == [dict(role="user", content="原对话")]
    assert detail["concept"]["verified_mastery"]
    nodes = run("outline")["concepts"]
    assert [n["study_stage"] for n in nodes] == ["foundation", "core", "core", "synthesis"]
    assert {n["title"] for n in nodes} == {"面积基础", "矩形面积", "周长公式", "面积综合案例"}
    core = [n for n in nodes if n["study_stage"] == "core"]
    assert len({n["chapter"] for n in core}) == 1
    assert "原题 1 道" in next(n["importance_hint"] for n in core if n["title"] == "矩形面积")
    tree = run("tree")
    topics = [n for c in tree["chapters"] for s in c["sections"] for n in s["concepts"]]
    assert len(next(n["pages"] for n in topics if n["title"] == "矩形面积")) == 3
    assert all(n["study_stage"] and n["importance_hint"] for n in topics)
    assert "SECRET" not in str(tree)
    reverted = run("outline_undo", undo_id=publication["undo_id"])
    assert any(n["id"] == base and n["verified_mastery"] for n in reverted["concepts"])
    run("index")
    stable = run("tree")
    run("index")
    assert run("tree") == stable
    assert run("sync")["index"]["pages"] == 0


@pytest.mark.parametrize("split_files", [True, False])
def test_ai_reoutline_normalizes_noisy_labels_and_respects_preview(tmp_path, monkeypatch, split_files):
    data, root = tmp_path / "db", tmp_path / "materials"
    pages = ["综合案例", "面积公式", "面积基础"]
    if split_files:
        for i, name in enumerate(pages):
            _write(root, f"private-folder/private-{i}.md", f"Anchor: {name}\n{name}的讲解。")
    else:
        _write(root, "private-folder/private-source.md", "\n".join(
            f"## Page {i}\nAnchor: {name}\n{name}的讲解。" for i, name in enumerate(pages, 1)
        ))
    service.handle(data, "ingest", "Geo", path=root)
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "local")
    calls = []

    def respond(data, task, payload, *args, **kwargs):
        assert task == "index" and "private-" not in str(payload)
        calls.append(payload["stage"])
        topics = [
            dict(title="【课件】03_综合案例-副本", chapter="第3章 案例", stars=3),
            dict(title="02_02_面积公式", chapter="章节/第2讲 面积计算.pptx", stars=3,
                 prereqs=["01_面积基础"]),
            dict(title="第1章 01 面积基础", chapter="01_01_面积入门", stars=1),
        ]
        if not split_files:
            for node, page in zip(topics, payload["pages"], strict=True):
                node["pages"] = [page["id"]]
        return dict(provider="local", text=json.dumps(dict(concepts=topics)))

    monkeypatch.setattr(providers, "run", respond)
    preview = service.handle(data, "index_preview", "Geo")
    assert not calls and "private-" not in str(preview)
    report = service.handle(data, "index", "Geo", index_mode="ai",
                            preview_token=preview["preview_token"])["index"]
    assert calls == (["map"] if split_files else ["map", "reduce"])
    assert report["published"]
    nodes = service.handle(data, "outline", "Geo")["concepts"]
    assert [n["title"] for n in nodes] == list(reversed(pages))
    assert [n["chapter"] for n in nodes] == ["面积入门", "面积计算", "案例"]
    assert nodes[1]["prereqs"] == [nodes[0]["id"]]
    assert [n["study_stage"] for n in nodes] == ["foundation", "core", "synthesis"]
    # An explicit offline publication may supersede an AI publication.
    assert service.handle(data, "index", "Geo")["index"]["published"]


@pytest.mark.parametrize("name", ["a+b", "a*b", "3.14", "2 - 1 = 1", "HTTP/2", "f(1)"])
def test_subject_label_keeps_operands_and_domain_numbers(name):
    assert indexing.subject_label(name) == name


def test_directory_conversion_preserves_ids_and_manual_chain(tmp_path):
    data, root = tmp_path / "db", tmp_path / "materials"
    _write(root, "raw/001.md", "Anchor: Area\nCalculate the area.")
    _write(root, "raw/002.md", "Anchor: Volume\n先修：01_面积基础, 01_Area\nVolume = area × height.")
    _write(root, "raw/003.md", "Anchor: Case study\nCompare the designs.")
    service.handle(data, "ingest", "Geo", path=root, index_mode="directory")
    entry = service.handle(data, "tree", "Geo")
    report = service.handle(data, "index", "Geo")["index"]
    assert report["id_map"] == {str(i): [i] for i in (1, 2, 3)}
    assert service.handle(data, "graph", "Geo")["edges"] == [dict(source=1, target=2)]
    service.handle(data, "outline_undo", "Geo", undo_id=report["undo_id"])
    assert service.handle(data, "tree", "Geo") == entry
    service.handle(data, "concept_edit", "Geo", id=2, title="我的考点", chapter="自定章节", prereqs=[1])
    service.handle(data, "index", "Geo")
    nodes = {n["id"]: n for n in service.handle(data, "outline", "Geo")["concepts"]}
    assert nodes[2]["title"] == "我的考点" and nodes[2]["chapter"] == "自定章节"
    assert nodes[2]["prereqs"] == [1] and nodes[1]["title"] == "Area"
