"""Trace a synthetic mechanics mistake, inspect its sources, and practise the chain."""

from __future__ import annotations

import argparse
from contextlib import closing
from http.client import HTTPConnection
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from bench_v5 import ROOT, demo_server, post
from browser_surfaces import GEOMETRY, THEMES
from browser_wave2 import CONTRAST, Workspace
from capture_readme import Gallery
from playwright.sync_api import expect, sync_playwright

SEED = """
import json, sys
from contextlib import closing
from cram_coach.db import connect
sys.path.insert(0, 'tests')
from wave3_graph_fixture import seed, grow, COURSE
ids, questions = seed(sys.argv[1])
if sys.argv[2] == 'large':
    with closing(connect(sys.argv[1])) as db, db:
        grow(db, 12000)
print(json.dumps([COURSE, ids, questions]))
"""


def open_graph(t, tab="trace"):
    t("review-open-graph").click()
    t("graph-view").wait_for()
    if t("graph-show-full-views").is_visible():
        t("graph-show-full-views").click()
    t("graph-tab-" + tab).click()


def open_page(browser, url, course, theme, english=False):
    ctx = browser.new_context(
        viewport=dict(width=1440, height=960),
        has_touch=True,
        reduced_motion="reduce",
        device_scale_factor=2,
        service_workers="block",
        timezone_id="Asia/Shanghai",
    )
    p = ctx.new_page()
    workspace = Workspace(p, url, None)
    p.set_default_timeout(12000)
    language = "en" if english else "zh"
    p.add_init_script(
        f"""localStorage.cc_course={json.dumps(course)};
            localStorage.cc_theme='{theme}';
            localStorage.cc_lang='{language}';"""
    )
    p.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    expect(p.locator("html")).to_have_attribute("data-theme", theme)
    workspace.tid("nav-practice").click()
    workspace.tid("review-open-graph").evaluate(
        "el => el.addEventListener('click', () => performance.mark('graph-open'), {once:true})"
    )
    open_graph(workspace.tid)
    workspace.tid("graph-trace").wait_for()
    workspace.tid("trace-formula").locator(".katex").first.wait_for()
    return workspace


def sample(w):
    p = w.page
    p.evaluate("document.fonts.ready")
    p.wait_for_timeout(180)
    contrast, layout = p.evaluate(CONTRAST), p.evaluate(GEOMETRY)
    if contrast["checked"] < 10:
        # On the translucent canvas, sample the actual background pixels.
        w.settle("graph-canvas", idle=False)
        contrast = w.audits["graph-canvas"]
    assert contrast["checked"] >= 10 and layout["controls"] > 0
    assert not contrast["failures"], (p.viewport_size, contrast["failures"][:3])
    assert not layout["issues"], (p.viewport_size, layout["issues"][:3])
    assert not w.errors, w.errors
    return contrast["checked"], contrast["min"], layout["controls"]


def measure_switches(p, first, middle):
    # From a real DOM click to a changed selected node, not a paint-rate claim.
    result = p.evaluate(
        """async ids => {
          const times = [], slow = [];
          const observer = new PerformanceObserver(list => slow.push(...list.getEntries()));
          observer.observe({type:'longtask'});
          for(let i=0; i<40; ++i) {
            const node = document.querySelector('[data-testid=trace-step-' + ids[i % 2] + ']');
            if(node.getAttribute('aria-pressed') === 'true') throw Error('expected a different step');
            const clicked = performance.now();
            node.click();
            await Promise.resolve();
            if(node.getAttribute('aria-pressed') !== 'true') throw Error('selection did not update');
            times.push(performance.now()-clicked);
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
          observer.disconnect();
          times.sort((a,b) => a-b);
          return {median: times[19], p95: times[37], max: times[39], long_tasks: slow.length};
        }""",
        [middle, first],
    )
    print("40 topic switches, ms:", result, flush=True)


