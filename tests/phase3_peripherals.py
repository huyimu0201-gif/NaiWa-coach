"""Browser regressions with synthetic responses, no real user profile or service."""

from base64 import b64encode
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
URL = "http://127.0.0.1:39194/?test="
BUNDLE = """
require('esbuild').buildSync({
  entryPoints:['tests/phase3Peripherals.tsx'], outfile:process.argv[1],
  bundle:true, jsx:'automatic', define:{'process.env.NODE_ENV':'"production"'},
  external:['/assets/*'], loader:{'.woff2':'empty','.woff':'empty','.ttf':'empty'},
});
"""
INDEX = """<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css">
<div id="test"></div><script src="/app.js"></script>"""
SHEET = b'<svg xmlns="http://www.w3.org/2000/svg" width="500" height="2000"><text y="1600">F = ma</text></svg>'


def reply(args):
    action = args.get("action")
    if action == "source_context":
        first = args["id"] == 1
        return dict(
            id=args["id"], filename="lecture.pdf", num=1, title="Mechanics",
            previous=None if first else dict(id=1, num=1), following=dict(id=2, num=1) if first else None,
            scope_id="lesson", page_version="r1", current=True, can_edit=True, can_transcribe=first,
            body="F = ma" if first else "Second page transcription",
            glyphs=[["F = ma", 0.1, 0.8, 0.3, 0.02]] if first else [],
            image=dict(mime="image/svg+xml", data=b64encode(SHEET).decode()) if first else None,
        )
    if action == "material_health":
        return dict(
            pages=[dict(page_id=19, file_id=9, filename="lecture.pdf", num=8, flags=[],
                        page_state="text", errata=[dict(question_id=51, stem="Compute acceleration")])],
            files=[], summary=dict(files=1, pages=1, scan_pages=0), total=1, offset=0,
        )
    if action == "review_queue":
        return dict(cards=[], scope_id="lesson")
    if action == "audio_brief":
        return dict(lang="zh", items=[], count=0)
    return {}


def test_occlusion_escape_confirm_and_restore(page):
    page.goto(URL + "practice")
    tid = page.get_by_test_id
    trigger = tid("occlusion-create")
    trigger.click()
    expect(tid("occlusion-editor")).to_be_visible()
    expect(tid("practice-tab-errors")).to_be_disabled()
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    expect(tid("practice-tab-errors")).to_be_enabled()
    trigger.click()
    tid("occlusion-file").evaluate("""input => {
      const canvas = document.createElement('canvas');
      return new Promise(resolve => canvas.toBlob(blob => {
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'test.png', {type:'image/png'}));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', {bubbles:true}));
        resolve();
      }));
    }""")
    tid("occlusion-prompt").fill("Keep this edit")
    page.once("dialog", lambda dialog: dialog.dismiss())
    page.keyboard.press("Escape")
    expect(tid("occlusion-prompt")).to_have_value("Keep this edit")
    page.once("dialog", lambda dialog: dialog.accept())
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    expect(tid("practice-tab-errors")).to_be_enabled()


