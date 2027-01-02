"""Use production LAN pairing on loopback with HTTP and ephemeral, real TLS.

Run in the same Playwright environment as browser_pocket.py, plus cryptography
for the short-lived test certificate. No changes to OS / browser trust stores.
No actual network interfaces are exposed and no user browser profile is used.
"""

from __future__ import annotations

import argparse
import base64
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from playwright.sync_api import expect, sync_playwright

from browser_pocket import INIT, READ_DB, check_layout
from browser_surfaces import THEMES
from browser_wave2 import CONTRAST

ROOT = Path(__file__).resolve().parents[1]
HOST = "phone.test"
LEGACY = "legacy-pending-event"
SERVE = """
from base64 import b64encode
from io import BytesIO
from pathlib import Path
import ssl
import sys
import threading
from PIL import Image, ImageDraw
from cram_coach import lan, service, web

data, static, host, scheme = sys.argv[1:]
web.STATIC = Path(static)
lan.addresses = lambda: [host]
tls = None
if scheme == "https":
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(Path(data)/"cert.pem", Path(data)/"key.pem")
service.handle(data, "demo")
scope = service.handle(data, "exam_lock", "Orbit")["scope_id"]
im = Image.new("RGB",(480,200),"white")
draw = ImageDraw.Draw(im)
boxes = []
for i, width in enumerate(["12","14"]):
    draw.text((85+240*i,80),width,fill="black")
    boxes.append(dict(x=0.1+0.5*i,y=0.2,w=0.3,h=0.6,label=width))
buf = BytesIO()
im.save(buf, format="PNG")
service.handle(data, "study_cards", "Orbit", scope_id=scope, front="Recall the hidden number",
               mime="image/png", image=b64encode(buf.getvalue()).decode("ascii"), mode="all", masks=boxes)
with web.server(data, 0, tls=tls) as server:
    server.pairing = lan.Pairing()
    print(server.server_port, flush=True)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    sys.stdin.readline()
    server.shutdown()
    thread.join()
"""

# Interrupt the schema change after one store was created. The app must retry
# from the committed version and quarantine, not delete or reassign, the event.
LEGACY_DB = """async event_id => {
    const name = 'cram-coach-offline';
    await new Promise((done, fail) => {
        const r = indexedDB.open(name, 1);
        r.onupgradeneeded = () => {
            r.result.createObjectStore('snapshots', { keyPath: 'course' });
            const store = r.result.createObjectStore('outbox', {keyPath:'sequence', autoIncrement:true});
            store.createIndex('event_id', 'event_id', {unique:true});
            store.add({ event_id, course:'Orbit', kind:'review', card_id:1, mastery_level:1,
                        occurred_at:'2024-01-01T00:00:00Z' });
        };
        r.onsuccess = () => { r.result.close(); done(); };
        r.onerror = () => fail(r.error);
    });
    await new Promise((done, fail) => {
        const r = indexedDB.open(name, 2);
        r.onupgradeneeded = () => {
            r.result.createObjectStore('progress', {keyPath:'course'});
            r.transaction.abort();
        };
        r.onsuccess = () => fail('expected interrupted upgrade');
        r.onerror = () => r.error.name === 'AbortError' ? done() : fail(r.error);
    });
    return (await indexedDB.databases()).find(d => d.name === name).version;
}"""

UPGRADE = """async () => {
    const reg = await navigator.serviceWorker.ready;
    const update = new Promise((resolve, reject) => {
        const end = setTimeout(() => reject(new Error('SW update not observed')), 18000);
        reg.addEventListener('updatefound', () => {
            const worker = reg.installing;
            worker.onstatechange = () => {
                if (worker.state === 'redundant' || worker.state === 'installed') {
                    clearTimeout(end);
                    resolve(worker.state);
                }
            };
        }, {once: true});
    });
    await reg.update();
    return await update;
}"""
SHELLS = """async () => (await caches.keys()).filter(k=>k.startsWith('naiwa-coach-shell-')).sort()"""
FILES = """async () => (await Promise.all((await caches.keys()).map(async key =>
      (await (await caches.open(key)).keys()).map(r => new URL(r.url).pathname)))).flat()"""