def audit(browser, url, course, ids, output, shots):
    first, other, middle, _ = ids
    for theme in THEMES:
        w = open_page(browser, url, course, theme, english=theme == "warm")
        p, t = w.page, w.tid
        if output and theme == "alabaster":
            Gallery(browser, url, output, shots).capture(p, "shot-graph")
        rows = []
        for width in (1440, 1180, 1024, 900, 768, 620, 390, 320):
            p.set_viewport_size(dict(width=width, height=960))
            if width == 620:
                t("pocket-device").click()
                t("pocket-desktop").click()
                t("priority-queue").wait_for()
                p.keyboard.press("Alt+3")
                open_graph(t)
                t("graph-trace").wait_for()
            rows.append(sample(w))
        t(f"trace-step-{middle}").focus()
        p.keyboard.press("Enter")
        expect(t("trace-condition")).to_contain_text("惯性参考系")
        rows.append(sample(w))
        t("trace-branch").select_option(str(other))
        expect(t("trace-condition")).to_contain_text("相对滑动")
        expect(t(f"trace-step-{first}")).to_have_count(0)
        rows.append(sample(w))
        t("trace-only-weak").click()
        expect(t("graph-topic")).to_have_count(2)
        t("graph-filter").fill("速度与位移")
        expect(t("graph-topic")).to_have_count(1)
        t("graph-topic").press("Enter")
        expect(t("trace-example")).to_contain_text("匀加速")
        rows.append(sample(w))
        if shots:
            p.screenshot(path=shots / f"graph-small-{theme}.png", full_page=True)
        for width in (320, 1440):
            p.set_viewport_size(dict(width=width, height=900))
            for tab, marker in (
                ("paths", "graph-path-list"),
                ("dag", f"graph-node-{first}"),
                ("mindmap", "graph-mindmap-canvas"),
                ("mermaid", "strict-mermaid-diagram"),
            ):
                t("graph-tab-" + tab).click()
                if tab == "dag":
                    t("dag-mode-all").click()
                t(marker).wait_for()
                rows.append(sample(w))
        print(
            theme,
            len(rows),
            "surfaces,",
            sum(r[0] for r in rows),
            "text samples,",
            min(r[1] for r in rows),
            "minimum,",
            sum(r[2] for r in rows),
            "controls",
            flush=True,
        )
        p.context.close()


def exercise(browser, url, course, ids, questions):
    w = open_page(browser, url, course, "crystal")
    p, t = w.page, w.tid
    first, _, middle, last = ids
    a, _, _, d = questions
    expect(t("trace-miss")).to_contain_text("审题漏条件")
    expect(t("trace-example")).to_contain_text("第 7 题")
    w.settle("trace-ready")
    measure_switches(p, first, middle)
    assert p.evaluate("""() => !performance.getEntriesByType('resource')
        .some(e=> /\\/(?:flow-|PrerequisiteMap-|konva-|react-konva-)/i.test(e.name))""")
    t("trace-condition").get_by_test_id("trace-source").click()
    expect(t("source-page-body").locator("mark")).to_contain_text("匀变速直线运动")
    p.keyboard.press("Escape")
    t("source-pane").wait_for(state="hidden")
    t("trace-formula").get_by_role("button", name="查看考点精华").click()
    expect(t("node-digest-drawer")).to_contain_text("速度与位移")
    p.keyboard.press("Escape")
    t("node-digest-drawer").wait_for(state="hidden")
    p.get_by_label("下一道错题").click()
    expect(t("trace-miss")).to_contain_text("公式遗忘")
    expect(t("trace-miss")).to_contain_text("匀加速")
    t("trace-retry").click()
    expect(t("practice-stem")).to_contain_text("匀加速")
    assert [item for item in w.actions if item["action"] == "drill"][-1][
        "question_id"
    ] == a

    open_graph(t, "paths")
    t("weak-trace").first.click()
    t(f"trace-step-{last}").wait_for()
    t("trace-repair").click()
    expect(t("practice-plan")).to_contain_text("还剩 2 题")
    expect(t("practice-stem")).to_contain_text("匀加速")

    for kind, check in (("rescue", "确认已知"), ("minimum", "还剩 2 题")):
        open_graph(t)
        t("trace-" + kind).click()
        expect(t("practice-plan")).to_contain_text(check)
        expect(t("practice-stem")).to_contain_text("制动距离")
        action = [a for a in w.actions if a["action"] == "drill"][-1]
        assert action["question_id"] == d and action["concept_id"] == last
        plan = [a for a in w.actions if a.get("plan") == kind][-1]
        assert plan["timezone"] == "Asia/Shanghai" and plan["scope_id"]
    assert not any(
        item["action"] in ("review", "grade", "t0_attempt", "start")
        for item in w.actions
    )

    open_graph(t, "dag")
    t("dag-mode-all").click()
    t(f"graph-node-digest-{first}").click()
    t("node-digest-drawer").wait_for()
    p.keyboard.press("Escape")
    t("node-digest-drawer").wait_for(state="hidden")
    t("graph-tab-trace").click()
    t(f"trace-step-{middle}").click()
    expect(t("trace-condition")).to_contain_text("惯性参考系")
    w.settle("trace-switched")

    t("trace-repair").click()
    expect(t("practice-stem")).to_contain_text("匀加速")
    t("practice-next-btn").click()
    t("practice-next-btn").click()
    t("practice-intuition-input").fill("先列出初速度、加速度与时间")
    t("practice-intuition-submit").click()
    t("practice-answer-input").fill("1")
    t("practice-grade-btn").click()
    t("practice-trace").click()
    expect(t("graph-trace").locator("h2")).to_have_text("速度与位移")
    expect(t("trace-example")).to_contain_text("匀加速")
    expect(t("trace-miss")).to_contain_text("0%")
    request = [item for item in w.actions if item.get("trace")][-1]
    assert request["concept_id"] == first and request["question_id"] == a
    assert len([item for item in w.actions if item["action"] == "grade"]) == 1
    assert not w.errors, w.errors
    print(
        "Trace → source, digest, weak link, drill, 3/15 min, DAG and grade → trace passed.",
        flush=True,
    )
    p.context.close()


