"""Exercise Dashboard sizing and the actual test/cancel/retry UI on loopback."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic

from bench_v5 import demo_server
from browser_wave2 import Workspace
from playwright.sync_api import expect, sync_playwright


class DelayedModel(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if len(self.server.calls) == 1:
            self.server.waiting.set()
            self.connection.settimeout(8)
            try:
                if not self.connection.recv(1):
                    self.server.cancelled.set()
            except ConnectionResetError:
                self.server.cancelled.set()
        else:
            self.wfile.write(
                b'data: {"model":"actual","choices":[{"delta":{"content":"OK"}}]}\n\n'
            )
            self.wfile.flush()
            # The UI must get its result before the upstream sends a final frame.
            self.server.finish.wait(8)


def exercise(page, url, model):
    w = Workspace(page, url, None)
    t = w.tid
    # A self-rating alone cannot create remediation debt. Grade a real miss
    # in the disposable demo so the Dashboard reminder is present.
    w.post("drill", course="Orbit", question_id=1)
    w.post("next", course="Orbit")
    w.post("next", course="Orbit")
    w.post("submit-intuition", course="Orbit", intuition="guess")
    w.post("grade", course="Orbit", answer="0")
    assert w.post("remediation_queue", course="Orbit")["total"] == 1
    page.goto(url + "/?no_onboarding=1", wait_until="networkidle")
    avatar = t("today-remediation-strip").locator(".nw-coach-avatar")
    for width in (1440, 900):
        page.set_viewport_size(dict(width=width, height=900))
        expect(avatar).to_be_visible()
        expect(avatar).to_have_css("width", "30px")
        expect(avatar).to_have_css("height", "30px")
        expect(avatar).to_have_css("flex", "0 0 30px")
    print("Dashboard avatar 30x30 at 1440 and 900 px")

    t("util-settings").click()
    t("teacher-online").click()
    t("provider-preset-openai").click()
    t("quick-provider-model").fill("gpt-5.2")
    t("quick-provider-model").press("Tab")
    t("quick-provider-effort").select_option("high")
    t("quick-provider-model").fill("gpt-4o")
    expect(t("quick-provider-effort")).to_have_count(0)
    t("provider-custom-anthropic").click()
    t("custom-anthropic-model").fill("claude-opus-4-6")
    t("custom-anthropic-model").press("Tab")
    t("custom-anthropic-effort").select_option("max")
    t("provider-custom-openai").click()
    t("custom-openai-url").fill(f"http://127.0.0.1:{model.server_port}/v1")
    t("custom-openai-key").fill("demo-only")
    t("custom-openai-model").fill("gpt-5.2")
    t("custom-openai-model").press("Tab")
    t("custom-openai-effort").select_option("xhigh")
    test = t("custom-openai-test")
    cancel = t("custom-openai-test-cancel")
    test.click()
    expect(test).to_have_text(re.compile(r"测试中… [0-9]+\.[1-9]s"))
    before = test.inner_text()
    expect(test).not_to_have_text(before)
    assert model.waiting.wait(2)
    cancel.click()
    expect(test).to_be_enabled()
    expect(cancel).to_have_count(0)
    assert model.cancelled.wait(2), "Cancel did not close the upstream socket"
    assert w.post("settings")["core"] == "offline"
    start = monotonic()
    test.click()
    msg = t("custom-openai-form").locator(".nw-connection-success")
    expect(msg).to_contain_text("actual", timeout=4500)
    elapsed = monotonic() - start
    model.finish.set()
    assert len(model.calls) == 2
    for body in model.calls:
        assert body["reasoning_effort"] == "low" and body["max_completion_tokens"] == 16
        assert body["messages"] == [{"role": "user", "content": "Reply with OK only."}]
    probes = [a for a in w.actions if a.get("task") == "test"]
    assert [a["draft"]["core_effort"] for a in probes] == ["xhigh", "xhigh"]
    assert sum(a["action"] == "cancel" for a in w.actions) == 1
    print(
        "Timer",
        before,
        "cancel closed socket, retry",
        round(elapsed * 1000),
        "ms",
        msg.inner_text(),
    )
    t("custom-openai-save").click()
    expect(t("custom-openai-key")).to_have_value("")
    assert w.post("settings")["core_effort"] == "xhigh"
    page.reload(wait_until="networkidle")
    t("util-settings").click()
    expect(t("custom-openai-effort")).to_have_value("xhigh")
    assert not w.errors, w.errors
    print(
        "Quick and custom capability controls, saved effort on reload, no external requests OK"
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default=sys.executable)
    args = parser.parse_args()
    with (
        TemporaryDirectory() as tmp,
        ThreadingHTTPServer(("127.0.0.1", 0), DelayedModel) as model,
        demo_server(args.python, Path(tmp) / "demo") as url,
        sync_playwright() as pw,
    ):
        model.calls = []
        model.waiting, model.cancelled, model.finish = Event(), Event(), Event()
        thread = Thread(target=model.serve_forever, daemon=True)
        thread.start()
        browser = pw.chromium.launch()
        try:
            exercise(browser.new_page(reduced_motion="reduce"), url, model)
        finally:
            model.finish.set()
            browser.close()
            model.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
