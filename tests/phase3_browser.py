"""Exercise the production UI against a loopback-only, disposable mechanics course."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def check_ui(url, folder):
    from playwright.sync_api import expect, sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport=dict(width=1055, height=844), accept_downloads=True)
        page.set_default_timeout(12000)
        page.on("pageerror", lambda e: print(e))
        page.add_init_script("""localStorage.cc_course = '基础力学'; localStorage.cc_lang = 'en';
          const real = window.fetch;
          window.fetch = (url, args) => {
            if (args?.body && typeof args.body === 'string' && args.body.includes('"search_evidence"')) {
              const q = JSON.parse(args.body).query;
              args.signal.addEventListener('abort', () => {
                if (q === 'prism') document.documentElement.dataset.prismAborted = 'true';
              });
            }
            return real(url, args);
          }""")
        page.goto(url + "/?no_onboarding=1")
        tid = page.get_by_test_id
        tid("dashboard-primary-cta").wait_for()
        identity = page.evaluate("""async () => (await (await fetch('/api', {
          method:'POST',headers:{'Content-Type':'application/json'},body:'{"action":"settings"}'
        })).json()).build_identity""")
        if identity:
            tid("util-settings").click()
            tid("settings-tab-general").click()
            details = page.locator("details").filter(has_text=identity["host_sha256"])
            details.locator("summary").click()
            about = tid("settings-drawer").inner_text()
            assert all(identity[key] in about for key in
                       ("version", "commit", "built_at", "assets_sha256", "host_sha256"))
            print("PASS about_page", identity["version"], identity["channel"])
            page.keyboard.press("Escape")
        tid("util-search").click()
        box = tid("search-modal").locator("input[cmdk-input]")
        with page.expect_request(lambda r: r.method == "POST" and '"query":"prism"' in (r.post_data or "")) as first:
            box.fill("prism")
        assert first.value.post_data_json.get("offset") == 0
        tid("more-pages").click()
        expect(tid("search-result")).to_have_count(35, timeout=12000)
        assert "35 / 35" in tid("search-modal").inner_text()
        box.fill("Mermaid")
        expect(page.locator("html")).to_have_attribute("data-prism-aborted", "true", timeout=12000)
        box.evaluate("""e => {
            e.dispatchEvent(new CompositionEvent('compositionstart', { bubbles:true }));
            e.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', isComposing:true, bubbles:true }));
            e.dispatchEvent(new CompositionEvent('compositionend', { bubbles:true }));
        }""")
        assert tid("search-modal").is_visible()
        box.fill("> Knowledge map")
        tid("search-modal").locator('[cmdk-item][data-value="graph"]').click()
        tid("graph-show-full-views").click()
        tid("graph-tab-mermaid").click()
        diagram = tid("strict-mermaid-diagram")
        svg = diagram.locator("svg[data-mermaid-diagram]")
        svg.wait_for()
        assert svg.locator(".cc-mermaid-edge").count() >= 2
        assert "速度与位移" in svg.text_content()
        export = tid("mermaid-export-png")
        diagram.get_by_role("button", name="Source").click()
        assert export.is_disabled() and svg.count() == 0
        diagram.get_by_role("button", name="Diagram").click()
        dims = svg.evaluate("""svg => ({
            width:svg.viewBox.baseVal.width, height:svg.viewBox.baseVal.height,
            nodes:[...svg.querySelectorAll('rect.cc-mermaid-node')].map(r => {
              const t=r.parentNode.transform.baseVal[0].matrix; return [t.e,t.f];
            })})""")
        with page.expect_download() as captured:
            export.click()
        captured.value.save_as(folder / "map.png")
        (folder / "map.json").write_text(json.dumps(dims))
        page.keyboard.press("F1")
        manual = tid("manual-drawer")
        manual.get_by_text("Keyboard shortcuts and troubleshooting", exact=True).first.wait_for()
        manual.get_by_role("searchbox").fill("Ctrl+/")
        assert "1 section" in manual.inner_text() and "Open feature" in manual.inner_text()
        page.keyboard.press("Escape")
        manual.wait_for(state="hidden")
        browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", type=Path, default=Path(sys.executable))
    parser.add_argument("--static", type=Path)
    parser.add_argument("--url")
    parser.add_argument("--folder", type=Path)
    args = parser.parse_args()
    if args.url:
        check_ui(args.url, args.folder)
        return

    import shutil
    if node := shutil.which("node"):
        os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", node)
    from PIL import Image
    from cram_coach import db, web
    import wave3_graph_fixture as mechanics
    os.environ["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    if args.static:
        web.STATIC = args.static.resolve(strict=True)
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        mechanics.seed(folder)
        with closing(db.connect(folder)) as conn, conn:
            conn.execute("INSERT INTO courses(name) VALUES('Search')")
            file = conn.execute("INSERT INTO files(course,path) VALUES('Search','motion.md')").lastrowid
            conn.executemany(
                """INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
                   VALUES('Search',?,'motion.md',?,'Motion','prism sample',?)""",
                [(file, i, f"Topic {i}") for i in range(35)],
            )
        with web.server(folder, 0) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                subprocess.run([args.browser, __file__, "--url", f"http://127.0.0.1:{server.server_port}",
                                "--folder", tmp], check=True, timeout=100)
            finally:
                server.shutdown()
                thread.join()
        dims = json.loads((folder / "map.json").read_text())
        with Image.open(folder / "map.png") as img:
            print("Decoded", img.format, img.size, dims, flush=True)
            assert img.format == "PNG" and img.size == (dims["width"] * 3, dims["height"] * 3)
            assert len(dims["nodes"]) >= 4
            for x, y in dims["nodes"]:
                interior = img.crop(((x+5)*3, (y+5)*3, (x+163)*3, (y+47)*3))
                # Label glyphs inside every node, excluding the colored rim.
                assert len(interior.getcolors(100000)) > 10
            # The gap between levels must contain rasterized edges.
            strip = img.crop((0, 90*3, img.width, 120*3))
            assert len(strip.getcolors(100000)) > 2
            print("PASS diagram_png, palette_pagination_ime_abort, english_manual", img.size, dims)


if __name__ == "__main__":
    main()
