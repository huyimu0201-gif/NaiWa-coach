"""Release checks on the built UI. Run with Playwright + Pillow, add --host for WebView2."""
import argparse
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
COURSE = "基础力学"


def serve(folder):
    sys.path.insert(0, str(ROOT))
    from cram_coach import providers, service, web
    from wave3_graph_fixture import connect, seed

    seed(folder)
    with closing(connect(folder)) as db, db:
        db.execute("UPDATE concepts SET stars=CASE id WHEN 1 THEN 3 WHEN 2 THEN 2 ELSE 1 END")
    service.handle(folder, "save", values=dict(
        local_url="http://127.0.0.1:1/api", reasoning_provider="local",
        reasoning_model="fixture", index_provider="local", index_model="fixture",
    ))

    requests = 0

    def model(data, task, material, cancel, *, on_delta=None, **kwargs):
        nonlocal requests
        if task == "logic_canvas_generate":
            requests += 1
            if requests == 2:
                assert cancel.wait(30), "regeneration was not cancelled after reload"
                return {}
            assert "不可见=99" not in str(material)
            return dict(provider="local", text=json.dumps({"nodes": [
                dict(id=1, exam_weight="core", weight_reason="先修基础", logic_summary="先确定正方向。")
            ]}, ensure_ascii=False))
        assert task == "tutor_live", task
        on_delta("速度和位移的正方向应当一致。")
        cancel.wait(2.6)
        return dict(provider="offline", error_code="timeout", warning="CLI timeout")

    with patch.object(providers, "run", model), web.server(folder, 0) as app:
        worker = Thread(target=app.serve_forever, daemon=True)
        worker.start()
        print(app.server_port, flush=True)
        try:
            sys.stdin.readline()
        finally:
            app.shutdown()
            worker.join(5)


@contextmanager
def fixture(folder):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CRAM_COACH_", "NAIWA_COACH_"))}
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    with subprocess.Popen(
        [ROOT / ".venv/Scripts/python.exe", __file__, "--serve", folder],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, cwd=ROOT,
    ) as proc:
        try:
            yield f"http://127.0.0.1:{int(proc.stdout.readline())}"
        finally:
            proc.stdin.close()
            proc.wait(15)


def classroom(page):
    from playwright.sync_api import expect
    t = page.get_by_test_id
    t("live-example").wait_for()
    page.evaluate("document.fonts.ready")
    route = t("composer-route-pill")
    route.click()
    expect(t("composer-route-details")).to_be_visible()
    page.keyboard.press("Escape")
    expect(route).to_be_focused()
    expect(t("composer-route-details")).to_have_count(0)
    # Measure a reader in history, outside the 48px auto-follow zone at every DPI.
    t("live-transcript").evaluate("""thread => {
        const dock = document.querySelector('.nw-composer-dock').getBoundingClientRect();
        const pane = thread.closest('.nw-lesson-scroll');
        if (pane.getBoundingClientRect().bottom > dock.top + 0.5)
          throw Error('Composer overlaps the reading viewport');
        const end = thread.getBoundingClientRect().bottom + pane.scrollTop;
        pane.scrollTo({top: Math.min(112, end - dock.top - 80), behavior: 'instant'});
    }""")
    field = t("live-question-input")
    field.evaluate("e => e.focus({preventScroll:true})")
    page.wait_for_timeout(260)
    assert field.evaluate("e=>getComputedStyle(e,'::placeholder').opacity") == "0"
    field.evaluate("e=>e.blur()")
    t("live-prism-composer").evaluate("""dock => {
        const foot=dock.querySelector('.nw-composer-footer');
        const end=document.querySelector('[data-testid=live-transcript]').getBoundingClientRect().bottom;
        if (end - dock.getBoundingClientRect().top + 12 <= 48) throw Error('reader is following');
        const css=getComputedStyle(dock);
        if (!css.backdropFilter.includes('28px') ||
            getComputedStyle(document.documentElement).overflowAnchor !== 'none' ||
            getComputedStyle(foot).fontVariantNumeric !== 'tabular-nums') throw Error('dock CSS');
        window.samples=[];
        function record(){
          const box=dock.getBoundingClientRect();
          const pane = document.querySelector('.nw-lesson-scroll');
          samples.push([box.y,box.height,foot.getBoundingClientRect().height,pane.scrollTop,scrollY]);
        }
        record();
        window.sampleTimer=setInterval(record,16);
    }""")
    t("live-example").click()
    expect(t("live-stream")).to_contain_text("正方向")
    expect(t("live-thinking-status")).to_contain_text(re.compile(r"已用 [1-9]\d* 秒"))
    t("live-thinking-status").wait_for(state="detached")
    t("live-class").get_by_test_id("connection-recovery").wait_for()
    page.wait_for_timeout(400)
    samples = page.evaluate("clearInterval(sampleTimer);samples")
    differences = [max(column) - min(column) for column in zip(*samples)]
    assert samples[0][-2] > 0 and len(samples) > 20 and not any(differences), (
        differences, sorted(set(map(tuple, samples)))[:10])
    return dict(samples=len(samples), dock_y_height_footer_scroll_delta=differences)


