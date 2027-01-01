"""Local Chromium test for citation, PDF selection, card creation and reverse links."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from bench_v5 import ROOT, demo_server
from browser_surfaces import GEOMETRY, THEMES
from browser_wave2 import CONTRAST, Workspace
from capture_readme import Gallery
from playwright.sync_api import expect, sync_playwright


def seed(python, root):
    # The browser's Python may not have pypdf. Keep providers and source paths
    # out of the network log and run the fixture in the backend environment.
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("CRAM_COACH_", "NAIWA_COACH_"))
    }
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    subprocess.run(
        [
            python,
            "-c",
            """import sys
from pathlib import Path
sys.path.insert(0, 'tests')
from wave3_pdf_fixture import seed
root = Path(sys.argv[1])
seed(root / 'data', root / 'lecture')
seed(root / 'data', root / 'quiz', '电路选择题', choice=True)
""",
            str(root),
        ],
        cwd=ROOT,
        env=env,
        check=True,
    )


def drag(locator, start, end):
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    assert box and box["width"] > 5 and box["height"] > 5, box
    mouse = locator.page.mouse
    mouse.move(box["x"] + box["width"] * start[0], box["y"] + box["height"] * start[1])
    mouse.down()
    mouse.move(
        box["x"] + box["width"] * end[0], box["y"] + box["height"] * end[1], steps=6
    )
    mouse.up()


def new_workspace(browser, url, theme, hd=False, course="电路基础"):
    context = browser.new_context(
        viewport={"width": 1440, "height": 1024},
        device_scale_factor=2 if hd else 1,
        locale="zh-CN",
        reduced_motion="reduce",
        service_workers="block",
    )
    p = context.new_page()
    w = Workspace(p, url, None)
    p.on(
        "request",
        lambda req: w.actions.append(req.post_data_json)
        if req.url == url + "/api/study-cards" and req.method == "POST"
        else None,
    )
    p.set_default_timeout(12000)
    p.add_init_script(
        f"localStorage.cc_course = {json.dumps(course)}; localStorage.cc_theme = '{theme}';"
    )
    p.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    expect(p.locator("html")).to_have_attribute("data-theme", theme)
    w.tid("nav-practice").click()
    w.tid("practice-tab-drill").click()
    expect(w.tid("practice-stem")).to_contain_text("分压电路")
    return w


def inspect(w, name):
    p = w.page
    p.evaluate("document.fonts.ready")
    p.wait_for_timeout(380)
    contrast = p.evaluate(CONTRAST)
    geometry = p.evaluate(GEOMETRY)
    assert not contrast["failures"], (name, contrast["failures"][:4])
    assert not geometry["issues"], (name, geometry["issues"][:4])
    assert geometry["controls"] > 1 and contrast["checked"] > 1
    assert not w.errors, (name, w.errors)
    return contrast["checked"], contrast["min"], geometry["controls"]


def area(t):
    return t("source-highlight").evaluate(
        """mark => {
          const a = mark.getBoundingClientRect(), img = mark.parentElement.getBoundingClientRect();
          return [(a.x-img.x)/img.width,(a.y-img.y)/img.height,a.width/img.width,a.height/img.height];
        }"""
    )


def verify_area(t, expected):
    expect(t("source-highlight-label")).to_contain_text("制卡选区")
    actual = area(t)
    assert all(abs(a - b) < 0.004 for a, b in zip(actual, expected)), (actual, expected)


def verify_generated_source(t):
    # The generated Chinese stem isn't a verbatim quote from this English PDF.
    # A highlight should appear only when the learner picks a region.
    expect(t("source-image").locator("img")).to_have_attribute("alt", "Circuit Notes.pdf p.2")
    expect(t("source-pane")).to_contain_text("本页未匹配到文字位置")
    expect(t("source-highlight")).to_have_count(0)
    t("source-image").press("Enter")
    expect(t("source-highlight")).to_have_attribute("data-picked", "true")


def choose_region(t, start, end):
    control = t("source-select")
    expect(control).to_be_enabled()
    if control.get_attribute("aria-pressed") != "true":
        control.click()
    drag(t("source-image"), start, end)
    expect(t("source-highlight")).to_have_attribute("data-picked", "true")
    return area(t)


def full_flow(browser, url, output):
    w = new_workspace(browser, url, "alabaster", hd=bool(output))
    p, t = w.page, w.tid
    t("practice-next-btn").click()
    t("practice-next-btn").click()
    t("practice-intuition-input").fill("串联电阻按阻值分压。")
    t("practice-intuition-input").press("Enter")
    t("practice-answer-input").fill("Vout = Vin × R1 / (R1 + R2)")
    t("practice-answer-input").press("Control+Enter")
    t("practice-grade-result").wait_for()
    assert len([a for a in w.actions if a["action"] == "grade"]) == 1
    expect(
        p.locator(".study-reason").get_by_test_id("source-citation")
    ).to_contain_text("Circuit Notes.pdf p.2")

    # Both bracket styles are part of the generated explanation. Their pages
    # differ from the graded question and are deliberately absent from its props.
    for num in [1, 3]:
        t("practice-grade-result").get_by_test_id("source-citation").filter(
            has_text=f"p.{num}"
        ).first.click()
        expect(t("source-image").locator("img")).to_have_attribute(
            "alt", f"Circuit Notes.pdf p.{num}"
        )
        t("source-next" if num == 1 else "source-prev").click()
        expect(t("source-image").locator("img")).to_have_attribute(
            "alt", "Circuit Notes.pdf p.2"
        )
        t("source-origin").click()
        expect(t("source-image").locator("img")).to_have_attribute(
            "alt", f"Circuit Notes.pdf p.{num}"
        )
        p.keyboard.press("Escape")
        t("source-pane").wait_for(state="detached")
    assert {1, 3}.issubset(
        {a["num"] for a in w.actions if a["action"] == "resolve_citation"}
    )

    t("practice-verify-source").click()
    verify_generated_source(t)
    assert not p.evaluate(
        "performance.getEntriesByType('resource').some(r => /konva-/i.test(r.name))"
    )
    excerpt = choose_region(t, (0.4, 0.397), (0.896, 0.502))
    expect(t("source-selected-text")).to_contain_text("Vout = Vin x R2 / (R1 + R2)")
    w.settle("source/selection")
    inspect(w, "selected")
    if output:
        gallery = Gallery(browser, url, output, None)
        gallery.capture(p, "shot-pdf")
    t("source-excerpt").click()
    expect(t("excerpt-back")).to_have_value("Vout = Vin x R2 / (R1 + R2)")
    t("excerpt-front").fill("分压器的输出电压如何表示？")
    inspect(w, "excerpt-form")
    reads = sum(a["action"] == "source_context" for a in w.actions)
    for width in (1024, 1023, 767, 320, 1440):
        p.set_viewport_size(dict(width=width, height=940))
        inspect(w, f"resize-selection/{width}")
        expect(t("source-pane")).to_have_count(1)
        expect(t("excerpt-front")).to_have_value("分压器的输出电压如何表示？")
        expect(t("excerpt-back")).to_have_value("Vout = Vin x R2 / (R1 + R2)")
        assert all(abs(a - b) < 0.004 for a, b in zip(area(t), excerpt))
    assert sum(a["action"] == "source_context" for a in w.actions) == reads
    t("excerpt-save").click()
    expect(t("source-links")).to_contain_text("分压器的输出电压")
    t("source-review").click()
    expect(t("fsrs-card-front")).to_contain_text("分压器的输出电压")
    t("fsrs-flip-btn").click()
    t("card-source").click()
    verify_area(t, excerpt)
    inspect(w, "excerpt-reverse-link")

    circuit = choose_region(t, (0.055, 0.308), (0.39, 0.85))
    t("source-occlusion").click()
    t("occlusion-board").locator("canvas").first.wait_for()
    expect(t("occlusion-file")).to_have_count(0)
    t("occlusion-prompt").fill("上臂电阻的符号是什么？")
    drag(t("occlusion-board"), (0.49, 0.195), (0.71, 0.34))
    t("mask-label-0").fill("R1")
    inspect(w, "occlusion-editor")
    t("occlusion-save").click()
    expect(t("source-review")).to_have_count(2)
    t("source-review").first.click()
    expect(t("fsrs-card-front")).to_contain_text("上臂电阻")
    t("fsrs-flip-btn").click()
    t("card-source").click()
    verify_area(t, circuit)
    w.settle("source/occlusion-reverse-link")
    inspect(w, "occlusion-reverse-link")
    writes = [a for a in w.actions if a["action"] == "study_cards"]
    assert (
        len(writes) == 2 and writes[0]["mode"] == "excerpt" and "image" not in writes[0]
    )
    assert writes[1]["mode"] == "all" and writes[1]["region"]["w"] < 0.4
    assert writes[1]["masks"][0]["label"] == "R1"
    assert writes[1]["page_version"] == writes[0]["page_version"]
    assert not any(a["action"] in {"review", "start", "t0_attempt"} for a in w.actions)
    assert not w.errors, w.errors
    p.context.close()
    print(
        "PDF citations, manual check, excerpt and occlusion reverse links, idle OK",
        flush=True,
    )


def themes(browser, url):
    for theme in THEMES:
        w = new_workspace(browser, url, theme)
        p, t = w.page, w.tid
        t("practice-verify-source").click()
        verify_generated_source(t)
        samples = [inspect(w, theme + "/split")]
        initial = area(t)
        t("source-image").press("ArrowRight")
        assert area(t)[0] > initial[0]
        t("source-image").press("Shift+ArrowDown")
        assert area(t)[3] > initial[3]
        t("source-pane").get_by_label("收起原页").click()
        if theme == "alabaster":
            # A drawer opened on a narrow tablet must keep its unsaved text
            # and remain closable after rotating back to the wide layout.
            p.set_viewport_size(dict(width=960, height=960))
            t("practice-verify-source").click()
            verify_generated_source(t)
            t("source-excerpt").click()
            t("excerpt-front").fill("转屏后的未保存摘录")
            p.set_viewport_size(dict(width=1440, height=1024))
            inspect(w, "rotated-drawer")
            expect(t("excerpt-front")).to_be_visible()
            expect(t("excerpt-front")).to_have_value("转屏后的未保存摘录")
            p.keyboard.press("Escape")
            t("source-pane").wait_for(state="detached")
        p.keyboard.press("Control+k")
        p.locator('[data-testid="search-modal"] input').first.fill("negligible")
        t("search-result").first.click()
        expect(t("source-highlight-label")).to_contain_text("高亮匹配")
        expect(t("source-page-body").locator("mark")).to_have_text("negligible")
        for width in [1440, 768, 390, 320]:
            p.set_viewport_size(dict(width=width, height=940 if width > 600 else 740))
            t("source-highlight").wait_for()
            samples.append(inspect(w, f"{theme}/{width}"))
        t("source-page-body").locator("mark").evaluate(
            """mark => {
                const range = document.createRange();
                range.selectNodeContents(mark);
                const selection = getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
            }"""
        )
        expect(t("source-selected-text")).to_have_text("negligible")
        t("source-excerpt").click()
        expect(t("excerpt-back")).to_have_value("negligible")
        samples.append(inspect(w, theme + "/narrow-excerpt"))
        print(
            theme,
            len(samples),
            "surfaces,",
            sum(s[0] for s in samples),
            "text samples,",
            min(s[1] for s in samples),
            "minimum,",
            sum(s[2] for s in samples),
            "controls",
            flush=True,
        )
        assert not w.errors, w.errors
        p.context.close()


def choices(browser, url):
    w = new_workspace(browser, url, "crystal", course="电路选择题")
    p, t = w.page, w.tid
    t("practice-next-btn").click()
    t("practice-next-btn").click()
    t("practice-intuition-input").fill("看接地端。")
    t("practice-intuition-input").press("Enter")
    box = t("practice-answer-input")
    box.wait_for()
    p.locator(".study-choice-rich").get_by_test_id("source-citation").click()
    expect(t("source-image").locator("img")).to_have_attribute(
        "alt", "Circuit Notes.pdf p.2"
    )
    expect(t("source-review")).to_have_count(0)
    p.keyboard.press("Escape")
    t("source-pane").wait_for(state="detached")
    expect(box).to_have_value("")
    p.locator(".study-choice-rich > button").click()
    expect(box).to_have_value("A")
    box.press("Control+Enter")
    t("practice-grade-result").wait_for()
    [grade] = [a for a in w.actions if a["action"] == "grade"]
    assert grade["used_hint"]
    inspect(w, "choice-assistance")
    p.context.close()
    print(
        "Option citation preserves the answer, records assistance and isolates course links",
        flush=True,
    )


def exam(browser, url):
    w = new_workspace(browser, url, "warm")
    p, t = w.page, w.tid
    t("review-open-mock").click()
    t("mock-mode-closed").click()
    t("mock-setup").get_by_label("题数上限").fill("1")
    t("mock-create-btn").click()
    t("mock-active-exam").wait_for()
    expect(t("mock-countdown")).to_be_visible()
    expect(t("nav-practice")).to_be_disabled()
    expect(t("review-mode-rail")).to_have_count(0)
    expect(t("util-search")).to_have_count(0)
    p.keyboard.press("Control+k")
    expect(t("search-modal")).to_have_count(0)
    assert not any(a["action"] == "mock_get" for a in w.actions)
    for key in ("mock-verify-source", "source-pane", "source-citation"):
        expect(t(key)).to_have_count(0)
    t("mock-answer-input").fill("R1")
    t("mock-flag-btn").click()
    w.settle("closed-exam", idle=False)
    p.reload(wait_until="networkidle")
    expect(t("mock-answer-input")).to_have_value("R1")
    expect(t("nav-practice")).to_be_disabled()
    assert sum(a["action"] == "mock_create" for a in w.actions) == 1
    t("mock-submit-btn").click()
    t("mock-report").wait_for(timeout=20000)
    expect(t("nav-practice")).to_be_enabled()
    assert not any(a["action"] == "source_context" for a in w.actions)
    t("mock-verify-source").click()
    verify_generated_source(t)
    inspect(w, "post-exam")
    p.context.close()
    print(
        "Closed exam hides citations until the graded report, then opens the original",
        flush=True,
    )


def pocket(browser, url):
    context = browser.new_context(
        viewport={"width": 390, "height": 844}, service_workers="block", has_touch=True
    )
    p = context.new_page()
    w = Workspace(p, url, None)
    p.add_init_script("localStorage.cc_course = '电路基础';")
    p.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    w.tid("pocket-device").wait_for()
    inspect(w, "pocket-startup")
    loaded = p.evaluate(
        """performance.getEntriesByType('resource')
        .map(r => r.name.split('/').pop())
        .filter(f => /^(?:DesktopWorkspace|SourcePane|SourceReader|SourceCitation|sourceGeometry|(?:react-)?konva|OcclusionEditor)-/i.test(f))"""
    )
    assert not loaded, loaded
    assert not any(
        a["action"] in {"source_context", "resolve_citation"} for a in w.actions
    )
    context.close()
    print(
        "Pocket startup excludes the PDF reader, desktop and canvas chunks", flush=True
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", type=Path)
    parser.add_argument(
        "--output", type=Path, help="Optional directory for the WebP screenshot"
    )
    args = parser.parse_args()
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
    assets = str(args.static.resolve()) if args.static else ""
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        seed(args.python, root)
        with (
            demo_server(args.python, root / "data", assets) as url,
            sync_playwright() as pw,
        ):
            browser = pw.chromium.launch(args=["--renderer-process-limit=2"])
            try:
                full_flow(browser, url, args.output)
                pocket(browser, url)
                choices(browser, url)
                themes(browser, url)
                exam(browser, url)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