def test_ocr_completion_keeps_other_page_draft(page):
    page.goto(URL + "ocr")
    tid = page.get_by_test_id
    tid("source-recognize-btn").click()
    expect(tid("source-recognize-btn")).to_be_disabled()
    tid("source-next").click()
    tid("source-excerpt").click()
    tid("excerpt-back").fill("Uncommitted edit")
    page.evaluate("""() => window.dispatchEvent(new CustomEvent("scan-ready",
      {detail:{id:1, status:"pending_review", verified:false, text:"Page one draft"}}))""")
    page.evaluate("() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
    expect(tid("excerpt-back")).to_have_value("Uncommitted edit")
    expect(tid("scan-transcribe-draft")).to_have_count(0)
    page.get_by_role("button", name="取消").click()
    tid("source-prev").click()
    expect(tid("scan-transcribe-draft")).to_contain_text("Page one draft")


def test_scroll_restore_and_explicit_citation_priority(page):
    page.add_init_script("""{
      const top = new URLSearchParams(location.search).get('saved');
      if (top !== null) sessionStorage.setItem('naiwa.source.pos:Lecture:1', JSON.stringify({top:Number(top),zoom:1}));
    }""")
    for top in (517, 0):
        page.goto(URL + f"position&saved={top}")
        expect(page.get_by_test_id("source-select")).to_be_enabled()
        expect(page.locator(".source-viewport")).to_have_js_property("scrollTop", top)
        expect(page.get_by_test_id("source-highlight")).to_have_count(0)
    page.goto(URL + "cite")
    expect(page.get_by_test_id("source-select")).to_be_enabled()
    expect(page.get_by_test_id("source-highlight")).to_be_visible()
    assert page.locator(".source-viewport").evaluate("e=>e.scrollTop") > 600


def test_pairing_local_only_before_network_advice(page):
    page.goto(URL + "pair")
    expect(page.get_by_test_id("lan-local-only")).to_contain_text("NaiWa-Coach.exe desktop --lan")
    expect(page.get_by_role("button", name="刷新配对状态")).to_have_count(0)
    expect(page.get_by_test_id("lan-pin-digits")).to_have_count(0)


def test_erratum_form_binds_seen_question_and_requires_note(page):
    page.goto(URL + "health")
    tid = page.get_by_test_id
    tid("open-erratum-btn").click()
    tid("erratum-question").click()
    expect(tid("erratum-form")).to_contain_text("lecture.pdf · p.8")
    expect(tid("erratum-form")).to_contain_text("Compute acceleration")
    expect(tid("erratum-form").get_by_role("spinbutton")).to_have_count(0)
    page.get_by_label("更正后的参考答案").fill("12")
    expect(tid("erratum-submit-btn")).to_be_disabled()
    page.get_by_label("版本备注").fill("First printing")
    with page.expect_request(lambda req: (req.post_data_json or {}).get("action") == "course_erratum") as sent:
        tid("erratum-submit-btn").click()
    assert sent.value.post_data_json == dict(action="course_erratum", course="Lecture", question_id=51, page_id=19,
                                             answer="12", analysis="", version_notes="First printing")
    expect(tid("erratum-form")).to_have_count(0)


def test_audio_switch_preserves_explicit_scope(page):
    tid = page.get_by_test_id
    with page.expect_request("**/api") as first:
        page.goto(URL + "audio")
    assert first.value.post_data_json["concept_id"] == 11
    expect(tid("brief-topic")).to_have_attribute("aria-pressed", "true")
    for option in ("course", "today"):
        with page.expect_request("**/api") as request:
            tid("brief-" + option).click()
        data = request.value.post_data_json
        assert data["source"] == option and "concept_id" not in data and data["scope_id"] == "lesson"


def main():
    os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", shutil.which("node"))
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        folder = Path(tmp)
        subprocess.run([shutil.which("node"), "-e", BUNDLE, folder / "app.js"], cwd=ROOT / "web", check=True)

        def serve(route):
            path = urlsplit(route.request.url).path
            if path == "/":
                route.fulfill(content_type="text/html", body=INDEX)
            elif path in ("/app.js", "/app.css"):
                route.fulfill(path=folder / path[1:])
            elif path == "/api":
                route.fulfill(json=reply(route.request.post_data_json))
            elif path == "/api/lan/info":
                route.fulfill(json=dict(enabled=False, urls=[], pin=None))
            else:
                route.abort()

        browser = pw.chromium.launch(channel="chrome")
        page = browser.new_page(viewport={"width": 1055, "height": 844})
        page.route("**/*", serve)
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        for test in (test_occlusion_escape_confirm_and_restore, test_ocr_completion_keeps_other_page_draft,
                     test_scroll_restore_and_explicit_citation_priority, test_pairing_local_only_before_network_advice,
                     test_erratum_form_binds_seen_question_and_requires_note, test_audio_switch_preserves_explicit_scope):
            test(page)
            assert not errors, errors
            print("PASS", test.__name__, flush=True)
        browser.close()


if __name__ == "__main__":
    main()
