"""Exercise the production app against an isolated, offline library with Playwright."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread

from bench_v5 import ROOT, demo_server
from browser_wave2 import Workspace
from playwright.sync_api import expect, sync_playwright


class LocalTeacher(BaseHTTPRequestHandler):
    """Test both SSE protocols over real loopback sockets, with no external account."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        native = self.server.protocol == "anthropic"
        assert self.path == ("/v1/messages" if native else "/v1/chat/completions")
        if native:
            assert self.headers["x-api-key"] == "demo-only"
            assert self.headers["anthropic-version"] == "2023-06-01"
        else:
            assert self.headers["Authorization"] == "Bearer demo-only"
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = req["messages"][-1]["content"]
        material = json.loads(
            prompt.split("<<<MATERIAL ", 1)[1]
            .split("\n", 1)[1]
            .rsplit("\nMATERIAL ", 1)[0]
        )
        action = material["request"]
        assert action in {"teach", "ask", "generate_check"} and req["stream"]
        self.server.calls.append(action)
        self.server.materials.append(material)
        source = material["sources"][0]
        if action == "teach":
            self.write_reply(
                "先看每排有多少个单位方格。你能想出下一步吗？" * 5,
                "每排个数乘排数就得到面积。" + source["cite"],
                pause=True,
            )
            return
        if action == "ask":
            number = self.server.calls.count("ask")
            self.write_reply(f"继续讲解第 {number} 轮。", source["cite"])
            return
        draw = self.server.calls.count("generate_check")
        if draw == 1:
            self.write_reply("本次抽查的格式有误。", "保留这段原文。")
            return
        assert "S = a × b" in source["quote"]
        answer = json.dumps(
            dict(
                format="mcq",
                stem=f"矩形的一边为 {draw - 1} 米，求面积 S 应用哪个公式？",
                options=["a + b", "a × b", "2a + 2b", "a / b"],
                answer="B",
                points=["选对公式"],
                explanation=["确定已知量。", "相乘得到面积。"],
                hints=["注意所求量的单位。", "把单位代入，排除只能得到长度的项。"],
                cite=source["cite"],
                evidence="S = a × b",
            ),
            ensure_ascii=False,
        )
        self.write_reply(answer[:25], answer[25:])

    def write_reply(self, first, tail, *, pause=False):
        native = self.server.protocol == "anthropic"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for index, text in enumerate((first, tail)):
            delta = dict(type="text_delta", text=text)
            data = (
                dict(type="content_block_delta", delta=delta)
                if native
                else dict(choices=[dict(delta=dict(content=text))])
            )
            self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
            if index == 0 and pause:
                self.wfile.flush()
                self.server.release.wait(10)
        self.wfile.write(
            b'data: {"type":"message_stop"}\n\n' if native else b"data: [DONE]\n\n"
        )