def cert(data):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, HOST)])
    now = datetime.now(timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.DNSName(HOST)]), critical=False
        )
        .sign(key, hashes.SHA256())
    )
    (data / "cert.pem").write_bytes(
        certificate.public_bytes(serialization.Encoding.PEM)
    )
    (data / "key.pem").write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    der = key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return base64.b64encode(sha256(der).digest()).decode("ascii")


@contextmanager
def serve(python, data, static, scheme):
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("CRAM_COACH_", "NAIWA_COACH_"))
    }
    env["NAIWA_COACH_EMBEDDING_PROVIDER"] = "offline"
    with subprocess.Popen(
        [python, "-c", SERVE, str(data), str(static), HOST, scheme],
        cwd=ROOT,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as proc:
        try:
            yield int(proc.stdout.readline())
        finally:
            proc.stdin.close()
            proc.wait(timeout=15)


def audit_pack(page, expected=2):
    pack = next(
        s for s in page.evaluate(READ_DB, "snapshots") if s["course"] == "Orbit"
    )
    assert pack["scope_id"] and len(pack["study_cards"]) == expected
    for card in pack["study_cards"]:
        assert len(card["faces"]) == 2 and card["faces"][0] != card["faces"][1]
        assert not {"masks", "media_id", "region", "image", "page_id"} & card.keys()
    return pack


def go(context, url):
    page = context.new_page()
    page.on("pageerror", lambda error: context.faults.append(str(error)))
    page.goto(url, wait_until="networkidle")
    return page


def change_worker(page, static, *, broken):
    path = static / "sw.js"
    source = path.read_text("utf8")
    marker = "0000000000000001" if broken else "0000000000000002"
    source = re.sub(r"prefix \+ '[\da-f]{16}'", f"prefix + '{marker}'", source)
    if broken:
        # An interrupted deployment: the worker is present but one new asset
        # never arrived. cache.addAll must reject the entire candidate shell.
        source = source.replace(
            "const files = [", "const files = [\n  '/assets/incomplete.js',"
        )
    else:
        source = source.replace("\n  '/assets/incomplete.js',", "")
    path.write_text(source, encoding="utf8", newline="\n")
    result = page.evaluate(UPGRADE)
    assert result == ("redundant" if broken else "installed"), result
    return "naiwa-coach-shell-" + marker


def matrix(page):
    rows = []
    t = page.get_by_test_id
    for theme, width in zip(THEMES, [320, 390, 430, 360], strict=True):
        page.set_viewport_size(dict(width=width, height=660))
        t("pocket-device").tap()
        page.get_by_label("阅读主题").select_option(theme)
        t("pocket-device").tap()
        expect(page.locator("html")).to_have_attribute("data-theme", theme)
        check_layout(page, name=theme)
        report = page.evaluate(CONTRAST)
        assert report["checked"] and not report["failures"], (theme, report)
        rows.append((theme, report["checked"], report["min"]))
    page.evaluate("window.frameCount=0")
    page.wait_for_timeout(1200)
    assert not page.evaluate("window.frameCount")
    return rows


def launch(pw, data, static, scheme, python):
    secure = scheme == "https"
    # Keep this non-secure test origin on loopback even when a system
    # HTTP proxy intercepts .test names in Chromium headless shell.
    args = [
        "--proxy-server=direct://",
        "--proxy-bypass-list=*",
        f"--host-resolver-rules=MAP {HOST} 127.0.0.1",
    ]
    if secure:
        args.append("--ignore-certificate-errors-spki-list=" + cert(data))
    with serve(python, data, static, scheme) as port:
        browser = pw.chromium.launch(args=args)
        desk = pw.request.new_context(
            base_url=f"{scheme}://127.0.0.1:{port}", ignore_https_errors=secure
        )
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            timezone_id="Asia/Shanghai",
        )
        context.set_default_timeout(15000)
        context.add_init_script(INIT)
        context.faults = []
        calls = []
        url = f"{scheme}://{HOST}:{port}"

        def observe(req):
            loc = urlsplit(req.url)
            if loc.scheme not in ("http", "https"):
                return
            if loc.netloc != f"{HOST}:{port}" or loc.path.startswith("/media/"):
                context.faults.append("unexpected origin or media")
            if re.search(
                r"konva|desktopworkspace|occlusion|scratchpad", loc.path, re.I
            ):
                context.faults.append("desktop module in pocket")
            if loc.path.startswith("/api/") and not loc.path.startswith(
                ("/api/mobile/", "/api/lan/pair")
            ):
                context.faults.append("unexpected API")
            if loc.path.endswith("/sync-events"):
                calls.extend(req.post_data_json["events"])

        context.on("request", observe)
        context.on(
            "console",
            lambda m: context.faults.append(m.text) if m.type == "error" else None,
        )
        try:
            page = go(context, url + "/theme.js")
            assert page.evaluate("window.isSecureContext") is secure
            assert page.evaluate(LEGACY_DB, LEGACY) == 1
            assert page.evaluate(READ_DB, "outbox")[0]["event_id"] == LEGACY
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            t = page.get_by_test_id
            t("pocket-pin").fill(desk.get("/api/lan/info").json()["pin"])
            t("pocket-pair").tap()
            t("pocket-course").select_option("Orbit")
            expect(t("pocket-filter-study")).to_contain_text("2")
            t("pocket-filter-study").tap()
            page.wait_for_function(
                "document.querySelector('.pocket-face')?.naturalWidth>0"
            )
            pack = audit_pack(page)
            old = page.evaluate(READ_DB, "outbox")
            assert (
                len(old) == 1
                and old[0]["event_id"] == LEGACY
                and old[0]["local"]["held"] == "legacy"
            )
            assert (
                page.evaluate(
                    "async () => (await indexedDB.databases()).find(x=>x.name==='cram-coach-offline').version"
                )
                == 2
            )
            if secure:
                page.wait_for_function("navigator.serviceWorker.controller !== null")
                live = page.evaluate(SHELLS)
                assert len(live) == 1
                files = page.evaluate(FILES)
                assert "/" in files and not any(
                    f.startswith(("/api", "/media")) for f in files
                )
                assert all("konva" not in f.lower() for f in files)
                candidate = change_worker(page, static, broken=True)
                assert candidate not in live and page.evaluate(SHELLS) == live
                assert set(page.evaluate(FILES)) == set(files)
            else:
                assert page.evaluate("!('serviceWorker' in navigator)")
                expect(t("pocket-saved")).to_contain_text("仅限本页")

            context.set_offline(True)
            expect(t("pocket-sync")).to_contain_text("离线")
            # Simulate the worker's exact sentinel while the radio is still
            # reconnecting. No pending scoped score, gesture or reload to help.
            page.evaluate("""() => {
                const original = window.fetch;
                window.fetch = (...args) => {
                    if (args[0] === '/api/mobile/courses') {
                        window.fetch = original;
                        window.transportLost = true;
                        return Promise.resolve(new Response(null, {status:204,
                          headers:{'X-NaiWa-Offline':'1'}}));
                    }
                    return original(...args);
                };
            }""")
            context.set_offline(False)
            expect(t("pocket-sync")).to_have_attribute("data-online", "true")
            assert page.evaluate("window.transportLost === true")
            context.set_offline(True)
            expect(t("pocket-sync")).to_contain_text("离线")
            if secure:
                page.close()
                page = go(context, url + "/?pocket=1")
                t = page.get_by_test_id
                t("pocket-filter-study").tap()
                assert page.evaluate(SHELLS) == live
                page.wait_for_function(
                    "document.querySelector('.pocket-face')?.naturalWidth>0"
                )
                print(scheme, "front", matrix(page), flush=True)
            front = t("pocket-face").get_attribute("src")
            assert front.startswith("blob:")
            target = pack["study_cards"][0]["target"]
            t("pocket-answer").fill(target)
            t("pocket-device").tap()
            t("pocket-device").tap()
            expect(t("pocket-answer")).to_have_value(target)
            t("pocket-filter-t0").tap()
            t("pocket-filter-study").tap()
            expect(t("pocket-answer")).to_have_value(target)
            front = t("pocket-face").get_attribute("src")
            t("pocket-reveal").tap()
            expect(t("pocket-result")).to_be_visible()
            expect(t("pocket-face")).not_to_have_attribute("src", front)
            if secure:
                print(scheme, "back", matrix(page), flush=True)
            t("pocket-rate-4").tap()
            expect(t("pocket-progress")).to_have_text("1 / 2")
            t("pocket-undo").tap()
            expect(t("pocket-result")).to_be_visible()
            expect(t("pocket-answer")).to_have_count(0)
            t("pocket-rate-4").tap()
            t("pocket-answer").fill("PRIVATE_LOCAL_TEXT")
            t("pocket-reveal").tap()
            expect(t("pocket-rate-4")).to_have_count(0)
            expect(t("pocket-pending")).to_have_text("2")
            queued = page.evaluate(READ_DB, "outbox")
            assert len(queued) == 3
            ids = [q["event_id"] for q in queued[1:]]
            assert len(set(ids)) == 2 and not calls
            for event, card in zip(queued[1:], pack["study_cards"], strict=True):
                assert (
                    event["scope_id"] == pack["scope_id"]
                    and event["card_version"] == card["card_version"]
                )
            assert [q["mastery_level"] for q in queued[1:]] == [4, 1]
            if secure:
                page.close()
                page = go(context, url)
                t = page.get_by_test_id
                expect(t("pocket-pending")).to_have_text("2")
                assert [q["event_id"] for q in page.evaluate(READ_DB, "outbox")] == [
                    LEGACY
                ] + ids
            rename = desk.post(
                "/api",
                data=dict(action="course_rename", course="Orbit", new_name="Circuits"),
            )
            assert rename.ok, rename.status
            with page.expect_response(
                "**/api/mobile/sync-events", timeout=30000
            ) as sync:
                context.set_offline(False)
            assert sync.value.ok, sync.value.status
            expect(t("pocket-pending")).to_have_count(0, timeout=30000)
            assert [q["event_id"] for q in calls] == ids
            assert [q["mastery_level"] for q in calls] == [4, 1]
            # Offline recall has no current closed-book lease. Sync preserves
            # the original ratings but cannot issue a closed-book pass.
            assert all(q["closed_book"] is False for q in calls)
            assert all(q["course"] == "Circuits" for q in calls)
            assert not re.search(
                "masks|media_id|(?:PRIVATE_LOCAL_TEXT)|faces|draft|response|stroke|image",
                json.dumps(calls),
            )
            assert page.evaluate(READ_DB, "outbox")[0]["event_id"] == LEGACY
            duplicate = desk.post("/api/mobile/sync-events", data={"events": calls})
            assert duplicate.json()["duplicates"] == ids
            with closing(sqlite3.connect(data / "study.sqlite")) as db:
                assert (
                    db.execute("SELECT count(*) FROM mobile_events").fetchone()[0] == 2
                )
                assert db.execute(
                    "SELECT mastery_level FROM review_logs ORDER BY id"
                ).fetchall() == [(1,), (1,)]
            if secure:
                updated = change_worker(page, static, broken=False)
                assert set(page.evaluate(SHELLS)) == {*live, updated}
                page.close()
                page = go(context, url)
                page.wait_for_function(
                    "async key => (await caches.keys()).join()===key", arg=updated
                )
                expect(page.get_by_test_id("pocket-course")).to_have_value("Circuits")
                context.set_offline(True)
                page.close()
                page = go(context, url)
                expect(page.get_by_test_id("pocket-course")).to_have_value("Circuits")
                assert page.evaluate(SHELLS) == [updated]
                assert page.evaluate(READ_DB, "outbox")[0]["event_id"] == LEGACY
            assert not context.faults, context.faults
            print(
                scheme,
                "legacy rollback/retry, local faces, undo, rename, dedupe, zero errors",
                "SW rollback/retry and cold launches"
                if secure
                else "live offline page",
                flush=True,
            )
        finally:
            context.close()
            desk.dispose()
            browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--static", type=Path, default=ROOT / "cram_coach/static")
    parser.add_argument("--scheme", choices=["http", "https"])
    opts = parser.parse_args()
    with sync_playwright() as pw:
        for scheme in [opts.scheme] if opts.scheme else ["http", "https"]:
            with TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "static"
                shutil.copytree(opts.static, static)
                launch(pw, root, static, scheme, opts.python)


if __name__ == "__main__":
    main()
