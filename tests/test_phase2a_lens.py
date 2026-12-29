"""Versioned teaching sources, privacy-aware receipts and student-facing prose."""

from contextlib import closing
from hashlib import sha256
import json
import re

import pytest

from cram_coach import db, exam_kit, lens_catalog, providers, service, source_refs


def test_lens_references_and_manifest_match_the_request(tmp_path, monkeypatch):
    service.handle(tmp_path, "demo")
    service.handle(tmp_path, "setup", "Orbit", exam="2030-01-01")
    sent = []

    def respond(data, task, material, cancel, **kwargs):
        sent.append(material)
        return dict(provider="local", text=json.dumps(dict(
            sections=["请看 H1 主证 T2 p#6109，对照 L1/L2/L3 记忆和 question_id=9。"],
            page_ids=[material["sources"][0]["page_id"]],
        )))

    monkeypatch.setattr(providers, "run", respond)
    args = dict(lens_id="first_principles", question_id=1)
    result = service.model(tmp_path, "lens_run", "Orbit", **args)
    [request] = sent
    [receipt] = result["context_manifest"]["requests"]
    payload = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode()
    assert receipt["material_sha256"] == sha256(payload).hexdigest()
    assert not {"exam", "days_remaining"}.intersection(request["intake"])
    assert not re.search(r"H1|T2|p#|L[123]|question_id", result["content"])
    assert result["provider"] == "local" and "课程资料" in result["content"]
    with closing(db.connect(tmp_path)) as conn:
        assert result["formulas"][0]["span"]["field"] == "anchor"
        for ref in [*result["sources"], *result["formulas"], *request["formulas"]]:
            assert ref["verified"] and source_refs.resolve(conn, "Orbit", ref)["quote"] == ref["quote"]
    local = service.handle(tmp_path, "lens_run", "Orbit", **args)
    assert not local["context_manifest"]["sent"] and len(sent) == 1


@pytest.mark.parametrize("formula", ["F=m×a", "P=U×I", "s=v×t"])
def test_lens_physical_quantities_do_not_become_candy(formula):
    material = dict(topic="物理", formula=formula, quote=formula, sources=[])
    response = "".join(lens_catalog.offline("explain_twice", material))
    assert formula in response and "单位" in response
    assert "糖果" not in response and "每盒" not in response


def test_exam_kit_prints_readable_study_headings(tmp_path):
    service.handle(tmp_path, "demo")
    content = exam_kit.render(tmp_path, "Atlas").decode().split("<main>")[1]
    printed = re.sub(r"<[^>]*>", "", content)
    assert "建议先补的考点" in printed and "最常出错" in printed
    assert not re.search(r"L[123]|Weak-Chain|Premortem", printed)
