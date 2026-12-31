"""Exercise classroom sends through real HTTP/SSE with a slow draft receipt."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread

ROOT = Path(__file__).resolve().parents[1]
FIRST = "为什么要数每排的格子？"
SECOND = "另一种数法是什么？"
STOP = "再举个例子好吗？"
FOLLOW = "下一步怎么做？"


def serve(data, static):
    sys.path.insert(0, str(ROOT))
    from cram_coach import providers, web
    from phase1_classroom import prepare

    gates = {FIRST: Event(), SECOND: Event()}
    answers = {FIRST: "第一段示例。", SECOND: "第二段示例。", STOP: "待取消示例。"}
    generated = []

    def generate(data, task, material, cancel, *, on_delta, **kwargs):
        assert task == "tutor_live"
        if material["request"] == "teach":
            return dict(provider="local", text="先看光帆。")
        key = material["student"]
        generated.append(key)
        text = answers[key]
        on_delta(text)
        if key == STOP:
            assert cancel.wait(20)
            return {}
        assert gates[key].wait(20)
        return dict(provider="local", text=text + "已讲完。")

    providers.run = generate
    web.STATIC = static
    prepare(data)
    with web.server(data, 0) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        print(server.server_port, flush=True)
        try:
            for line in sys.stdin:
                gates[line.strip()].set()
        finally:
            for gate in gates.values():
                gate.set()
            server.shutdown()
            thread.join()
    print(json.dumps(generated), flush=True)


# Only the acknowledgement of the first draft write is delayed. This keeps
# the database, model dispatch, streaming and subsequent saves on real paths.
PROBE = """
localStorage.cc_course = 'Orbit';
localStorage.cc_lang = 'zh';
const request = window.fetch;
window.asks = [];
window.measure = {};
window.fetch = async (url, opts) => {
  const body = url === '/api' && opts?.body ? JSON.parse(opts.body) : {};
  if (body.action === 'start' && body.intent === 'ask') asks.push(body.message);
  const result = await request(url, opts);
  if (measure.start && body.action === 'tutor_draft' && body.text && !measure.ack) {
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    measure.ack = performance.now() - measure.start;
  }
  return result;
};
document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || measure.start ||
      event.target.dataset.testid !== 'live-question-input') return;
  measure.start = performance.now();
  const sample = () => {
    const now = performance.now() - measure.start;
    const get = name => document.querySelector('[data-testid="live-' + name + '"]');
    if (get('stop')?.checkVisibility() && get('thinking-status')?.checkVisibility()) {
      measure.feedback ??= now;
    }
    if (get('stream')?.textContent.includes('第一段示例')) measure.first = now;
    else requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}, true);
