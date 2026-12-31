"""Check the production desktop entry with the loopback fixture from browser_pocket."""

import argparse
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

from browser_pocket import ROOT, server

WIDE = {"width": 1440, "height": 900}
NARROW = {"width": 390, "height": 844}
DESKTOP = "**/assets/DesktopWorkspace-*.js"


def courses(request):
    return (
        request.url.endswith("/api")
        and request.method == "POST"
        and request.post_data_json.get("action") == "courses"
    )


def check_entry(browser, port):
    url = f"http://127.0.0.1:{port}/?no_onboarding=1"

    def fresh_page():
        page = browser.new_page(viewport=WIDE, has_touch=True, service_workers="block")
        page.set_default_timeout(8_000)
        page.add_init_script(
            "localStorage.cc_course='Atlas'; localStorage.cc_lang='zh';"
        )
        return page

    # Let network and module evaluation run, but no timer may gate course discovery.
    page = fresh_page()
    now = datetime.now(timezone.utc)
    page.clock.install(time=now)
    page.clock.pause_at(now + timedelta(seconds=30))
    with page.expect_request(courses):
        page.goto(url, wait_until="domcontentloaded")
    page.clock.resume()
    expect(page.get_by_test_id("dashboard-view")).to_be_visible()
    page.get_by_test_id("util-settings").click()
    expect(page.get_by_test_id("settings-drawer")).to_be_visible()
    page.set_viewport_size(NARROW)
    page.get_by_test_id("settings-return").click()
    expect(page.get_by_test_id("dashboard-view")).to_be_visible()
    page.close()

    # A late desktop chunk must not steal focus or start desktop RPCs in Pocket.
    page = fresh_page()
    held, requests = [], []
    page.route(DESKTOP, lambda route: held.append(route), times=1)
    page.on("request", lambda req: requests.append(req) if courses(req) else None)
    with page.expect_request(DESKTOP):
        page.goto(url, wait_until="domcontentloaded")
    expect(page.get_by_role("status")).to_have_text("NaiWa Coach")
    page.set_viewport_size(NARROW)
    pocket = page.get_by_test_id("mobile-pocket-shell")
    expect(pocket).to_be_visible()
    with page.expect_event(
        "requestfinished", lambda req: req.url == held[0].request.url
    ):
        held[0].continue_()
    page.get_by_test_id("pocket-device").click()
    expect(page.get_by_test_id("pocket-desktop")).to_be_visible()
    assert not requests
    page.set_viewport_size(WIDE)
    expect(page.get_by_test_id("dashboard-view")).to_be_visible()
    assert len(requests) == 1
    page.close()

    page = fresh_page()
    page.route(DESKTOP, lambda route: route.abort())
    page.goto(url)
    error = page.get_by_test_id("error-boundary-fallback")
    expect(error).to_be_visible()
    page.unroute(DESKTOP)
    error.get_by_role("button", name="刷新页面").click()
    expect(page.get_by_test_id("dashboard-view")).to_be_visible()

    # Reloading a locked course may only open its exam.
    exam = page.request.post(
        f"http://127.0.0.1:{port}/api",
        data={
            "action": "mock_create",
            "course": "Atlas",
            "mode": "closed",
            "count": 1,
            "offline": True,
        },
    )
    assert exam.ok
    page.reload()
    expect(page.get_by_test_id("mock-active-exam")).to_be_visible()
    page.set_viewport_size(NARROW)
    expect(page.get_by_test_id("mock-submit-btn")).to_be_enabled()
    expect(page.get_by_test_id("dashboard-view")).to_have_count(0)
    page.close()

    # A paired-device origin stays in Pocket even with a desktop viewport.
    page = fresh_page()
    desktop = []
    page.route(DESKTOP, lambda route: desktop.append(route))
    page.goto(url.replace("127.0.0.1", "phone.localhost"))
    expect(page.get_by_test_id("pocket-pin")).to_be_visible()
    assert not desktop
    page.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel")
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", type=Path, default=ROOT / "cram_coach" / "static")
    args = parser.parse_args()
    if node := shutil.which("node"):
        os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", node)
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        os.environ["LOCALAPPDATA"] = tmp
        with server(args.python, Path(tmp) / "library", args.static) as port:
            with pw.chromium.launch(
                channel=args.channel,
                args=["--host-resolver-rules=MAP phone.localhost 127.0.0.1"],
            ) as browser:
                check_entry(browser, port)
                print(
                    "PASS desktop entry, touch resize, delayed chunk, reload, exam lock, LAN"
                )


if __name__ == "__main__":
    main()
