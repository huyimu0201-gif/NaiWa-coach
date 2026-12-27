"""Check private script export, local speech selection and a real Anki download."""

from __future__ import annotations

import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from bench_v5 import demo_server
from browser_surfaces import GEOMETRY, THEMES
from browser_wave2 import CONTRAST, Workspace
from capture_readme import Gallery
from playwright.sync_api import expect, sync_playwright


# Playwright Chromium may have only network voices. Never invoke the host's
# actual speech engine. Exercise both detection paths, a real timer for the
# silent interval and a language pack disappearing mid-playback.
VOICE_FIXTURE = """
const speech = new EventTarget();
window.lines = [];
window.cancels = 0;
window.locals = false;
window.english = false;
speech.getVoices = () => [
    {name:'Network',localService:false, lang:'zh-CN'},
    {name:'Wrong language',localService:true, lang:'de-DE'},
    ...(locals ? [{name:'On device',localService:true,lang:'zh-CN'}] : []),
    ...(english ? [{name:'On device',localService:true,lang:'en-US'}] : [])
];
speech.speak = msg => {
    if (msg.voice?.name !== 'On device') throw Error('unexpected speech destination');
    lines.push(msg.text);
    window.lastLine = msg;
};
speech.cancel = () => { cancels++ };
window.setLocal = value => { locals = value; speech.dispatchEvent(new Event('voiceschanged')) };
Object.defineProperty(window, 'speechSynthesis', { value:speech });
Object.defineProperty(window, 'SpeechSynthesisUtterance', { value:class {constructor(text) { this.text = text }} });
"""


def sample(work, theme, name, rows):
    p = work.page
    p.evaluate("document.fonts.ready")
    p.wait_for_timeout(350)
    contrast, layout = p.evaluate(CONTRAST), p.evaluate(GEOMETRY)
    key = f"{theme}/{name}"
    assert not work.errors, work.errors
    assert not contrast["failures"], (key, contrast["failures"][:5])
    assert not layout["issues"], (key, layout["issues"][:5])
    assert contrast["checked"] > 5 and layout["controls"] > 5
    rows.append((key, contrast["checked"], contrast["min"], layout["controls"]))


def downloads_and_speech(work, folder, rows):
    p, t = work.page, work.tid
    expect(t("brief-play")).to_have_count(0)
    expect(t("brief-status")).to_contain_text("未检测到")
    p.evaluate("setLocal(true)")
    expect(t("brief-play")).to_be_visible()
    p.context.set_offline(True)
    n = len(work.actions)
    for ext in ("md", "txt"):
        with p.expect_download() as event:
            t("brief-" + ext).click()
        download = event.value
        assert download.suggested_filename == "audio_brief." + ext
        path = Path(folder) / download.suggested_filename
        download.save_as(path)
        body = path.read_text(encoding="utf-8")
        assert "16 米" in body and "等于多少" in body
        assert not re.search(r"[$\\^_*#\[\]{}<>]", body)
        assert ("questions.md p.3" in body) == (ext == "md")
        assert ("留白" in body) == (ext == "md")
    t("brief-play").click()
    p.evaluate("lastLine.onend()")
    assert p.evaluate("lines.length") == 2
    p.evaluate("lastLine.onend()")
    expect(t("brief-status")).to_contain_text("思考")
    sample(work, "alabaster", "offline-silence", rows)
    t("brief-play").click()
    expect(t("brief-status")).to_contain_text("暂停")
    t("brief-play").click()
    expect(t("brief-status")).to_contain_text("思考")
    expect(t("brief-status")).to_contain_text("正在朗读", timeout=11000)
    assert p.evaluate("lines.length") == 3
    assert "12" in p.evaluate("lines[2]")
    p.evaluate("setLocal(false)")
    expect(t("brief-play")).to_have_count(0)
    assert p.evaluate("cancels") == 1
    assert p.evaluate(
        "lines.every(s=>!s.includes('questions.md')&&!s.includes('留白'))"
    )
    assert n == len(work.actions)
    assert not work.errors, work.errors
    p.context.set_offline(False)
    p.evaluate("setLocal(true)")
    t("brief-play").click()
    t("brief-stop").click()
    assert p.evaluate("cancels") == 2