"""


def exercise(page, proc, baseline, delay_ms):
    from playwright.sync_api import expect

    def finish(message):
        print(message, file=proc.stdin, flush=True)

    port = int(proc.stdout.readline())
    page.set_default_timeout(15000)
    page.add_init_script(f"const delayMs = {delay_ms};\n" + PROBE)
    page.goto(f"http://127.0.0.1:{port}/?no_onboarding=1")
    t = page.get_by_test_id
    t("nav-tutor").click()
    t("live-start").click()
    expect(t("live-transcript")).to_contain_text("先看光帆", timeout=15000)
    question = t("live-question-input")
    question.fill(FIRST)
    question.press("Enter")
    if not baseline:
        expect(t("live-pending-question")).to_contain_text(FIRST)
        expect(t("live-stop")).to_be_visible()
        expect(question).to_have_value("")
        question.press("Enter")
    expect(t("live-stream")).to_contain_text("第一段示例")
    times = page.evaluate("""async () => {
      while (!measure.first || !measure.ack) {
        if (performance.now() - measure.start > 10000) throw Error(JSON.stringify(measure));
        await new Promise(requestAnimationFrame);
      }
      return measure;
    }""")
    print(json.dumps({k: round(v, 2) for k, v in times.items() if k != "start"}))
    assert page.evaluate("asks") == [FIRST]
    if baseline:
        finish(FIRST)
        expect(t("live-transcript")).to_contain_text("第一段示例")
        return
    assert times["feedback"] <= times["first"]
    if delay_ms:
        assert times["first"] < times["ack"]
    expect(question).to_have_value("")

    question.fill(SECOND)
    question.press("Enter")
    expect(t("live-queued-pill")).to_contain_text(SECOND)
    finish(FIRST)
    expect(t("live-transcript")).to_contain_text("第一段示例")
    expect(t("live-stream")).to_contain_text("第二段示例")
    expect(t("live-stream")).not_to_contain_text("第一段示例")
    expect(question).to_have_value("")
    question.fill(STOP)
    finish(SECOND)
    expect(t("live-transcript")).to_contain_text("第二段示例")
    expect(t("live-queued-pill")).to_have_count(0)
    expect(question).to_have_value(STOP)
    question.press("Enter")
    expect(t("live-stream")).to_contain_text("待取消示例")
    t("live-stop").click()
    expect(t("live-stop")).to_have_count(0)
    expect(question).to_have_value(STOP)
    expect(t("live-transcript")).not_to_contain_text("待取消示例")
    assert page.evaluate("asks") == [FIRST, SECOND, STOP]

    # Retry the cancelled question, this time with an accepted successor.
    question.press("Enter")
    expect(t("live-stream")).to_contain_text("待取消示例")
    expect(t("live-interrupted")).to_have_count(0)
    question.fill(FOLLOW)
    with page.expect_response(
        lambda r: r.url.endswith("/api") and r.request.method == "POST"
        and r.request.post_data_json.get("message") == FOLLOW
    ) as queued:
        question.press("Enter")
    assert queued.value.ok and queued.value.json()["state"] == "accepted"
    expect(t("live-queued-pill")).to_contain_text(FOLLOW)
    t("live-stop").click()
    expect(t("live-queued-pill")).to_have_count(0)
    expect(t("live-stop")).to_have_count(0)
    expect(question).to_have_value(FOLLOW)
    expect(t("live-transcript")).not_to_contain_text(FOLLOW)
    expect(t("live-transcript")).not_to_contain_text("待取消示例")
    expect(t("live-interrupted")).to_contain_text("待取消示例")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel")
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", type=Path, default=ROOT / "cram_coach" / "static")
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--delay-ms", type=int, default=1200, help="Use 0 for ordinary draft timing")
    parser.add_argument("--serve", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.serve:
        return serve(args.serve, args.static)

    from playwright.sync_api import sync_playwright

    if node := shutil.which("node"):
        os.environ.setdefault("PLAYWRIGHT_NODEJS_PATH", node)
    env = {
        k: v for k, v in os.environ.items()
        if not k.startswith(("CRAM_COACH_", "NAIWA_COACH_"))
    }
    with TemporaryDirectory(ignore_cleanup_errors=True) as tmp, sync_playwright() as pw:
        env.update(NAIWA_COACH_EMBEDDING_PROVIDER="offline", LOCALAPPDATA=tmp, PYTHONUTF8="1")
        command = [
            args.python, "-B", str(Path(__file__).resolve()), "--serve", tmp,
            "--static", str(args.static.resolve()),
        ]
        with subprocess.Popen(
            command, env=env, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            encoding="utf8",
        ) as proc, pw.chromium.launch(channel=args.channel) as browser:
            try:
                exercise(browser.new_page(), proc, args.baseline, args.delay_ms)
            finally:
                proc.stdin.close()
                proc.wait(timeout=20)
            generated = json.loads(proc.stdout.readline())
            assert generated == ([FIRST] if args.baseline else [FIRST, SECOND, STOP, STOP])
            print("PASS baseline" if args.baseline else "PASS send, queued stream, drafts and cancellation")


if __name__ == "__main__":
    main()