def exercise_ai(browser, url, protocol):
    page = browser.new_page(
        viewport=dict(width=1440, height=920), reduced_motion="reduce"
    )
    w = Workspace(page, url, None)
    t = w.tid
    with ThreadingHTTPServer(("127.0.0.1", 0), LocalTeacher) as model:
        model.protocol, model.calls, model.materials = protocol, [], []
        model.release = Event()
        worker = Thread(target=model.serve_forever, daemon=True)
        worker.start()
        try:
            address = f"http://127.0.0.1:{model.server_port}/v1"
            endpoint = (
                dict(anthropic_url=address)
                if protocol == "anthropic"
                else dict(base_url=address, custom_openai=True)
            )
            w.post(
                "save",
                values=dict(core=protocol, core_model="study", **endpoint),
                api_key="demo-only",
                api_key_provider=protocol,
                api_key_url=address,
            )
            page.goto(url + "/?no_onboarding=1", wait_until="networkidle")
            t("nav-tutor").click()
            expect(t("live-open-check")).to_contain_text("出一道 AI 练习题")
            t("lesson-details-toggle").click()
            plan = t("live-intake")
            plan.locator("summary").click()
            plan.locator('[name="remaining_hours"]').fill("3.5")
            plan.locator('[name="baseline"]').fill("知道长度")
            plan.locator('[name="goal"]').fill("理解面积")
            plan.locator('[name="focus"]').fill("单位")
            t("intake-save").click()
            expect(plan.locator("summary")).to_contain_text("3.5")
            assert not model.calls
            t("live-start").click()
            try:
                expect(t("live-stream")).to_contain_text("每排有多少")
            finally:
                model.release.set()
            expect(t("live-transcript")).to_contain_text("乘排数就得到面积")
            assert model.calls == ["teach"]
            assert model.materials[0]["intake"]["remaining_hours"] == 3.5
            assert model.materials[0]["intake"]["focus"] == "单位"
            plan.locator("summary").click()
            plan.locator('[name="remaining_hours"]').fill("0.5")
            t("intake-repace").click()
            expect(t("live-transcript")).to_contain_text("继续讲解第 1 轮")
            assert model.materials[-1]["intake"]["remaining_hours"] == 0.5
            assert model.materials[-1]["intake"]["baseline"] == "知道长度"
            assert model.materials[-1]["intake"]["goal"] == "理解面积"
            t("live-ask").click()
            for n, message in enumerate(("面积单位怎么算？", "接着讲一个例子。"), 2):
                t("live-question-input").fill(message)
                t("live-question-send").click()
                expect(t("live-transcript")).to_contain_text(f"继续讲解第 {n} 轮")
                expect(t("live-question-input")).to_have_value("")
                assert model.materials[-1]["student"] == message
                history = [turn["text"] for turn in model.materials[-1]["previous"]]
                # Re-pacing is private plan context. Ordinary follow-ups retain history.
                assert not any("继续讲解第 1 轮" in text for text in history)
                if n == 3:
                    assert any("继续讲解第 2 轮" in text for text in history)
            t("live-open-check").click()
            expect(t("connection-recovery")).to_contain_text("回复格式")
            expect(t("live-raw")).to_contain_text("保留这段原文")
            expect(t("live-check")).to_be_visible()
            t("verify-folded-explanation").locator("summary").first.click()
            expect(t("live-transcript")).to_contain_text("乘排数就得到面积")
            # A failed draw opens a local item. Its next action stays in the bank.
            t("live-exit").click()
            t("live-generate").click()
            expect(t("live-check")).to_contain_text("矩形的一边为 1 米")
            t("live-regenerate").click()
            expect(t("live-check")).to_contain_text("矩形的一边为 2 米")
            t("live-hint").click()
            expect(t("live-check")).to_contain_text("注意所求量的单位")
            t("live-bank").click()
            expect(t("live-check")).to_contain_text("题库原题")
            t("tutor-reply-input").fill("本机草稿")
            t("live-ask").click()
            t("live-question-input").fill("这道题从哪里入手？")
            t("live-question-send").click()
            expect(t("live-check")).to_contain_text("继续讲解第 4 轮")
            expect(t("tutor-reply-input")).to_have_value("本机草稿")
            assert (
                model.materials[-1]["on_check"]
                and model.materials[-1]["current_check"]["stem"]
            )
            assert "本机草稿" not in str(model.materials[-1])
            t("live-exit").click()
            t("live-start").click()
            expect(t("live-open-check")).to_have_text("出一道随堂练习")
            t("live-open-check").click()
            expect(t("live-check")).to_be_visible()
            expect(t("live-generate")).to_have_count(0)
            assert model.calls == ["teach"] + ["ask"] * 3 + ["generate_check"] * 3 + [
                "ask"
            ]
            assert not w.errors, w.errors
            print(
                protocol,
                "stream, plan, re-pacing, dialogue, recovery, cached hints, bank AI and local opt-out OK",
            )
        finally:
            page.close()
            model.shutdown()
            worker.join()