def anki(work, folder):
    p, t = work.page, work.tid
    scope = next(
        x["scope_id"] for x in work.post("courses")["courses"] if x["name"] == "Orbit"
    )
    # Use the shipped app icon purely as synthetic source artwork.
    data = p.evaluate("""async () => {
        const blob = await (await fetch('/assets/app-icon-192.png')).blob();
        return btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
    }""")
    res = p.request.post(
        work.url + "/api/study-cards",
        data=dict(
            course="Orbit",
            scope_id=scope,
            mode="all",
            image=data,
            mime="image/png",
            front="图中的标记",
            masks=[dict(x=0.2, y=0.2, w=0.3, h=0.3, label="合成图案")],
        ),
    )
    assert res.ok, res.status
    p.keyboard.press("Control+k")
    t("search-modal").locator("input[type=text],input[cmdk-input]").first.fill("anki")
    with p.expect_download() as event:
        t("search-modal").get_by_text("导出 Anki 牌组", exact=True).click()
    path = Path(folder) / "audio-test-deck.apkg"
    event.value.save_as(path)
    with ZipFile(path) as archive, closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(archive.read("collection.anki2"))
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        notes = db.execute(
            "SELECT flds FROM notes WHERE flds LIKE '%合成图案%'"
        ).fetchall()
        assert len(notes) == 1
        front, back, _ = notes[0][0].split("\x1f")
        assert "合成图案" not in front and "<img src=" in front and "<img src=" in back
        assert len(json.loads(archive.read("media"))) >= 2


def capture(browser, url, output):
    # Real browser capability detection for public screenshots. The simulated
    # voices used by the tests below never appear in the captured workspace.
    gallery = Gallery(browser, url, output, None)
    p = gallery.page()
    p.set_viewport_size(dict(width=1440, height=1000))
    p.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    p.get_by_test_id("nav-library").click()
    p.get_by_test_id("brief-toggle").click()
    p.get_by_test_id("brief-script").wait_for()
    gallery.capture(p, "shot-brief")
    p.context.close()