def caption_contrast(image, caption):
    from phase3_prism import contrast

    # Dense glyphs cover most of the text box. Sample the pill's solid padding.
    rect = caption.locator("rect").bounding_box()
    text = caption.locator("text").bounding_box()
    scale = image.info["scale"]
    fill = image.getpixel((
        round((rect["x"] + rect["width"] / 2) * scale),
        round((rect["y"] + rect["height"] * 0.1) * scale),
    ))
    return max(
        contrast(fill, image.getpixel((x, y)))
        for x in range(round(text["x"] * scale), round((text["x"] + text["width"]) * scale))
        for y in range(round(text["y"] * scale), round((text["y"] + text["height"]) * scale))
    )


def exercise(page, url, theme, out, first, hwnd):
    from playwright.sync_api import expect
    from phase3_prism import resize, screenshot, text_contrast

    t = page.get_by_test_id
    page.goto(f"{url}/?no_onboarding=1&theme={theme}", wait_until="domcontentloaded")
    t("dashboard-primary-cta").wait_for()
    expect(page.locator("html")).to_have_attribute("data-theme", theme)
    t("nav-practice").click()
    t("review-open-graph").click()
    expect(t("graph-tab-repair")).to_have_attribute("aria-pressed", "true")
    t("graph-tab-mindmap").click()
    expect(page.locator(".nw-logic-node")).to_have_count(4)
    if first:
        for key, count in (("core", 1), ("weak", 2), ("cross", 4), ("all", 4)):
            t("logic-filter-" + key).click()
            expect(page.locator(".nw-logic-node")).to_have_count(count)
        page.once("dialog", lambda d: d.accept())
        t("logic-generate").click()
        expect(page.locator(".nw-logic-footer")).to_contain_text("AI 画布", timeout=12000)
        page.once("dialog", lambda d: d.accept())
        t("logic-generate").click()
        t("logic-cancel").wait_for()
        page.reload(wait_until="domcontentloaded")
        t("dashboard-primary-cta").wait_for()
        t("nav-practice").click()
        t("review-open-graph").click()
        t("graph-tab-mindmap").click()
        t("logic-cancel").click()
        t("logic-generate").wait_for()
        expect(page.locator(".nw-logic-footer")).to_contain_text("AI 画布")
        # Cancellation posts a four-second status toast. Its two dismissal
        # frames are user feedback, so finish that interaction before idling.
        notice = page.locator("[data-sonner-toast]").filter(has_text="后台任务已取消")
        notice.wait_for()
        page.mouse.move(1, 1)
        notice.wait_for(state="detached")
    t("logic-fullscreen").click()
    expect(t("logic-canvas")).to_have_attribute("data-fullscreen", "true")
    assert page.locator("html").get_attribute("data-native-overlay") is None
    assert page.evaluate("""() => {
      const root=document.documentElement;
      if (!root.hasAttribute('data-native-frame')) return true;
      const expected=getComputedStyle(root).getPropertyValue('--window-surface').trim();
      const rgb=expected.slice(1).match(/../g).map(hex=>parseInt(hex,16));
      return getComputedStyle(document.querySelector('.nw-logic-header')).backgroundColor
        === 'rgb(' + rgb.join(', ') + ')';
    }""")
    t("logic-node-1").hover()
    caption = page.locator(".nw-logic-edge-pill").first
    expect(caption).to_be_visible()
    assert page.locator(".nw-logic-header button").evaluate_all("""buttons => buttons.every(b=>{
      const r=b.getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && (r.top>=60 || r.right<=innerWidth-138);
    })""")
    # The host samples interaction frames for 1200 ms after the last click.
    # Use the same settling interval as the independent Prism idle test.
    page.wait_for_timeout(2200)
    assert page.evaluate("document.visibilityState === 'visible' && document.hasFocus()")
    before = page.evaluate("window.idleFrames = []; window.framesCount")
    page.wait_for_timeout(3000)
    idle = page.evaluate("window.framesCount") - before
    assert before > 0 and idle == 0, (before, idle, page.evaluate("window.idleFrames.slice(0, 4)"))
    image = screenshot(page)
    image.save(out / (theme + ".png"))
    ratios = {}
    for weight in ("core", "key", "context"):
        node = page.locator(f'.nw-logic-node[data-weight="{weight}"]').first
        for selector in (".nw-logic-weight", "strong", ".nw-logic-progress"):
            ratios[weight + "." + selector.lstrip(".")] = round(text_contrast(image, node.locator(selector)), 3)
    ratios["cross"] = round(caption_contrast(image, caption), 3)
    assert min(ratios.values()) >= 3, ratios
    t("logic-node-1").click()
    expect(t("logic-focus")).to_contain_text("速度与位移")
    expect(t("logic-focus").get_by_test_id("versioned-cite-pill")).to_be_visible()
    page.mouse.move(1, 1)
    expect(page.locator('.nw-logic-link[data-linked="true"]').first).to_be_visible()
    expect(caption).to_be_visible()
    page.screenshot(path=out / (theme + "-focus.png"))
    if first:
        t("logic-focus").get_by_test_id("versioned-cite-pill").click()
        expect(t("source-page-body")).to_contain_text("正方向")
        expect(page.locator("html")).to_have_attribute("data-native-overlay", "true")
        page.keyboard.press("Escape")
        t("source-reader").wait_for(state="detached")
        expect(t("logic-canvas")).to_have_attribute("data-fullscreen", "true")
        assert page.locator("html").get_attribute("data-native-overlay") is None
    page.keyboard.press("Escape")
    expect(t("logic-canvas")).to_have_attribute("data-fullscreen", "false")
    expect(t("logic-focus")).to_be_visible()
    if first:
        t("logic-learn").click()
        t("live-class").wait_for()
        page.keyboard.press("Alt+4")
        t("library-courses").click()
        t("course-logic-canvas-" + COURSE).click()
        t("logic-node-1").dblclick()
    else:
        t("logic-learn").click()
    # The short fixture fits on a full screen. Use a shorter window to scroll back.
    resize(page, hwnd, 1440, 560)
    result = classroom(page)
    page.screenshot(path=out / (theme + "-class.png"))
    assert page.evaluate("window.violations") == 0
    return dict(theme=theme, idle_raf_3s=idle, contrast=ratios, **result)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--serve", type=Path)
    parser.add_argument("--host", action="store_true")
    parser.add_argument("--output", type=Path, default=ROOT / "build/v710")
    opts = parser.parse_args()
    if opts.serve:
        return serve(opts.serve)
    from phase3_prism import THEMES, browser_page, resize, sync_playwright
    if node := shutil.which("node"):
        os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", node)
    host = ROOT / "build/webview2/host/NaiWa.Window.exe" if opts.host else None
    out = opts.output / ("webview" if host else "chrome")
    out.mkdir(parents=True, exist_ok=True)
    with (TemporaryDirectory(ignore_cleanup_errors=True) as tmp, fixture(Path(tmp) / "study") as url,
          sync_playwright() as pw, browser_page(pw, url, Path(tmp), host) as (page, hwnd)):
        errors, rows = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(10000)
        page.add_init_script("""{
            localStorage.cc_course='基础力学'; localStorage.cc_lang='zh';
            localStorage.cc_theme=new URLSearchParams(location.search).get('theme')||'obsidian';
            const raf=window.requestAnimationFrame.bind(window);
            window.framesCount=0;window.violations=0;
            document.addEventListener('securitypolicyviolation',()=>window.violations++);
            window.requestAnimationFrame=fn=>{
              if(window.idleFrames && window.idleFrames.length<4)
                window.idleFrames.push([performance.now(),fn.name,new Error().stack]);
              return raf(t=>{window.framesCount++;fn(t)});
            };
        }""")
        try:
            for i, theme in enumerate(THEMES):
                resize(page, hwnd, 1440, 900)
                page.emulate_media(reduced_motion="no-preference")
                result = exercise(page, url, theme, out, not i, hwnd)
                assert not errors, errors
                print(result, flush=True)
                rows.append(result)
            (out / "measurements.json").write_text(json.dumps(rows, indent=2), encoding="utf8")
        except Exception:
            print(page.locator("body").inner_text()[-1400:], errors, flush=True)
            page.screenshot(path=out / "failure.png")
            raise


if __name__ == "__main__":
    main()