def stress(browser, url, course, ids):
    """Measure a large source index separately from the four-theme sample."""
    first, _, middle, last = ids
    started = perf_counter()
    w = open_page(browser, url, course, "alabaster")
    p, t = w.page, w.tid
    expect(t(f"trace-step-{last}")).to_be_visible()
    print(
        "Dashboard, network idle and graph (ms)",
        round((perf_counter() - started) * 1000),
    )
    print(
        "Graph click to ready (ms)",
        p.evaluate("Math.round(performance.measure('ready','graph-open').duration)"),
    )
    expect(t("graph-topic")).to_have_count(40)
    print("Mounted 40 of 12004 topics, DOM nodes", p.locator("*").count(), sample(w))
    w.settle("trace-large")
    measure_switches(p, first, middle)
    t("graph-filter").fill("Sample 11999")
    expect(t("graph-topic")).to_have_count(1)
    t("graph-topic").click()
    expect(t("trace-step-11999")).to_be_visible()
    w.settle("trace-large-filtered")
    assert not w.errors, w.errors
    p.context.close()

    with closing(HTTPConnection(url.removeprefix("http://"), timeout=15)) as conn:
        for name, action, key, options in (
            ("dashboard", "dashboard", "weak_points", {}),
            ("index", "graph", "nodes", {}),
            ("trace", "graph", "steps", dict(trace=True, concept_id=last)),
            (
                "rescue",
                "graph",
                "queue",
                dict(trace=True, concept_id=last, plan="rescue"),
            ),
        ):
            times = []
            for _ in range(10):
                started = perf_counter()
                result = post(conn, action, course=course, **options)
                times.append((perf_counter() - started) * 1000)
                assert result[key]
                if key == "nodes":
                    assert len(result[key]) == 12004
            print(
                f"{name} 10 requests (ms) median {median(times):.2f} max {max(times):.2f}"
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", default="")
    parser.add_argument(
        "--output", type=Path, help="Optional directory for shot-graph.webp"
    )
    parser.add_argument("--shots", type=Path, help="Optional PNG previews")
    parser.add_argument(
        "--stress", action="store_true", help="Run only the 12,004-topic benchmark"
    )
    args = parser.parse_args()
    for output in (args.output, args.shots):
        if output:
            output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith(("NAIWA_COACH_", "CRAM_COACH_"))
        }
        env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
        course, ids, questions = json.loads(
            subprocess.check_output(
                [args.python, "-c", SEED, folder, "large" if args.stress else "small"],
                cwd=ROOT,
                env=env,
            )
        )
        with demo_server(args.python, folder, args.static) as url:
            browser = pw.chromium.launch(args=["--renderer-process-limit=2"])
            try:
                if args.stress:
                    stress(browser, url, course, ids)
                    return
                audit(browser, url, course, ids, args.output, args.shots)
                exercise(browser, url, course, ids, questions)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
