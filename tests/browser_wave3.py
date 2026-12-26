"""Exercise drawing, image recall and isolation against disposable local databases.

Run with Playwright Python and --python pointing at the backend interpreter.
Only the synthetic circuit below and the bundled Orbit demo are used.
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
from pathlib import Path
import re
import sqlite3
import sys
from contextlib import closing
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

from bench_v5 import demo_server
from browser_surfaces import GEOMETRY, THEMES
from browser_wave2 import CONTRAST, Workspace
from capture_readme import Gallery

ROOT = Path(__file__).resolve().parents[1]
DIAGRAM = r"""() => {
  const c = document.createElement('canvas');
  c.width = 1400; c.height = 510;
  const p = c.getContext('2d');
  p.fillStyle = 'white'; p.fillRect(0,0,1400,510);
  function line(points, color = '#264c63', width = 7) {
    p.beginPath();
    points.forEach(([x,y], i) => i ? p.lineTo(x,y) : p.moveTo(x,y));
    p.lineWidth = width; p.lineCap = 'round'; p.lineJoin='round';
    p.strokeStyle = color; p.stroke();
  }
  function label(t,x,y,size=40,color='#16384c') {
    p.textAlign = 'center'; p.fillStyle = color;
    p.font = 'bold ' + size + 'px Arial'; p.fillText(t,x,y);
  }
  function resistor(x,n,v) {
    const points = [[x-143,180],[x-118,180]];
    for (let i=0;i<9;i++) points.push([x-104+i*26, i%2===0 ? 148 : 212]);
    points.push([x+118,180],[x+143,180]); line(points, '#0b705e', 8);
    label('R'+n,x,98,40,'#0b705e'); label(v,x,298,53);
  }
  line([[134,238],[134,180],[304,180]]);
  line([[590,180],[812,180]]);line([[1098,180],[1266,180],[1266,405],[134,405],[134,286]]);
  line([[80,238],[188,238]],'#b03a4d',10);
  line([[106,286],[162,286]],'#264c63',8);
  label('+',65,205,40,'#b03a4d');label('12 V',226,290,36);
  label('I = 2 A',700,475,38,'#31546a');
  line([[790,405],[845,405]],'#b03a4d',8);
  line([[820,383],[789,405],[820,427]],'#b03a4d',8);
  resistor(447,1,'2 Ω'); resistor(955,2,'4 Ω');
  return c.toDataURL().split(',')[1];
}"""

JS_RESOURCES = r"""() => performance.getEntriesByType('resource')
  .filter(entry=>entry.name.split('?')[0].endsWith('.js'))
  .map(entry=>[entry.name.split('/').pop(),entry.decodedBodySize])"""

READ_DRAFTS = """() => new Promise((resolve,reject)=>{
  const open=indexedDB.open('naiwa-drawings');
  open.onsuccess=()=>{
    const db=open.result;
    const read=db.transaction('drafts').objectStore('drafts').getAllKeys();
    read.onsuccess=()=>{db.close(); resolve(read.result)};
    read.onerror=()=>reject(read.error);
  };
  open.onerror=()=>reject(open.error);
})"""


def start(page, url):
    work = Workspace(page, url, None)
    page.set_default_timeout(12000)
    page.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    return work


def draw(page, element, points):
    element.evaluate("el=>el.scrollIntoView({block:'center',behavior:'instant'})")
    box = element.bounding_box()
    assert box and box["width"] > 120 and box["height"] > 40, box
    for i, (x, y) in enumerate(points):
        page.mouse.move(
            box["x"] + box["width"] * x,
            box["y"] + box["height"] * y,
            steps=3 if i else 1,
        )
        if not i:
            page.mouse.down()
    page.mouse.up()


def touch_stroke(page, surface):
    surface.evaluate("el => el.scrollIntoView({block:'center', behavior:'instant'})")
    box = surface.bounding_box()
    cdp = page.context.new_cdp_session(page)
    for i in range(12):
        cdp.send(
            "Input.dispatchTouchEvent",
            {
                "type": "touchMove" if i else "touchStart",
                "touchPoints": [
                    {
                        "x": box["x"] + box["width"] * (0.15 + i * 0.055),
                        "y": box["y"] + box["height"] * (0.25 + i * 0.03),
                    }
                ],
            },
        )
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    cdp.detach()


def artwork(page):
    return dict(
        name="diagram.png",
        mimeType="image/png",
        buffer=base64.b64decode(page.evaluate(DIAGRAM)),
    )


def figures(t, page, mode="all"):
    t("occlusion-create").click()
    t("occlusion-file").set_input_files(artwork(page))
    board = t("occlusion-board")
    board.locator("canvas").first.wait_for()
    t("occlusion-prompt").fill("串联电路中，问号处的电阻是多少？")
    t("occlusion-mode-" + mode).click()
    draw(page, board, [(0.236, 0.46), (0.402, 0.655)])
    t("mask-label-0").fill("2 Ω")
    draw(page, board, [(0.764, 0.655), (0.6, 0.46)])
    t("mask-label-1").fill("4 Ω")
    t("mask-undo").click()
    expect(t("mask-label-1")).to_have_count(0)
    t("mask-redo").click()
    expect(t("mask-label-1")).to_have_value("4 Ω")


def sample(page, title, rows, *, idle=False):
    page.evaluate("document.fonts.ready")
    page.wait_for_timeout(360)
    if idle:
        page.locator("[data-sonner-toast]").first.wait_for(state="detached")
        page.wait_for_timeout(800)
        page.evaluate("window.rafCalls=0")
        page.wait_for_timeout(1100)
        assert page.evaluate("window.rafCalls") == 0, title
    text, layout = page.evaluate(CONTRAST), page.evaluate(GEOMETRY)
    assert text["checked"] and not text["failures"], (title, text)
    assert layout["controls"] and not layout["issues"], (title, layout)
    rows.append([title, text["checked"], text["min"], layout["controls"]])


def strokes(page):
    t = page.get_by_test_id
    surface = t("ink-surface")
    surface.locator("canvas").first.wait_for()
    # A short, hand-drawn calculation. Includes changes of direction and pen-up.
    for path in [
        [
            (10, 23),
            (13, 19),
            (16, 21),
            (15, 28),
            (12, 30),
            (16, 30),
            (17, 35),
            (16, 40),
            (12, 43),
            (9, 40),
        ],
        [(21, 25), (27, 38)],
        [(21, 38), (27, 25)],
        [(36, 19), (32, 35), (41, 35)],
        [(39, 22), (38, 43)],
        [(46, 29), (54, 29)],
        [(46, 35), (54, 35)],
        [(60, 26), (63, 20), (62, 43)],
        [(68, 24), (72, 19), (75, 20), (76, 25), (74, 29), (67, 42), (76, 42)],
    ]:
        draw(page, surface, [(x / 100, y / 100) for x, y in path])
    t("scratch-mark").click()
    draw(page, surface, [(0.57, 0.4), (0.79, 0.39)])
    t("scratch-pen").click()
    expect(surface).to_have_attribute("data-strokes", "10")
    return surface


def measure(browser, url, static):
    index = (static / "index.html").read_text("utf8")
    direct = [
        static / path for path in re.findall(r'(?:src|href)="/([^"]+\.js)"', index)
    ]
    sizes = [f.stat().st_size for f in direct]
    zipped = sum(len(gzip.compress(f.read_bytes(), compresslevel=9)) for f in direct)
    print("HTML JS", len(direct), sum(sizes), "gzip", zipped)
    assert sum(sizes) <= 398806 and zipped <= 120486
    sw = (static / "sw.js").read_text("utf8")
    cache = re.findall(r"""['"](/[^'"]*)['"]""", sw.split("];", 1)[0])
    assert len(cache) == len(set(cache)) and len(cache) > 20
    assert '/markdown.js' not in cache  # This legacy module is not a pocket dependency.
    size = sum((static / (name[1:] or "index.html")).stat().st_size for name in cache)
    print("offline shell", len(cache), size)
    assert size < 2971953 and not re.search(
        "konva|Occlusion|Scratchpad|DesktopWorkspace", " ".join(cache), re.I
    )
    for width, marker, budget in [
        (1440, "priority-queue", 637496),
        (390, "pocket-card", 477542),
    ]:
        page = browser.new_page(
            viewport=dict(width=width, height=900), service_workers="block"
        )
        work = start(page, url)
        work.tid(marker).wait_for()
        page.wait_for_timeout(1300)
        requests = page.evaluate(JS_RESOURCES)
        total = sum(item[1] for item in requests)
        print(width, "initial JS", len(requests), total, flush=True)
        assert total <= budget and all(b > 0 for _, b in requests), requests
        assert not re.search(
            "konva|Occlusion|Scratchpad|\\bBoard-", json.dumps(requests), re.I
        )
        if width == 390:
            assert not re.search("DesktopWorkspace|motion-|flow-", json.dumps(requests))
            assert all(
                "/assets/" + name in cache or "/" + name in cache
                for name, _ in requests
            )
        assert not work.errors, work.errors
        page.context.close()


def exercise(browser, url, data, shots):
    rows = []
    page = browser.new_context(
        viewport=dict(width=1440, height=1240),
        device_scale_factor=2 if shots else 1,
        has_touch=True,
    ).new_page()
    work = start(page, url)
    t = work.tid
    capture = Gallery(browser, url, shots, None) if shots else None
    page.on("pageerror", lambda e: print("page error", str(e), flush=True))
    page.on(
        "console",
        lambda m: print("console", m.text[:250], flush=True)
        if m.type == "error"
        else None,
    )
    course = "Orbit"

    def grade_counts():
        with closing(sqlite3.connect(data / "study.sqlite")) as db:
            return tuple(
                db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                for table in ("review_logs", "attempts", "t0_events")
            )

    logs, attempts, t0 = grade_counts()
    first = work.post("exam_lock", course=course)["scope_id"]
    t("nav-practice").click()
    t("practice-start-btn").click()
    t("practice-stem").wait_for()
    assert not re.search(
        "konva|Occlusion|Scratchpad", json.dumps(page.evaluate(JS_RESOURCES)), re.I
    )
    marks = len(work.actions)
    t("scratch-toggle").click()
    surface = strokes(page)
    t("scratch-undo").click()
    expect(surface).to_have_attribute("data-strokes", "9")
    t("scratch-redo").click()
    t("scratch-clear").click()
    expect(surface).to_have_attribute("data-strokes", "0")
    t("scratch-undo").click()
    expect(surface).to_have_attribute("data-strokes", "10")
    for action in work.actions[marks:]:
        assert action["action"] not in {
            "review",
            "start",
            "grade",
            "study_cards",
            "t0_attempt",
        }
    await_keys = page.evaluate(READ_DRAFTS)
    assert (
        len(await_keys) == 1
        and await_keys[0][0] == first
        and await_keys[0][1].startswith("q:")
    )
    await_canvas = json.dumps(page.evaluate(JS_RESOURCES))
    assert "react-konva" in await_canvas and "OcclusionEditor" not in await_canvas
    page.evaluate("window.scrollTo(0,0)")
    sample(page, "paper", rows, idle=True)
    if capture:
        capture.capture(page, "shot-scratchpad")
    t("scratch-toggle").click()
    t("scratch-toggle").click()
    expect(surface).to_have_attribute("data-strokes", "10")
    annotate = t("scratchpad").get_by_role("button", name="在题图上写")
    annotate.click()
    t("scratchpad").locator("img").wait_for()
    expect(surface).to_have_attribute("data-strokes", "0")
    touch_stroke(page, surface)
    expect(surface).to_have_attribute("data-strokes", "1")
    page.keyboard.press("Control+z")
    expect(surface).to_have_attribute("data-strokes", "0")
    page.keyboard.press("Control+y")
    expect(surface).to_have_attribute("data-strokes", "1")
    t("scratch-erase").click()
    touch_stroke(page, surface)
    expect(surface).to_have_attribute("data-strokes", "2")
    assert len(page.evaluate(READ_DRAFTS)) == 2
    annotate.click()
    expect(surface).to_have_attribute("data-strokes", "10")
    t("practice-tab-fsrs").click()
    figures(t, page)
    sample(page, "editor", rows, idle=True)
    t("occlusion-preview").click()
    expect(t("mask-label-0")).to_have_count(0)
    t("occlusion-preview").click()
    if capture:
        page.set_viewport_size(dict(width=1440, height=1240))
        page.evaluate("window.scrollTo(0,0)")
        capture.capture(page, "shot-occlusion-editor")
    # Draft and undo stack are bound to the selected image and not to its name.
    t("occlusion-editor").get_by_label("关闭制卡").click()
    t("occlusion-create").click()
    t("occlusion-file").set_input_files(artwork(page))
    expect(t("mask-label-1")).to_have_value("4 Ω")
    with page.expect_response("**/api/study-cards") as saved:
        t("occlusion-save").click()
    assert saved.value.ok, saved.value.text()[:170]
    ids = saved.value.json()["card_ids"]
    assert len(ids) == 2
    t("occlusion-review").locator("canvas").first.wait_for()
    assert not t("fsrs-card").locator("img").count()
    expect(t("fsrs-card")).not_to_contain_text("2 Ω")
    expect(t("fsrs-card")).not_to_contain_text("4 Ω")
    expect(t("occlusion-review")).to_have_attribute("data-mode", "all")
    sample(page, "hidden", rows, idle=True)
    if capture:
        page.set_viewport_size(dict(width=1440, height=1140))
        page.evaluate("window.scrollTo(0,0)")
        capture.capture(page, "shot-occlusion")
    t("fsrs-card").locator("textarea").fill("2 Ω")
    t("fsrs-card-front").click()
    page.keyboard.press("Space")
    expect(t("occlusion-verdict")).to_contain_text("一致")
    expect(t("fsrs-card-back")).not_to_contain_text("4 Ω")
    sample(page, "answer", rows, idle=True)
    with page.expect_response(
        lambda r: r.url.endswith("/api")
        and r.request.post_data_json.get("action") == "review"
    ) as review:
        page.keyboard.press("4")
    assert review.value.json()["independent"]
    payload = review.value.request.post_data_json
    assert (
        payload["scope_id"] == first
        and payload["card_id"] == ids[0]
        and payload["card_version"]
    )
    assert not re.search(
        "masks|media_id|image|points|stroke|2 Ω",
        json.dumps(payload, ensure_ascii=False),
    )
    expect(t("occlusion-review")).to_have_attribute("data-target", "1")
    t("fsrs-card").locator("textarea").fill("2 Ω")
    t("fsrs-flip-btn").click()
    expect(t("fsrs-rate-4")).to_be_disabled()
    t("fsrs-card-front").click()
    page.keyboard.press("4")
    expect(t("fsrs-card-back")).to_be_visible()
    page.keyboard.press("1")
    t("fsrs-last-due").wait_for()
    t("occlusion-create").wait_for()
    figures(t, page, "one")
    t("occlusion-save").click()
    expect(t("occlusion-review")).to_have_attribute("data-mode", "one")
    t("fsrs-flip-btn").click()
    expect(t("fsrs-rate-4")).to_be_disabled()
    assert grade_counts() == (logs + 2, attempts, t0), (
        logs,
        attempts,
        t0,
        grade_counts(),
    )
    assert not any(
        a.get("task") in {"vision_solve", "page_recognize", "grade"}
        for a in work.actions
    )
    # A second live tab starts a real closed exam, hiding all content in this tab.
    other = page.context.new_page()
    second = start(other, url)
    u = second.tid
    u("nav-mock").click()
    u("mock-mode-closed").click()
    u("mock-create-btn").click()
    u("mock-active-exam").wait_for()
    expect(t("occlusion-review")).to_have_count(0)
    expect(t("nav-practice")).to_be_disabled()
    blocked = page.request.post(
        url + "/api/study-cards", data={"course": course, "scope_id": first}
    )
    assert blocked.status == 423
    u("mock-submit-btn").click()
    u("mock-report").wait_for(timeout=20000)
    assert not second.errors, second.errors
    other.close()
    page.bring_to_front()
    page.reload(wait_until="networkidle")
    t("util-backups").click()
    t("snapshot-create").click()
    manual = page.locator("article").filter(has_text="手动快照").first
    manual.wait_for()
    t("library-courses").click()
    t("library-course").filter(has_text="Orbit").get_by_test_id("course-rename").click()
    t("course-confirm-input").fill("Circuits")
    t("course-confirm").click()
    expect(t("course-switcher")).to_contain_text("Circuits")
    assert work.post("exam_lock", course="Circuits")["scope_id"] == first
    t("nav-practice").click()
    t("scratch-toggle").click()
    expect(surface).to_have_attribute("data-strokes", "10")
    t("scratch-redo").click()
    expect(surface).to_have_attribute("data-strokes", "0")
    t("util-backups").click()
    manual.get_by_test_id("snapshot-choose").click()
    t("snapshot-confirm").click()
    t("restore-undo").wait_for()
    if "Orbit" not in t("course-switcher").inner_text():
        t("course-switcher").click()
        page.locator(".nw-course-option").filter(has_text="Orbit").click()
    expect(t("course-switcher")).to_contain_text("Orbit")
    assert work.post("exam_lock", course=course)["scope_id"] != first
    assert not page.evaluate(READ_DRAFTS)
    assert (
        work.post("review_queue", course=course, focus_card_id=ids[0])["cards"][0][
            "anchor"
        ]["mode"]
        == "all"
    )
    t("nav-practice").click()
    t("scratch-toggle").click()
    surface.locator("canvas").first.wait_for()
    expect(surface).to_have_attribute("data-strokes", "0")
    expect(t("scratch-redo")).to_be_disabled()
    assert not work.errors, work.errors
    print("draw, undo, redo, grading, lock, rename, restore, idle", rows)
    page.context.close()


def surfaces(browser, url):
    for i, theme in enumerate(THEMES):
        canvas_theme(browser, url, i, theme)


def canvas_theme(browser, url, i, theme):
    rows = []
    page = browser.new_page(viewport=dict(width=1440, height=980))
    work = Workspace(page, url, None)
    page.set_default_timeout(16000)
    page.add_init_script(f"localStorage.cc_theme='{theme}'")
    page.goto(url, wait_until="networkidle")
    t = work.tid
    expect(page.locator("html")).to_have_attribute("data-theme", theme)

    def check(state, marker):
        for width in (1440, 1024, 768, 390, 320):
            page.set_viewport_size(dict(width=width, height=870))
            t(marker).wait_for()
            sample(page, f"{theme}/{state}/{width}", rows)
            assert page.locator(".nw-board canvas").first.evaluate(
                "node=>node.clientWidth>100 && node.getBoundingClientRect().right <= innerWidth+1"
            ), (theme, state, width)
        page.set_viewport_size(dict(width=1440, height=980))

    t("nav-practice").click()
    t("scratch-toggle").click()
    t("ink-surface").locator("canvas").first.wait_for()
    draw(page, t("ink-surface"), [(0.32, 0.28), (0.50, 0.5), (0.65, 0.15)])
    check("ink", "ink-surface")
    expect(t("ink-surface")).to_have_attribute("data-strokes", "1")
    t("practice-tab-fsrs").click()
    figures(t, page, "one" if i % 2 else "all")
    t("occlusion-prompt").fill("找出被遮住的电阻值 · " + str(i + 1))
    check("create", "occlusion-board")
    t("occlusion-preview").click()
    check("preview", "occlusion-board")
    t("occlusion-preview").click()
    t("occlusion-save").click()
    t("occlusion-review").locator("canvas").first.wait_for()
    check("hidden", "occlusion-review")
    t("fsrs-card").locator("textarea").fill("6 Ω")
    t("fsrs-flip-btn").click()
    expect(t("fsrs-rate-4")).to_be_disabled()
    check("wrong", "occlusion-verdict")
    assert not work.errors, work.errors
    print(
        theme,
        len(rows),
        "states",
        sum(r[1] for r in rows),
        "text samples",
        min(r[2] for r in rows),
        "min",
        sum(r[3] for r in rows),
        "controls",
        flush=True,
    )
    page.context.close()


def same_name(browser, url):
    page = browser.new_page(viewport=dict(width=1280, height=980))
    work = start(page, url)
    t = work.tid
    course = "Orbit"
    old = work.post("exam_lock", course=course)["scope_id"]
    t("nav-practice").click()
    t("practice-tab-fsrs").click()
    figures(t, page)
    initial = page.evaluate(READ_DRAFTS)
    assert len(initial) == 1 and initial[0][0] == old
    changed = page.evaluate(DIAGRAM.replace("12 V", "24 V"))
    t("occlusion-file").set_input_files(
        dict(name="diagram.png", mimeType="image/png", buffer=base64.b64decode(changed))
    )
    expect(t("mask-label-0")).to_have_count(0)
    t("occlusion-board").locator("canvas").first.wait_for()
    expect(t("mask-undo")).to_be_disabled()
    tall = page.evaluate("""() => {
        const canvas = document.createElement('canvas');
        canvas.width=320; canvas.height=6000;
        return canvas.toDataURL().split(',')[1];
    }""")
    t("occlusion-file").set_input_files(
        dict(name="scan.png", mimeType="image/png", buffer=base64.b64decode(tall))
    )
    expect(t("occlusion-board").locator("canvas").first).to_have_css("height", "1200px")
    # Explicit ClipboardEvent, without modifying the system clipboard.
    assert page.evaluate(
        """image => {
        const clipboardData=new DataTransfer();
        const bytes=Uint8Array.from(atob(image),c=>c.charCodeAt(0));
        clipboardData.items.add(new File([bytes], 'diagram.png', {type:'image/png'}));
        return !document.body.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    }""",
        page.evaluate(DIAGRAM),
    )
    expect(t("mask-label-1")).to_have_value("4 Ω")
    assert not page.locator("[aria-modal=true]").count()
    # Another client replaces the course while this editor is still open.
    work.post("course_delete", course=course, confirm=course)
    work.post("setup", course=course)
    assert work.post("exam_lock", course=course)["scope_id"] != old
    page.reload(wait_until="networkidle")
    t("nav-practice").click()
    t("practice-tab-fsrs").click()
    t("occlusion-create").click()
    t("occlusion-file").set_input_files(artwork(page))
    t("occlusion-board").locator("canvas").first.wait_for()
    expect(t("mask-label-0")).to_have_count(0)
    expect(t("mask-undo")).to_be_disabled()
    assert not work.errors, work.errors
    print("same filename with new bytes, same course name with new scope, no old masks")
    page.context.close()


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--python", default=sys.executable)
    args.add_argument("--static", type=Path, default=ROOT / "cram_coach/static")
    args.add_argument("--output", type=Path)
    options = args.parse_args()
    if options.output:
        options.output.mkdir(exist_ok=True, parents=True)
    with (
        TemporaryDirectory() as temp,
        demo_server(options.python, temp, str(options.static.resolve())) as url,
        sync_playwright() as pw,
    ):
        browser = pw.chromium.launch()
        try:
            measure(browser, url, options.static)
            exercise(browser, url, Path(temp), options.output)
            surfaces(browser, url)
            same_name(browser, url)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
