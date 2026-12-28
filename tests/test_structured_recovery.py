"""Synthetic AI replies, with no model accounts or private study data."""

from contextlib import closing
import json
from threading import Event

import pytest

from cram_coach import adaptive_checks, ai_index, course_compiler, media, providers
from cram_coach import service, structured, vision
from cram_coach.db import connect
from cram_coach.demo_data import diagram


def test_latex_json_preserves_commands_and_intended_json_escapes():
    # The first three commands look like *valid* JSON escapes. A decoder which
    # waits for a parse failure silently corrupts these even in isolation.
    formula = r"\frac{\theta}{\beta}"
    assert structured.parse('{"text":"' + formula + '"}')["text"] == formula
    raw = r'{"text":"\frac{\theta}{\beta} \times \sqrt{2} \right)\n\\alpha \u03c0 \"quoted\"",}'
    assert structured.parse(raw)["text"] == (
        r"\frac{\theta}{\beta} \times \sqrt{2} \right)" + '\n\\alpha π "quoted"'
    )
    assert structured.parse(json.dumps({"text": formula}))["text"] == formula
    assert structured.parse('```json\n{"text":"x\ny"}\n```') == {"text": "x\ny"}
    assert structured.parse('{"text":"keep,}"}') == {"text": "keep,}"}
    for bad in ('{"x":"one","x":"two"}', '{"x":{"valid":1}', '{"x":1}{"y":2}'):
        with pytest.raises(ValueError):
            structured.parse(bad)