def theme_flow(browser, url, folder, theme, index, rows):
    ctx = browser.new_context(
        viewport=dict(width=1440, height=1000),
        device_scale_factor=1,
        locale="zh-CN",
        reduced_motion="reduce",
        service_workers="block",
    )
    p = ctx.new_page()
    work = Workspace(p, url, None)
    t = work.tid
    p.add_init_script(f"localStorage.cc_theme = '{theme}'")
    p.add_init_script(VOICE_FIXTURE)
    p.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    expect(p.locator("html")).to_have_attribute("data-theme", theme)
    t("nav-library").click()
    t("brief-toggle").wait_for()
    assert not p.evaluate(
        "performance.getEntriesByType('resource').some(r=>r.name.includes('/AudioBrief-'))"
    )
    t("brief-toggle").click()
    t("brief-script").wait_for()
    expect(t("brief-time")).to_contain_text("3 个要点")
    expect(t("brief-source").first).to_contain_text("questions.md p.3")
    calls = [a for a in work.actions if a["action"] == "audio_brief"]
    assert len(calls) == 1 and calls[0].get("scope_id") and calls[0].get("timezone")
    sample(work, theme, "course", rows)
    if index == 0:
        p.evaluate("window.rafCalls=0")
        p.wait_for_timeout(1100)
        assert p.evaluate("window.rafCalls") == 0
        t("brief-source").first.click()
        expect(t("source-page-body")).to_contain_text("3 × 4")
        p.keyboard.press("Escape")
        t("source-pane").wait_for(state="detached")
        t("brief-today").click()
        t("brief-empty").wait_for()
        sample(work, theme, "empty", rows)
        with closing(sqlite3.connect(Path(folder) / "study.sqlite")) as db, db:
            db.execute("UPDATE concepts SET lesson_passed=1 WHERE course='Orbit'")
        work.post("flashcards", course="Orbit")
        t("brief-course").click()
        t("brief-script").wait_for()
        downloads_and_speech(work, folder, rows)
    p.evaluate("setLocal(true)")
    t("brief-play").click()
    before = p.evaluate("cancels")
    t("brief-today").click()
    t("brief-script").wait_for()
    assert p.evaluate("cancels") == before + 1
    sample(work, theme, "due", rows)
    if index == len(THEMES) - 1:
        anki(work, folder)
    for width in (900, 768, 390, 320):
        p.set_viewport_size(dict(width=width, height=780))
        t("brief-script").wait_for()
        sample(work, theme, str(width), rows)
    if index == 0:
        p.set_viewport_size(dict(width=1440, height=900))
        p.evaluate("localStorage.cc_lang='en'")
        p.reload(wait_until="networkidle")
        t("nav-library").click()
        t("brief-toggle").click()
        expect(t("brief-script")).to_contain_text("Let's practise recall")
        expect(t("brief-play")).to_have_count(0)
        sample(work, theme, "english", rows)
        p.set_viewport_size(dict(width=320, height=780))
        sample(work, theme, "english-320", rows)
        # The introduction is English but Orbit contains Chinese explanations.
        p.evaluate("window.english = true; setLocal(false)")
        expect(t("brief-status")).to_contain_text("Chinese")
        expect(t("brief-play")).to_have_count(0)
        p.evaluate("setLocal(true)")
        t("brief-play").click()
        assert p.evaluate("lastLine.lang") == "en-US"
        p.evaluate("lastLine.onend(); lastLine.onend()")
        expect(t("brief-status")).to_contain_text("Think it through")
        expect(t("brief-status")).to_contain_text("Reading", timeout=11000)
        assert p.evaluate("lastLine.lang") == "en-US"
        p.evaluate("lastLine.onend()")
        assert p.evaluate("lastLine.lang") == "zh-CN"
        t("brief-stop").click()
    if index == len(THEMES) - 1:
        p.set_viewport_size(dict(width=1440, height=900))
        t("brief-play").click()
        before = p.evaluate("cancels")
        work.post("mock_create", course="Orbit", count=3, mode="closed")
        p.evaluate("window.dispatchEvent(new Event('focus'))")
        t("brief-panel").wait_for(state="detached")
        t("mock-active-exam").wait_for()
        assert p.evaluate("cancels") == before + 1
    assert not any(
        a["action"] in ("grade", "review", "t0_attempt") for a in work.actions
    )
    assert not work.errors, work.errors
    ctx.close()
    subset = [r for r in rows if r[0].startswith(theme + "/")]
    print(
        theme,
        len(subset),
        "surfaces",
        sum(r[1] for r in subset),
        "text",
        min(r[2] for r in subset),
        "minimum",
        sum(r[3] for r in subset),
        "controls",
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--static", default="")
    args = parser.parse_args()
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
    rows = []
    with (
        TemporaryDirectory() as folder,
        demo_server(args.python, folder, args.static) as url,
        sync_playwright() as pw,
    ):
        browser = pw.chromium.launch(args=["--renderer-process-limit=2"])
        try:
            if args.output:
                capture(browser, url, args.output)
            for index, theme in enumerate(THEMES):
                theme_flow(browser, url, folder, theme, index, rows)
        finally:
            browser.close()
    print(
        len(rows),
        "surfaces",
        sum(r[1] for r in rows),
        "text",
        sum(r[3] for r in rows),
        "controls; 0 console/page/CSP errors",
    )


if __name__ == "__main__":
    main()
