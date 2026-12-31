"""Run the Prism keyboard, geometry and screenshot gates on an isolated demo.

Run with a Python that has Playwright + Pillow. The app uses its own .venv.
By default this tests the built UI. --dev starts a separate Vite instance.
--host PATH runs the same tests in a disposable WebView2 desktop profile.
--idle separately probes a live specular rim under standard motion.
"""

import argparse
from contextlib import contextmanager
import ctypes as ct
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.parse import urlparse

from PIL import Image
from playwright.sync_api import expect, sync_playwright

from bench_v5 import ROOT, demo_server

THEMES = ("alabaster", "obsidian", "crystal", "warm")
SIZES = ((1440, 900), (1055, 844), (854, 694), (720, 844))


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_port(proc, port):
    deadline = monotonic() + 30
    while proc.poll() is None and monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                return
        except OSError:
            sleep(0.1)
    raise RuntimeError(f"Process {proc.pid} did not open port {port}")


@contextmanager
def frontend(url, dev):
    if not dev:
        yield url
        return
    port = free_port()
    env = {**os.environ, "NAIWA_COACH_PORT": str(urlparse(url).port)}
    proc = subprocess.Popen(
        [
            shutil.which("node"),
            "node_modules/vite/bin/vite.js",
            "--port",
            str(port),
            "--strictPort",
        ],
        cwd=ROOT / "web",
        env=env,
        stdout=subprocess.DEVNULL,
    )
    try:
        wait_port(proc, port)
        yield f"http://127.0.0.1:{port}"
    finally:
        proc.terminate()
        proc.wait(15)