def exercise(page, url, shots):
    w = Workspace(page, url, None)
    t = w.tid

    def capture(name):
        page.evaluate("document.fonts.ready")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), name
        if shots:
            page.screenshot(path=shots / (name + ".png"))

    def choose(label):
        button = t("study-mode").get_by_role("button", name=label, exact=True)
        button.click()
        expect(button).to_have_attribute("aria-pressed", "true")

    page.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    expect(t("study-mode").get_by_text("期末冲刺", exact=True)).to_have_attribute(
        "aria-pressed", "true"
    )
    t("nav-tutor").click()
    expect(t("live-transcript")).to_contain_text("一句话考什么")
    expect(t("live-transcript")).to_contain_text("本地离线讲义")
    t("lesson-details-toggle").click()
    plan = t("live-intake")
    plan.locator("summary").click()
    plan.locator('[name="remaining_hours"]').fill("1.5")
    plan.locator('[name="goal"]').fill("看懂矩形面积")
    expect(t("intake-repace")).to_have_count(0)
    capture("intake")
    page.set_viewport_size({"width": 370, "height": 820})
    expect(plan.locator('[name="goal"]')).to_have_value("看懂矩形面积")
    capture("intake-small")
    page.set_viewport_size({"width": 1440, "height": 920})
    t("intake-save").click()
    expect(plan.locator("summary")).to_contain_text("1.5")
    expect(page.locator(".live-track span")).to_have_count(1)
    choose("常态精学")
    expect(page.locator(".live-track span")).to_have_count(3)
    expect(plan.locator("summary")).to_contain_text("看懂矩形面积")
    assert w.post("study_settings", course="Orbit")["study_mode"] == "deep"
    choose("期末冲刺")
    expect(page.locator(".live-track span")).to_have_count(1)
    expect(t("live-transcript")).to_contain_text("考场得分原话")
    capture("cram")
    t("live-open-check").click()
    expect(t("live-check").get_by_test_id("versioned-cite-pill")).to_contain_text("原句已核")
    expect(t("live-reveal")).to_be_visible()
    expect(t("live-skip")).to_be_visible()
    t("live-exit").click()
    expect(t("live-check")).to_have_count(0)
    t("live-open-check").click()
    expect(t("live-exit")).to_be_visible()
    page.keyboard.press("Escape")
    expect(t("live-check")).to_have_count(0)
    t("live-open-check").click()
    expect(t("live-hint")).to_contain_text("1/2")
    t("live-no-idea").click()
    expect(t("live-check")).to_contain_text("只尝试第一步")
    expect(t("live-hint")).to_contain_text("2/2")
    t("live-forgot-formula").click()
    expect(t("live-check")).to_contain_text("适用条件和单位")
    expect(t("live-reveal")).to_be_visible()
    expect(t("live-hint")).to_have_count(0)
    capture("hints")
    t("live-reveal").click()
    expect(t("live-reveal")).to_have_count(0)
    t("study-feedback").get_by_role("combobox").select_option("misread")
    expect(t("study-feedback").get_by_role("button")).to_have_count(4)
    t("study-feedback").get_by_text("蒙对或不确定", exact=True).click()
    expect(t("study-feedback")).to_contain_text("已保存")
    expect(t("study-remediation")).to_contain_text("范围和否定词")
    t("live-exit").click()
    assert not [a for a in w.actions if a.get("intent") == "answer"]
    page.set_viewport_size({"width": 900, "height": 820})
    expect(t("study-mode").locator(".nw-study-mode-compact")).to_be_visible()
    capture("compact")
    page.set_viewport_size({"width": 1440, "height": 920})
    t("nav-practice").click()
    t("practice-tab-drill").click()
    t("practice-start-btn").click()
    expect(t("practice-reveal-btn")).to_be_visible()
    modal = t("lens-runner-modal")
    t("practice-question-help").click()
    expect(modal).to_be_visible()
    modal.get_by_role("button", name="关闭", exact=True).click()
    assisted = page.get_by_text("已使用辅助，本题记为参阅", exact=True)
    expect(assisted).to_have_count(0)
    t("practice-question-help").click()
    modal.get_by_role("button", name="运行透镜", exact=True).click()
    expect(modal.get_by_role("button", name="重新运行", exact=True)).to_be_visible()
    modal.get_by_role("button", name="关闭", exact=True).click()
    expect(assisted).to_be_visible()
    t("practice-reveal-btn").click()
    expect(t("practice-grade-result")).to_be_visible()
    t("nav-library").click()
    t("course-details-Synthetic").click()
    catalog = t("course-detail-drawer").locator(".nw-catalog")
    catalog.locator("summary").click()
    rows = catalog.locator(".nw-catalog-row")
    expect(rows).to_have_count(20)
    # The bank reserves the last two of each ten for independent testing.
    for label, total in (("原页", 1000), ("题库", 1600)):
        catalog.get_by_role("button", name=label, exact=True).click()
        expect(rows).to_have_count(50)
        expect(catalog).to_contain_text(f"1–50 / {total}")
        first = rows.first.inner_text()
        catalog.get_by_role("button", name="下一页").click()
        expect(catalog).to_contain_text(f"51–100 / {total}")
        expect(rows).to_have_count(50)
        assert first != rows.first.inner_text()
    capture("catalog")
    t("util-settings").click()
    t("teacher-online").click()
    expect(page.locator('[data-testid^="provider-preset-"]')).to_have_count(8)
    for provider in ("openai", "anthropic"):
        t("provider-custom-" + provider).click()
        expect(t("custom-" + provider + "-url")).to_be_visible()
    capture("services")
    t("teacher-device").click()
    expect(t("teacher-rescan")).to_be_visible()
    assert not w.errors, w.errors
    print(
        "Modes, narrow intake, mistake cues, self-rating, assisted drill, paging and offline isolation OK"
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", default="")
    parser.add_argument("--shots", type=Path)
    args = parser.parse_args()
    if args.shots:
        args.shots.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as tmp:
        folder = Path(tmp) / "db"
        subprocess.run(
            [
                args.python,
                "-c",
                "import sys; sys.path.insert(0, 'tests'); "
                "from test_course_scale import populate; populate(sys.argv[1])",
                str(folder),
            ],
            cwd=ROOT,
            check=True,
        )
        with (
            demo_server(args.python, folder, args.static) as url,
            sync_playwright() as pw,
        ):
            browser = pw.chromium.launch()
            page = browser.new_page(
                viewport=dict(width=1440, height=920), reduced_motion="reduce"
            )
            try:
                exercise(page, url, args.shots)
                for protocol in ("openai", "anthropic"):
                    with demo_server(
                        args.python, Path(tmp) / protocol, args.static
                    ) as api:
                        exercise_ai(browser, api, protocol)
            except Exception:
                print(page.locator("body").inner_text()[:1100])
                if args.shots:
                    page.screenshot(path=args.shots / "failure.png")
                raise
            finally:
                browser.close()


if __name__ == "__main__":
    main()