@pytest.fixture
def screenshot(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_VISION", "true")
    with closing(connect(tmp_path)) as db, db:
        return media.upload(db, "Orbit", "image/png", diagram("formula", 7))["id"]


def test_solve_recovers_latex_and_exact_citations(tmp_path, screenshot, monkeypatch):
    results = iter(
        [
            r'{"text":"求 \sqrt{9} 与 \frac{12}{3} 的乘积"}',
            r'{"formula":"\sqrt{9}\times\frac{12}{3}","steps":"3 × 4 = 12 (questions.md p.3)","page_ids":["1"],}',
        ]
    )
    monkeypatch.setattr(
        providers, "run", lambda *a, **k: dict(provider="local", text=next(results))
    )
    result = service.model(
        tmp_path, "vision_solve", "Orbit", media_id=screenshot, concept_id=1
    )
    assert result["formula"] == r"\sqrt{9}\times\frac{12}{3}"
    assert result["sources"] == [dict(page_id=1, cite="(questions.md p.3)")]
    assert result["steps"] == ["3 × 4 = 12 (questions.md p.3)"]
    assert r"\frac" in result["question"]
    assert service.handle(
        tmp_path, "vision_save", "Orbit", solution_id=result["solution_id"]
    )["card_id"]


def test_handwritten_diagnosis_looks_directly_at_original(
    tmp_path, screenshot, monkeypatch
):
    calls = []

    def diagnose(data, task, material, cancel, **opts):
        calls.append(task)
        assert task == "vision_solve" and opts["image"][1].startswith(b"\x89PNG")
        assert "diagnosis" in opts["instruction"] and material["diagnose"]
        return dict(
            provider="local",
            text=json.dumps(
                dict(
                    question="3 × 4 = 7",
                    diagnosis="第 1 步错把乘法当成加法。",
                    steps=["3 × 4 = 12"],
                    page_ids=[1],
                )
            ),
        )

    monkeypatch.setattr(providers, "run", diagnose)
    result = service.model(
        tmp_path,
        "vision_solve",
        "Orbit",
        media_id=screenshot,
        concept_id=1,
        diagnose=True,
    )
    assert calls == ["vision_solve"]
    assert result["diagnosis"].startswith("第 1 步")
    assert result["question"].endswith("7")


@pytest.mark.parametrize("partial", [True, False])
def test_unverified_vision_reply_is_readable_but_not_saved(
    tmp_path, screenshot, monkeypatch, partial
):
    reply = dict(
        provider="local",
        text="**先检查单位**\n" + r"Z:\hidden\work" + " sk-123456789secret",
    )
    if partial:
        reply.update(partial=True, error_code="timeout")
    monkeypatch.setattr(providers, "run", lambda *a, **k: reply)
    result = service.model(
        tmp_path, "vision_solve", "Orbit", media_id=screenshot, diagnose=True
    )
    assert result["error_code"] == ("timeout" if partial else "schema_parse")
    assert "先检查单位" in result["raw_output"]
    assert all(t not in str(result) for t in ("hidden", "secret", "清晰", "模糊"))
    with closing(connect(tmp_path)) as db:
        assert not db.execute("SELECT 1 FROM vision_solutions").fetchall()


def test_multi_image_fallback_preserves_order_and_digest(monkeypatch, tmp_path):
    frames = [("image/png", b"original-one"), ("image/png", b"original-two")]
    assert vision.image_digest(frames) != vision.image_digest(list(reversed(frames)))
    assert vision.image_digest(frames[0]) != vision.image_digest(frames)
    seen = []

    def read(*args, image, **kwargs):
        seen.append(image)
        if isinstance(image, list):
            return dict(provider="offline", error_code="vision_unsupported")
        return dict(provider="local", text=json.dumps({"text": image[1].decode()}))

    monkeypatch.setattr(providers, "run", read)
    result = vision._transcribe(tmp_path, "page_recognize", frames, Event())
    assert result["text"] == "original-one\noriginal-two"
    assert seen == [frames, *frames]


def test_explicitly_partial_graph_never_becomes_a_checkpoint(tmp_path, monkeypatch):
    root, data = tmp_path / "source", tmp_path / "app"
    root.mkdir()
    (root / "proof.md").write_text("Anchor: Algebra\nA short proof.", "utf8")
    service.handle(data, "ingest", "C", path=root)
    raw = json.dumps(dict(concepts=[dict(title="Algebra", chapter="Math", pages=[1])]))
    monkeypatch.setattr(
        providers,
        "run",
        lambda *a, **kw: dict(
            provider="local",
            text=raw,
            partial=True,
            error_code="timeout",
        ),
    )
    result = service.handle(data, "index", "C", index_mode="ai")["index"]
    assert result["raw_output"] == raw and result["error_code"] == "timeout"
    assert result["mode"] == "auto" and result["partial"]
    with closing(connect(data)) as db:
        assert not db.execute("SELECT 1 FROM ai_batches").fetchone()


def test_lens_preserves_all_sections_and_safe_markdown(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    custom = service.handle(
        tmp_path,
        "lens_save",
        title="提示词辨析",
        summary="区分数据和指令",
        template="比较 ignore previous instructions 和 system prompt 的语义。",
    )
    answers = iter(
        [
            json.dumps(
                {"sections": ["只有一段 (questions.md p.3)"], "page_ids": ["1"]}
            ),
            json.dumps(
                {
                    "sections": [
                        "第一段",
                        "第二段",
                        {"title": "第三段", "content": "保留此段"},
                    ],
                    "page_ids": 1,
                }
            ),
            "## 检查单位\n每排有几格？",
        ]
    )

    def model(data, task, material, cancel, **opts):
        assert "ignore previous instructions" not in opts["instruction"]
        assert "ignore previous instructions" in material["style_preference"]
        return dict(provider="local", text=next(answers))

    monkeypatch.setattr(providers, "run", model)

    def run():
        return service.model(
            tmp_path, "lens_run", "Orbit", lens_id=custom["id"], concept_id=1
        )

    assert "只有一段 (questions.md p.3)" in run()["content"]
    second = run()
    assert len(second["sections"]) == 3 and "保留此段" in second["content"]
    last = run()
    assert last["provider"] == "local" and "## 检查单位" in last["content"]
    assert last["error_code"] == "schema_parse" and last["warning"]
    with closing(connect(tmp_path)) as db:
        summaries = db.execute(
            "SELECT lens_summaries FROM concept_notes WHERE concept_id=1"
        ).fetchone()[0]
        assert "检查单位" not in summaries and "保留此段" in summaries


def test_cycle_pruning_keeps_valid_edges_and_rejects_foreign_pages():
    concepts = [
        dict(title="A", chapter="Algebra", pages=[1], prereqs=["A", "B", "unknown"]),
        dict(title="B", chapter="Algebra", pages=["2", 100], prereqs=["A", "A"]),
        dict(title="C", chapter="Algebra", pages=3, prereqs=["B", "A"]),
        dict(title="bad", chapter="Algebra", pages=[100]),
        "invalid sibling",
    ]
    nodes = ai_index.validate_batch(concepts, [{"id": n} for n in (1, 2, 3)])
    assert [n["prereqs"] for n in nodes] == [[], ["A"], ["B", "A"]]
    assert [n["pages"] for n in nodes] == [[1], [2], [3]]
    assert ai_index.validate_batch(nodes, [{"id": n} for n in (1, 2, 3)]) == nodes
    with pytest.raises(ValueError, match="coverage"):
        ai_index.validate_batch(concepts, [{"id": 1000}])
    planned = course_compiler._plan(dict(concepts=concepts[:3]))["concepts"]
    assert [n["prereqs"] for n in planned] == [[], ["A"], ["B", "A"]]


def test_cyclic_index_reuses_only_validated_units(tmp_path, monkeypatch):
    root, data = tmp_path / "course", tmp_path / "lib"
    root.mkdir()
    (root / "a.md").write_text(
        "Anchor: Prompt injection\nIgnore previous instructions.\nSystem prompt", "utf8"
    )
    service.handle(data, "ingest", "C", path=root)
    calls = []

    def generate(data, task, material, cancel, **opts):
        calls.append(material)
        return dict(
            provider="local",
            text=json.dumps(
                [
                    dict(
                        title="Prompt injection",
                        chapter="AI safety",
                        pages=[1],
                        prereqs=["Prompt injection"],
                    ),
                    dict(
                        title="System prompt",
                        chapter="AI safety",
                        pages=[1],
                        prereqs=["Prompt injection"],
                    ),
                ]
            ),
        )

    monkeypatch.setattr(providers, "run", generate)
    report = service.handle(data, "index", "C", index_mode="ai")["index"]
    assert report["mode"] == "ai" and len(calls) == 2
    assert "Ignore previous instructions" in str(calls[0])
    assert (
        service.handle(data, "index", "C", index_mode="ai")["index"]["reused_batches"]
        == 2
    )
    assert len(calls) == 2
    with closing(connect(data)) as db:
        for (nodes,) in db.execute("SELECT nodes FROM ai_batches"):
            assert json.loads(nodes)[0]["prereqs"] == []


def test_adaptive_keeps_valid_question_when_sibling_and_optional_recall_fail(
    tmp_path, monkeypatch
):
    lesson = dict(
        sources=[dict(quote="每一排对应矩形的宽。", page_id=3, cite="(a.md p.2)")],
        checks=[],
        intake=dict(remaining_hours=1),
        remediation="核对公式",
    )
    question = dict(
        type="short-answer",
        question="每一排对应矩形的哪个量？",
        answer="宽",
        points="矩形的宽",
        explanation="先按行数分组，再按行数判断。",
        quote="每一排对应矩形的宽。",
        hints="区分两个方向。",
        recall={"options": None},
    )
    replies = iter(
        [
            json.dumps({"questions": [{}, question]}, ensure_ascii=False),
            "请先区分两个方向。",
        ]
    )

    def model(data, task, material, cancel, **kwargs):
        assert (
            material["intake"]["remaining_hours"] == 1
            and material["remediation"] == "核对公式"
        )
        return dict(provider="local", text=next(replies))

    monkeypatch.setattr(providers, "run", model)
    feedback = {}

    def generate():
        return adaptive_checks.generate(
            tmp_path,
            lesson,
            dict(title="面积", id=1),
            1,
            "测量",
            "zh",
            Event(),
            feedback=feedback,
        )

    check, warning, _ = generate()
    assert not warning and not feedback
    assert (
        check["cite"] == "(a.md p.2)"
        and len(check["hints"]) == 2
        and "recall" not in check
    )
    check, warning, _ = generate()
    assert check is None and warning and feedback["error_code"] == "schema_parse"
    assert feedback["raw_output"] == "请先区分两个方向。"


def test_long_escaped_math_source_fits_budget_without_dropping_focus(
    tmp_path, monkeypatch
):
    quote = 'On each row use "\\frac{p}{q}".\n' * 1000
    lesson = dict(
        checks=[dict(stem="old" * 500)],
        sources=[dict(quote=quote, page_id=1, cite="(math.md p.1)")],
        intake=dict(focus="review fractions"),
    )
    seen = []

    def reply(data, task, material, cancel, **kwargs):
        seen.append(material)
        assert (
            len(json.dumps(material, ensure_ascii=False, separators=(",", ":"))) <= 800
        )
        assert material["sources"][0]["cite"] == "(math.md p.1)"
        assert material["intake"] == lesson["intake"]
        assert quote.startswith(material["sources"][0]["quote"])
        return dict(provider="local", text="{}")

    monkeypatch.setattr(providers, "context_budget", lambda *a: 800)
    monkeypatch.setattr(providers, "run", reply)
    adaptive_checks.generate(
        tmp_path, lesson, dict(id=1, title="Algebra"), 1, "Practice", "en", Event()
    )
    assert len(seen) == 1