@contextmanager
def browser_page(pw, url, folder, host):
    if not host:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        try:
            yield browser.new_page(viewport={"width": 1440, "height": 900}), None
        finally:
            browser.close()
        return
    from check_desktop import quit_window, windows

    ct.windll.user32.SetThreadDpiAwarenessContext(ct.c_void_p(-4))

    port = free_port()
    env = {
        **os.environ,
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1",
    }
    proc = subprocess.Popen(
        [host, url + "/?no_onboarding=1", str(folder / "WebView"), "--wait-for-owner"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        env=env,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    hwnd = None
    try:
        proc.stdin.write(b"start\n")
        proc.stdin.flush()
        wait_port(proc, port)
        browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
        context = browser.contexts[0]
        page = context.pages[0] if context.pages else context.wait_for_event("page")
        page.wait_for_url(url + "/**")
        # WebView2 may also own visible IME indicator windows on this desktop.
        hwnd = next(h for h, _, _, title in windows({proc.pid}) if title.startswith("NaiWa Coach"))
        yield page, hwnd
    finally:
        if hwnd and proc.poll() is None:
            quit_window(hwnd)
        proc.stdin.close()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(5)


def resize(page, hwnd, width, height):
    if hwnd:
        user = ct.windll.user32
        user.ShowWindow(hwnd, 9)  # SW_RESTORE
        # Match the viewport in CSS pixels, accounting for the native grip and DPI.
        for _ in range(4):
            w, h, ratio = page.evaluate("[innerWidth,innerHeight,devicePixelRatio]")
            if (w, h) == (width, height):
                break
            from ctypes.wintypes import RECT

            rect = RECT()
            assert user.GetWindowRect(hwnd, ct.byref(rect))
            new_w = round(rect.right - rect.left + (width - w) * ratio)
            new_h = round(rect.bottom - rect.top + (height - h) * ratio)
            assert user.SetWindowPos(hwnd, 0, 0, 0, new_w, new_h, 0x0014)
            page.wait_for_timeout(200)
    else:
        page.set_viewport_size({"width": width, "height": height})
    page.wait_for_function(
        "([w,h])=>innerWidth===w && innerHeight===h", arg=[width, height]
    )


def luminance(color):
    rgb = [c / 255 for c in color[:3]]
    channels = [
        v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb
    ]
    return sum(a * b for a, b in zip(channels, (0.2126, 0.7152, 0.0722)))


def contrast(a, b):
    l1, l2 = luminance(a), luminance(b)
    return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)


def screenshot(page):
    page.evaluate("document.fonts.ready")
    # Measure physical pixels. Rescaling a one-device-pixel stroke to a CSS
    # pixel at 150% DPI would mix it with the field fill.
    image = Image.open(BytesIO(page.screenshot(scale="device"))).convert("RGB")
    image.info["scale"] = page.evaluate("devicePixelRatio")
    return image


def pixels(image, locator, field=False):
    box = locator.bounding_box()
    scale = image.info["scale"]
    x = round((box["x"] + box["width"] / 2) * scale)
    y = round(box["y"] * scale)
    outer = image.getpixel((x, y - round(7 * scale)))
    inner = image.getpixel((x, y + round(4 * scale)))
    # Midpoint of the top edge is away from rounded corners and SVG icons.
    if field:
        line = image.getpixel((x, y))
        return min(contrast(line, outer), contrast(line, inner))
    line = image.getpixel((x, y - round(4 * scale)))
    return min(contrast(line, outer), contrast(line, image.getpixel((x, y - 1))))


def text_contrast(image, locator):
    # Only text spans, no icons or borders. Use the interior of a solid
    # glyph and the median background of the same composited text box.
    box = locator.bounding_box()
    scale = image.info["scale"]
    left, top = round(box["x"] * scale), round(box["y"] * scale)
    right = round((box["x"] + box["width"]) * scale)
    bottom = round((box["y"] + box["height"]) * scale)
    rgb = [
        image.getpixel((x, y)) for x in range(left, right) for y in range(top, bottom)
    ]
    rgb.sort(key=luminance)
    mid = rgb[len(rgb) // 2]
    return max(contrast(mid, rgb[0]), contrast(mid, rgb[-1]))


def test_title_shortcuts_and_caption(page):
    t = page.get_by_test_id
    expect(t("course-switcher")).to_have_text("数学示例课（Atlas）")
    data = page.evaluate("""() => {
      const title = document.querySelector('.nw-course-trigger span');
      const root = getComputedStyle(document.documentElement);
      const width = parseFloat(root.getPropertyValue('--native-controls-width')) || 0;
      const height = parseFloat(root.getPropertyValue('--native-controls-height')) || 0;
      const overlaps = [];
      const controls = [...document.querySelectorAll('.nw-bar button, .nw-rail button')];
      const bounds = controls.map(e=>e.getBoundingClientRect());
      controls.forEach((e,i)=>{
        const r=bounds[i];
        if (!r.width || !r.height) return;
        if (r.right > innerWidth-width && r.top < height) overlaps.push([e.outerHTML.slice(0,80), 'caption']);
        if (r.left < 0 || r.right > innerWidth) overlaps.push(['outside', e.outerHTML.slice(0,80)]);
        for (let j=i+1;j<controls.length;j++) {
          const a=bounds[j];
          if (a.width && Math.min(r.right,a.right)>Math.max(r.left,a.left)+1 &&
              Math.min(r.bottom,a.bottom)>Math.max(r.top,a.top)+1) {
            overlaps.push([e.outerHTML.slice(0,80),controls[j].outerHTML.slice(0,80)]);
          }
        }
      });
      const lanes=[...document.querySelectorAll('.nw-lane-nav button')];
      return {overlaps,width,height,title:[title.scrollWidth,title.clientWidth],
        font:Math.min(...lanes.map(e=>parseFloat(getComputedStyle(e).fontSize))),
        keys:lanes.map(e=>e.getAttribute('aria-keyshortcuts')), view:[innerWidth,innerHeight]};
    }""")
    assert data["title"][0] <= data["title"][1] and not data["overlaps"], data
    assert data["keys"] == [f"Alt+{i}" for i in range(1, 5)] and data["font"] >= 12, (
        data
    )
    return data


def test_composited_contrast(page):
    t = page.get_by_test_id
    t("util-search").focus()
    page.keyboard.press("Tab")
    page.keyboard.press("Shift+Tab")
    expect(t("util-search")).to_be_focused()
    assert "Ctrl+K" in t("util-search").evaluate(
        "e=>getComputedStyle(e,'::after').content"
    )
    image = screenshot(page)
    ratios = {"search_ring": pixels(image, t("util-search"))}
    for lane in ("dashboard", "tutor", "practice", "library"):
        # The review count includes shadow-DOM digits. Sample the lane label itself.
        ratios[lane] = text_contrast(image, t("nav-" + lane).locator(":scope > span"))
    ratios["title"] = text_contrast(image, t("course-switcher").locator("span"))
    t("util-settings").click()
    t("teacher-online").click()
    field = t("quick-provider-key")
    field.scroll_into_view_if_needed()
    field.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
    ratios["input_border"] = pixels(screenshot(page), field, True)
    field.focus()
    ratios["input_ring"] = pixels(screenshot(page), field)
    page.keyboard.press("Escape")
    expect(t("settings-drawer")).to_have_count(0)
    expect(t("util-settings")).to_be_focused()
    assert min(ratios.values()) >= 3, ratios
    return {k: round(v, 3) for k, v in ratios.items()}


def test_tab_wrap(page, dialog):
    assert dialog.evaluate("e=>e.contains(document.activeElement)"), dialog
    box = dialog.bounding_box()
    width, height, caption = page.evaluate("""[
        innerWidth, innerHeight,
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--native-controls-height')) || 0
    ]""")
    assert box["y"] >= caption and box["y"] + box["height"] <= height + 1, box
    assert box["x"] >= 0 and box["x"] + box["width"] <= width + 1, box
    dialog.evaluate("""e=>{
      const targets=[...e.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex]')]
        .filter(n=>n.tabIndex>=0 && !n.matches(':disabled') && n.getClientRects().length);
      targets.at(-1).focus();
    }""")
    for key in ("Tab", "Shift+Tab"):
        page.keyboard.press(key)
        assert dialog.evaluate("e=>e.contains(document.activeElement)"), key


def test_composition_keys(field):
    field.focus()
    for name, code in (("Escape", 27), ("Escape", 229), ("Enter", 13), ("Enter", 229)):
        field.dispatch_event(
            "keydown", {"key": name, "keyCode": code, "isComposing": code != 229}
        )
    expect(field).to_be_focused()


def test_settings_manual_ime_and_discard(page):
    t = page.get_by_test_id
    t("util-settings").click()
    settings = t("settings-drawer")
    settings.wait_for()
    expect(page.locator("html")).to_have_attribute("data-native-overlay", "true")
    test_tab_wrap(page, settings)
    for tab in ("general", "devices", "advanced", "privacy", "teacher"):
        t("settings-tab-" + tab).click()
        expect(t("settings-tab-" + tab)).to_have_attribute("aria-selected", "true")
    t("settings-tab-privacy").click()
    t("settings-cache-toggle").click()
    t("settings-close-btn").click()
    t("settings-discard-confirm").wait_for()
    page.keyboard.press("Escape")
    expect(t("settings-save-btn")).to_be_visible()
    t("settings-cache-toggle").click()
    expect(t("settings-save-btn")).to_have_count(0)
    t("settings-tab-teacher").click()
    t("teacher-online").click()
    key = t("quick-provider-key")
    key.fill("prism-synthetic-unsaved")
    t("settings-manual-btn").click()
    manual = t("manual-drawer")
    manual.wait_for()
    test_tab_wrap(page, manual)
    test_composition_keys(manual.locator("input"))
    expect(manual).to_be_visible()
    page.keyboard.press("Escape")
    expect(manual).to_have_count(0)
    expect(t("settings-manual-btn")).to_be_focused()
    expect(key).to_have_value("prism-synthetic-unsaved")
    assert not page.evaluate(
        "JSON.stringify([localStorage,sessionStorage]).includes('prism-synthetic-unsaved')"
    )
    page.keyboard.press("Escape")
    confirm = t("settings-discard-confirm")
    confirm.wait_for()
    test_tab_wrap(page, confirm)
    page.keyboard.press("Escape")
    expect(confirm).to_have_count(0)
    expect(key).to_have_value("prism-synthetic-unsaved")
    t("settings-return").click()
    t("settings-confirm-discard").click()
    expect(settings).to_have_count(0)
    expect(t("util-settings")).to_be_focused()
    assert page.locator("html").get_attribute("data-native-overlay") is None


def test_more_drawers_and_timer(page):
    t = page.get_by_test_id
    for opener, drawer in (
        ("util-import", "import-drawer"),
        ("util-lanPairing", "lan-pairing-drawer"),
    ):
        t("topbar-more").click()
        t(opener).click()
        t(drawer).wait_for()
        test_tab_wrap(page, t(drawer))
        page.keyboard.press("Escape")
        expect(t(drawer)).to_have_count(0)
        expect(t("topbar-more")).to_be_focused()
    t("topbar-more").click()
    t("island-focus-toggle").click()
    t("focus-start-btn").click()
    page.keyboard.press("Escape")
    expect(t("topbar-more")).to_be_focused()
    t("topbar-more").click()
    t("island-focus-toggle").click()
    t("focus-pause-btn").click()
    t("island-focus-panel").get_by_role("button", name="重置").click()
    expect(t("island-focus-panel").locator("strong")).to_have_text("25:00")
    page.keyboard.press("Escape")
    expect(t("topbar-more")).to_be_focused()


def test_views_and_dialog_return(page):
    t = page.get_by_test_id
    page.keyboard.press("Alt+2")
    t("tutor-workspace").wait_for()
    test_title_shortcuts_and_caption(page)
    edit = page.locator('[data-testid^="edit-concept-"]').first
    if not edit.is_visible():
        t("tutor-outline-toggle").click()
    edit.click()
    modal = t("concept-edit-modal")
    modal.wait_for()
    test_tab_wrap(page, modal)
    assert modal.bounding_box()["y"] >= page.evaluate(
        "parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--native-controls-height')) || 0"
    )
    modal.locator("input[maxlength]").fill("编辑草稿")
    page.keyboard.press("Escape")
    t("concept-discard-confirm").wait_for()
    page.keyboard.press("Escape")
    expect(modal.locator("input[maxlength]")).to_have_value("编辑草稿")
    page.keyboard.press("Escape")
    t("concept-confirm-discard").click()
    expect(modal).to_have_count(0)
    expect(edit).to_be_focused()
    if page.locator(".study-outline-drawer").count():
        page.keyboard.press("Escape")
        expect(t("tutor-outline-toggle")).to_be_focused()
    page.keyboard.press("Alt+3")
    t("review-mode-rail").wait_for()
    for tab in page.locator('[data-testid^="practice-tab-"]').all():
        tab.click()
        expect(tab).to_have_attribute("aria-selected", "true")
    t("review-open-mock").click()
    t("practice-embedded-mock").wait_for()
    graph = t("review-mode-rail").get_by_test_id("review-open-graph")
    graph.click()
    t("graph-view").wait_for()
    expect(graph).to_have_attribute("aria-pressed", "true")
    expect(t("review-open-graph")).to_have_count(1)
    page.keyboard.press("Alt+4")
    t("library-view").wait_for()
    for name in ("backups", "trash", "courses"):
        t("library-" + name).click()
    page.locator(".nw-island-trigger").click()
    t("island-jump-vision").click()
    # Phase 2B presents vision in the single classroom composer.
    t("composer-image-attach").wait_for()
    expect(t("live-question-input")).to_be_focused()
    composer = t("live-question-input")
    composer.fill("图形面积")
    test_composition_keys(composer)
    expect(composer).to_have_value("图形面积")
    composer.fill("")
    t("nav-tutor").focus()
    page.keyboard.press("Alt+1")
    t("dashboard-primary-cta").wait_for()
    for control in ("course-switcher", "topbar-more", "util-theme"):
        t(control).click()
        expect(t(control)).to_have_attribute("aria-expanded", "true")
        page.keyboard.press("Escape")
        expect(t(control)).to_be_focused()
    page.keyboard.press("Control+k")
    t("search-modal").wait_for()
    test_tab_wrap(page, t("search-modal"))
    test_composition_keys(t("search-modal").locator("input"))
    page.keyboard.press("Escape")
    expect(t("search-modal")).to_have_count(0)


def test_idle_prism(page, url):
    page.emulate_media(reduced_motion="no-preference")
    page.add_init_script("""{
        const raf=window.requestAnimationFrame.bind(window);
        window.testFrames={raf:0,csp:0};
        document.addEventListener('securitypolicyviolation',()=>testFrames.csp++);
        window.requestAnimationFrame=fn=>raf(t=>{testFrames.raf++; fn(t)});
    }""")
    page.goto(url + "/?no_onboarding=1", wait_until="commit", timeout=45000)
    page.get_by_test_id("dashboard-primary-cta").wait_for(timeout=45000)
    page.locator(".nw-island-trigger").hover()
    # Allow startup and native interaction sampling to finish. No Playwright
    # polling during the three-second idle interval, since it can request frames.
    page.wait_for_timeout(2200)
    initial = page.evaluate("testFrames.raf")
    page.wait_for_timeout(3000)
    data = page.evaluate("""()=>({
        raf:testFrames.raf, csp:testFrames.csp, motion:document.documentElement.dataset.prismMotion,
        reduced:matchMedia("(prefers-reduced-motion:reduce)").matches,
        visible:document.visibilityState, focused:document.hasFocus(),
        rims:document.querySelectorAll('[data-prism-rim-host="1"]').length
    })""")
    data["idle_rAF_3s"] = data["raf"] - initial
    print(data, flush=True)
    assert data["visible"] == "visible" and data["focused"] and not data["reduced"], (
        data
    )
    assert data["motion"] == "standard" and data["rims"] > 0 and initial > 0, data
    assert data["csp"] == 0 and data["idle_rAF_3s"] == 0, data
    return data


def main():
    if node := shutil.which("node"):
        os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", node)
    parser = argparse.ArgumentParser()
    parser.add_argument("--dev", action="store_true")
    parser.add_argument("--idle", action="store_true")
    parser.add_argument("--host", type=Path)
    parser.add_argument("--static", default="")
    parser.add_argument("--python", default=str(ROOT / ".venv/Scripts/python.exe"))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    with (
        TemporaryDirectory(ignore_cleanup_errors=True) as temp,
        demo_server(args.python, Path(temp) / "library", args.static) as backend,
        frontend(backend, args.dev) as url,
        sync_playwright() as pw,
        browser_page(pw, url, Path(temp), args.host) as (page, hwnd),
    ):
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(12000)
        page.add_init_script("localStorage.cc_lang='zh';localStorage.cc_course='Atlas'")
        if args.idle:
            data = test_idle_prism(page, url)
            assert not errors, errors
            if args.report:
                args.report.write_text(json.dumps(data, indent=2), encoding="utf-8")
            return
        page.emulate_media(reduced_motion="reduce")
        rows = []
        try:
            page.goto(url + "/?no_onboarding=1", wait_until="commit", timeout=45000)
            page.get_by_test_id("dashboard-primary-cta").wait_for(timeout=45000)
            for theme in THEMES:
                page.get_by_test_id("util-theme").click()
                page.get_by_test_id("theme-option-" + theme).click()
                page.keyboard.press("Escape")
                expect(page.locator("html")).to_have_attribute("data-theme", theme)
                if hwnd:
                    user = ct.windll.user32
                    user.ShowWindow(hwnd, 3)
                    page.wait_for_timeout(600)
                    assert user.IsZoomed(hwnd)
                    print(
                        "maximized",
                        theme,
                        test_title_shortcuts_and_caption(page),
                        flush=True,
                    )
                for width, height in SIZES:
                    resize(page, hwnd, width, height)
                    row = test_title_shortcuts_and_caption(page)
                    row["theme"] = theme
                    row["dpr"] = page.evaluate("devicePixelRatio")
                    row["contrast"] = test_composited_contrast(page)
                    test_settings_manual_ime_and_discard(page)
                    test_more_drawers_and_timer(page)
                    test_views_and_dialog_return(page)
                    assert not errors, errors
                    print(row, flush=True)
                    rows.append(row)
        except Exception:
            from contextlib import suppress

            with suppress(Exception):
                print(
                    "Page visibility",
                    page.evaluate("[document.visibilityState,document.hasFocus()]"),
                    "minimized",
                    bool(hwnd and ct.windll.user32.IsIconic(hwnd)),
                    flush=True,
                )
                print(page.locator("body").inner_text()[:1400], errors, flush=True)
                if args.report:
                    page.screenshot(path=args.report.with_suffix(".failure.png"))
            raise
        if args.report:
            args.report.write_text(json.dumps(rows, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
