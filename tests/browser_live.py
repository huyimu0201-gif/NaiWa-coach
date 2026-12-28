"""Real HTTP streaming, reconnect and teaching gates with a loopback model fixture."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic

from playwright.sync_api import expect, sync_playwright
from bench_v5 import demo_server
from browser_wave2 import Workspace


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/api/chat"
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        content = req["messages"][-1]["content"]
        material = json.loads(
            content.split("<<<MATERIAL ")[1]
            .split("\n", 1)[1]
            .rsplit("\nMATERIAL ", 1)[0]
        )
        self.server.calls.append(material)
        stage = material.get("stage")
        action = material.get("request")
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()

        def emit(value, done):
            packet = json.dumps(dict(message=dict(content=value), done=done)).encode()
            self.wfile.write(packet + b"\n")
            self.wfile.flush()

        try:
            if stage:
                if stage == "material_tier":
                    result = dict(files=[])
                elif stage == "map":
                    self.server.mapping.set()
                    self.server.mapped.wait(25)
                    result = dict(
                        concepts=[
                            dict(
                                title="责任边界",
                                chapter="权利与义务",
                                prereqs=[],
                                stars=3,
                            )
                        ]
                    )
                else:
                    result = dict(assign=[[p["id"], 1] for p in material["pages"]])
                return emit(json.dumps(result, ensure_ascii=False), True)
            assert req["stream"]
            if action == "teach":
                emit("想象方格纸上的一面光帆。", False)
                self.server.teaching.wait(25)
                emit("每排一样长，就能把连加改写为乘法。(questions.md p.3)", True)
            elif action == "example":
                emit("换一个例子。", False)
                self.server.example.wait(25)
                emit("下一句应被取消。", True)
            elif action == "ask":
                emit("因为每一排都一样长。(questions.md p.3)", True)
            elif action == "simplify":
                emit("换个生活场景，想一想装饼干的托盘。", True)
            elif action == "hint":
                emit("再看一眼每排有几个格子。", True)
            else:
                emit("这一次你把排数和每排格数对应上了。", True)
        except ConnectionError:
            pass


def exercise(page, url, model, root, output):
    w = Workspace(page, url, output)
    page.set_default_timeout(16000)
    t = w.tid
    w.post(
        "save",
        values=dict(
            local_url=f"http://127.0.0.1:{model.server_port}/api",
            reasoning_provider="local",
            reasoning_model="fixture",
            index_provider="local",
            index_model="fixture",
        ),
    )
    page.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    expect(t("lesson-path")).to_contain_text("跟老师按章学")
    assert w.post("dashboard", course="Orbit")["due_count"] == 0
    if output:
        page.screenshot(path=output / "home.png")
    t("start-placement").click()
    for item in t("placement").get_by_role("button", name="有点印象").all():
        item.click()
    t("save-placement").click()
    expect(t("start-placement")).to_contain_text("重新摸底")
    t("dashboard-primary-cta").click()
    expect(t("live-sources")).to_contain_text("questions.md")
    expect(t("live-check")).to_contain_text("3 × 4")
    assert not model.calls
    assert not t("live-skip").count()
    if output:
        page.screenshot(path=output / "local.png")
    t("live-start").click()
    expect(t("live-stream")).to_contain_text("光帆")
    page.reload(wait_until="domcontentloaded")
    expect(t("live-stream")).to_contain_text("光帆")
    model.teaching.set()
    expect(t("live-transcript")).to_contain_text("连加")
    assert len(model.calls) == 1
    assert t("live-transcript").inner_text().count("方格纸") == 1
    if output:
        page.screenshot(path=output / "class.png")
    for theme in ("obsidian", "warm", "crystal", "alabaster"):
        t("util-theme").click()
        t("theme-option-" + theme).click()
        page.keyboard.press("Escape")
        expect(t("theme-popover")).to_have_count(0)
        expect(page.locator("html")).to_have_attribute("data-theme", theme)
        expect(t("live-transcript")).to_contain_text("连加")
        w.settle("class-" + theme)
        assert not w.audits["class-" + theme]["failures"]
    assert len(model.calls) == 1
    t("live-sources").get_by_role("button").first.click()
    t("source-pane").wait_for()
    t("source-pane").get_by_label("收起原页").click()
    t("source-pane").wait_for(state="hidden")
    # A reload never silently opts this visit into further external requests.
    t("live-start").click()
    expect(t("live-start")).to_contain_text("切回本地")
    t("live-simplify").click()
    expect(t("live-transcript")).to_contain_text("托盘")
    t("live-example").click()
    expect(t("live-stream")).to_contain_text("换一个例子")
    t("live-stop").click()
    model.example.set()
    t("live-ask").click()
    t("live-question-input").fill("为什么能这样算？")
    t("live-question-send").click()
    expect(t("live-transcript")).to_contain_text("因为每一排")
    expect(t("live-transcript")).not_to_contain_text("应被取消")

    def answer(text):
        t("tutor-reply-input").fill(text)
        t("tutor-submit-btn").click()

    answer("7")
    expect(t("live-transcript")).to_contain_text("再看一眼")
    assert not t("live-next").count()
    answer("12")
    t("live-next").click()
    expect(t("live-check")).to_contain_text("方格核验")
    t("live-start").click()
    page.get_by_role("button", name="严师闯关", exact=True).click()
    t("live-skip").click()
    expect(t("live-check")).to_contain_text("补全")
    t("live-skip").click()
    expect(t("live-result")).to_contain_text("补答")
    assert not w.post("review_queue", course="Orbit")["cards"]
    for text in ("数出每排格数；乘以排数", "a × b"):
        t("live-retry").click()
        answer(text)
    expect(t("live-result")).to_contain_text("本节已通")
    cards = w.post("review_queue", course="Orbit")["cards"]
    assert cards and all(c["concept_id"] == 1 for c in cards)
    w.settle("passed")
    print(
        "placement, live SSE reload, citations, interruption, hint, skip, makeup, FSRS and idle OK",
        flush=True,
    )
    t("nav-dashboard").click()
    folder = Path(root) / "course"
    for path, text in (
        ("PPT/义务.md", "Anchor: 责任边界\n教材示例包括密码泄露和执行脚本等术语。"),
        ("notes/法规.md", "约定责任取决于相应义务。"),
        ("真题/题库.md", "Q: 本节主题是什么？\nAnswer: 责任边界"),
        ("progress.md", "NO_PRIVATE_PROGRESS"),
    ):
        file = folder / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf8")
    t("util-import").click()
    t("import-name").fill("Regulation")
    t("import-folder-0").fill(str(folder))
    t("material-layers").wait_for()
    expect(t("include-meta")).not_to_be_checked()
    t("ingest-index-ai").click()
    t("import-submit-btn").click()
    t("dynamic-island").get_by_role("button", name="后台任务").wait_for()
    assert model.mapping.wait(15), str(model.calls[-1])[:250]
    page.reload(wait_until="domcontentloaded")
    t("dynamic-island").get_by_role("button", name="后台任务").click()
    t("island-pause-btn").click()
    t("island-resume-btn").wait_for()
    model.mapped.set()
    t("island-resume-btn").click()
    deadline = monotonic() + 18
    while w.post("active_jobs")["jobs"]:
        assert monotonic() < deadline
        page.wait_for_timeout(150)
    plan = w.post("outline", course="Regulation")
    assert plan["concepts"][0]["chapter"] == "权利与义务", plan
    assert plan["coverage"][0]["questions"] == 1
    assert "NO_PRIVATE_PROGRESS" not in str(model.calls)
    assert len([m for m in model.calls if m.get("stage") == "map"]) == 1
    assert not w.errors, w.errors
    print(
        "four material layers, global outline, refresh/reattach, pause/resume and coverage OK"
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
    with (
        TemporaryDirectory() as root,
        demo_server(args.python, Path(root) / "db") as url,
        ThreadingHTTPServer(("127.0.0.1", 0), Model) as model,
        sync_playwright() as pw,
    ):
        model.teaching, model.example, model.mapping, model.mapped = (
            Event(),
            Event(),
            Event(),
            Event(),
        )
        model.calls = []
        Thread(target=model.serve_forever, daemon=True).start()
        browser = pw.chromium.launch()
        page = browser.new_page(viewport=dict(width=1440, height=960))
        try:
            exercise(page, url, model, root, args.output)
        except BaseException:
            if args.output:
                page.screenshot(path=args.output / "failure.png")
            print(page.locator("body").inner_text()[-700:])
            raise
        finally:
            model.teaching.set()
            model.example.set()
            model.mapped.set()
            model.shutdown()
            browser.close()


if __name__ == "__main__":
    main()
