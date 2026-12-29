"""Loopback transport matrix. All destructive operations target disposable libraries."""

from contextlib import closing
from http.client import HTTPConnection
from io import BytesIO
import json
import os
from threading import Thread, Event
from zipfile import ZipFile

import pytest
from PIL import Image

from cram_coach import web, db, providers
import test_verification
import test_naiwa_package

course = test_verification.course
author = test_naiwa_package.author

STATIC = (
    "/",
    "/index.html",
    "/sw.js",
    "/theme.js",
    "/markdown.js",
    "/manifest.webmanifest",
)
GET = (
    *web.READ_ROUTES,
    "/api/manual",
    "/api/lan/info",
    "/api/mobile/courses",
    "/api/mobile/snapshot/Math",
    "/api/course/node-digest?course=Math&concept_id=1",
    "/api/home-summary",
    "/export/obsidian/Math",
    "/export/snapshot",
    "/export/snapshot/Math",
    "/export/exam-kit/Math",
    "/export/course/Math",
    "/export/naiwa/Math?private=0",
    "/export/anki/Math",
    "/media/Math/1",
    "/events/unknown",
    "/events/unknown?format=sse",
)
RESTORES = (
    "/restore/snapshot",
    "/restore/snapshot/Math",
    "/restore/course/Math",
    "/restore/naiwa/Student?private=0",
)
POST = (
    *web.WRITE_ROUTES,
    "/api",
    "/api/lan/pair",
    "/api/mobile/sync-events",
    "/api/course/node-digest/summarize",
    *RESTORES,
    "/upload/Math",
    "/api/materials?name=x.pdf",
)


@pytest.fixture
def local(tmp_path, monkeypatch):
    for name in list(os.environ):
        if name.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))

    def launch(location):
        server = web.server(location, 0)
        thread = Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        running.append((server, thread))

        def request(
            path, body=None, status=200, *, headers=None, mime="application/json"
        ):
            if body is not None and not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode("utf8")
            with closing(HTTPConnection(*server.server_address, timeout=12)) as client:
                client.request(
                    "GET" if body is None else "POST",
                    path,
                    body,
                    {"Content-Type": mime, **(headers or {})},
                )
                response = client.getresponse()
                raw = response.read()
                assert response.status == status, (path, response.status, raw[:160])
                if response.headers.get_content_type() == "application/json":
                    return json.loads(raw)
                return raw

        return request

    running = []
    yield launch
    for server, thread in reversed(running):
        server.shutdown()
        thread.join()
        server.server_close()


def test_http_route_matrix_origin_and_payload_boundaries(local, tmp_path):
    request = local(tmp_path)
    assert (len(GET), len(POST), len(STATIC)) == (20, 30, 6)
    foreign = {"Origin": "https://foreign.invalid"}
    for path in GET:
        assert request(path, status=403, headers=foreign) == {}
    for path in POST:
        assert request(path, {}, 403, headers=foreign) == {}
    for path in (
        *web.WRITE_ROUTES,
        "/api",
        "/api/lan/pair",
        "/api/mobile/sync-events",
        "/api/course/node-digest/summarize",
    ):
        assert request(path, b"[]", 400)["error"]
    for path in STATIC:
        assert request(path)
    assert request("/api/lan/pair", {"pin": "000000"}, 403) == {"ok": False}
    assert not request("/api/lan/info")["enabled"]
    assert request("/api/manual?lang=en")
    assert not request("/api/home-summary")["courses"]
    assert request("/api/providers/presets")["presets"]
    assert request("/api/providers/identify", {})["needs_selection"]
    assert request("/api/providers/configure", {}, 400)["error"]
    assert (
        request("/api", dict(action="index", course="Test", index_mode="ai"), 409)[
            "error"
        ]
        == "index_preview_required"
    )
    assert request("/api", dict(action="courses", _pool="hidden"), 400)["error"]
    assert not request("/api", {"action": "courses"})["courses"]


@pytest.mark.parametrize("blind", [True, False])
def test_http_learning_aliases_and_exam_locks(local, course, tmp_path, blind):
    request = local(tmp_path)
    target = dict(course="Lab", concept_id=1)
    if blind:
        assert (
            len(
                request("/api/verification/blind", dict(course="Lab", count=2))["items"]
            )
            == 2
        )
    else:
        trial = request("/api/verification/start", target)["check"]
        answer = dict(course="Lab", token=trial["token"], answer="213")
        assert request("/api/verification/submit", answer)["verified_mastery"]
        assert (
            request("/api/verification/submit", answer, 409)["error"] == "stale_check"
        )
    assert request("/api/lessons/skip", target)["in_remediation"]
    assert request("/api/remediation", dict(course="Lab"))["items"]
    assert request("/api/errors/correct", dict(target, tag="english"))["items"]
    assert request("/api/errors/profile", target)["counts"]["english"] == 1
    assert request("/api/course/material-health", target)["pages"]
    assert request("/api/course/evergreen", dict(target, evergreen=True))["evergreen"]
    assert request("/api/course/file-tier", dict(course="Lab", file_id=1, tier="T0"))
    course("mock_create", mode="closed", count=1)
    for path in (
        "/api/lessons/skip",
        "/api/remediation",
        "/api/verification/start",
        "/api/verification/submit",
        "/api/errors/profile",
        "/api/course/evergreen",
        "/api/course/material-health",
        "/api/course/erratum",
        "/api/study-cards",
    ):
        assert request(path, target, 423)["error"] == "exam_locked"
    for path in (
        "/api/mobile/snapshot/Lab",
        "/export/obsidian/Lab",
        "/export/snapshot/Lab",
        "/export/snapshot",
        "/export/exam-kit/Lab",
        "/export/course/Lab",
        "/export/naiwa/Lab?private=0",
        "/export/anki/Lab",
    ):
        assert request(path, status=423)["locked"]


def test_http_binary_exports_restore_roundtrips_and_reject_damage(
    local, author, tmp_path
):
    source = local(author)
    assert source("/export/exam-kit/Math").startswith(b"<!doctype html>")
    for path in ("/export/obsidian/Math", "/export/anki/Math"):
        with ZipFile(BytesIO(source(path))) as archive:
            assert archive.namelist() and archive.testzip() is None
    for i, (path, target) in enumerate(
        zip(
            (
                "/export/snapshot",
                "/export/snapshot/Math",
                "/export/course/Math",
                "/export/naiwa/Math?private=0",
            ),
            RESTORES,
            strict=True,
        )
    ):
        payload = source(path)
        dest = local(tmp_path / f"copy-{i}")
        mime = "application/vnd.naiwa.course+zip" if i == 3 else "application/zip"
        assert dest(target, b"invalid archive", 400, mime=mime)["error"]
        assert not dest("/api", {"action": "courses"})["courses"]
        result = dest(target, payload, mime=mime)
        assert result["created"] if i == 3 else result["ok"]
        expected = "Student" if i == 3 else "Math"
        assert dest("/api", dict(action="outline", course=expected))["concepts"]
        if i != 3:
            assert dest(target, payload, 400, mime=mime)["error"]
            assert dest(target + "?replace=1", payload, mime=mime)["ok"]


def test_http_card_upload_library_retry_delete_and_undo(local, author):
    request = local(author)
    assert request("/api/backups/health")["healthy"]
    [daily] = request("/api/backups/snapshots")["snapshots"]
    folder = author / "backups"
    (folder / f"study-{daily['snapshot_id']}.sqlite").write_bytes(b"broken")
    assert not request("/api/backups/health")["healthy"]
    repaired = request("/api", dict(action="backup_health", retry=True))
    assert (
        repaired["healthy"]
        and repaired["snapshots"][0]["snapshot_id"] != daily["snapshot_id"]
    )
    [saved] = (folder / "quarantine").rglob("*.sqlite")
    assert saved.read_bytes() == b"broken"
    snapshot = request("/api/backups/create", {})["snapshot"]["snapshot_id"]
    request("/api/backups/restore", dict(snapshot_id=snapshot), 400)
    assert request(
        "/api/course/erratum",
        dict(
            course="Math",
            question_id=1,
            page_id=1,
            answer="12",
            analysis="Add",
            version_notes="checked",
        ),
    )["ok"]
    page = request("/api", dict(action="page", course="Math", id=1))
    args = dict(
        course="Math",
        scope_id=page["scope_id"],
        page_id=1,
        mode="excerpt",
        page_version=page["page_version"],
        front="Result?",
        back="Twelve",
    )
    assert request("/api/study-cards", dict(args, scope_id="stale"), 404)["error"]
    assert request("/api/study-cards", args)["card_ids"]
    image = BytesIO()
    Image.new("RGB", (16, 16), "blue").save(image, "PNG")
    mid = request("/upload/Math", image.getvalue(), mime="image/png")["id"]
    assert request("/upload/Math", b"invalid image", 400, mime="image/png")["error"]
    assert request(f"/media/Math/{mid}").startswith(b"\x89PNG")
    request(f"/media/Math/{mid}?scope=stale&version=stale", status=404)
    material = request(
        "/api/materials?name=sheet.md",
        b"Q: 1+1\nAnswer: 2",
        mime="application/octet-stream",
    )
    assert (
        request(
            "/api",
            dict(
                action="ingest",
                course="Fresh",
                paths=[material["path"]],
                offline=True,
                index_mode="directory",
            ),
        )["questions"]
        == 1
    )
    assert request("/api/course/status", dict(course="Fresh", status="archived"))["ok"]
    assert request("/api/course/rename", dict(course="Fresh", new_name="Copy"))["ok"]
    request("/api/course/delete", dict(course="Copy", confirm="Other"), 400)
    removed = request("/api/course/delete", dict(course="Copy", confirm="Copy"))
    assert request("/api/course/trash")["courses"][0]["undo_id"] == removed["undo_id"]
    assert request("/api/course/undo", dict(course="Copy", undo_id=removed["undo_id"]))[
        "ok"
    ]
    assert request("/api/backups/restore", dict(snapshot_id=snapshot, confirm=True))[
        "undo_snapshot_id"
    ]
    assert [row["name"] for row in request("/api/mobile/courses")["courses"]] == [
        "Math"
    ]
    assert request("/api/mobile/snapshot/Math")["scope_id"] != page["scope_id"]
    assert request("/api/mobile/sync-events", dict(events=[])) == dict(
        accepted=[], duplicates=[]
    )
    assert request("/api/mobile/sync-events", dict(events=[None]), 400)["error"]


def test_http_live_stream_cancel_and_cursor_errors(local, author, monkeypatch):
    request = local(author)
    begun = Event()

    def generate(data, cancel, on_delta, **kwargs):
        on_delta("第一行\n🧭")
        begun.set()
        assert cancel.wait(8)
        return dict(text="discarded")

    monkeypatch.setattr(web, "model", generate)
    job = request("/api", dict(action="start", task="test", course="Math"))["job"]
    assert begun.wait(5)
    path = f"/events/{job}"
    assert request(path + "?cursor=-1", status=400)["error"] == "Invalid cursor"
    assert request("/api", dict(action="cancel", job=job))["state"] in {
        "cancel_requested",
        "cancelled",
    }
    for suffix in ("", "?format=sse"):
        raw = request(path + suffix).decode()
        frames = [
            json.loads(row[6:]) for row in raw.splitlines() if row.startswith("data: ")
        ]
        assert frames[-1]["state"] == "cancelled" and "discarded" not in raw
        assert ("event: error" in raw) == bool(suffix)


def test_http_digest_read_and_serialized_summary(local, author, monkeypatch):
    request = local(author)
    with closing(db.connect(author)) as conn, conn:
        conn.executemany(
            "INSERT INTO concept_messages(concept_id,role,content) VALUES(1,?,?)",
            [("user", "why"), ("assistant", "because")],
        )
    monkeypatch.setattr(
        providers,
        "run",
        lambda *a, **kw: dict(
            provider="local", text=json.dumps(dict(points=["一", "二", "三"]))
        ),
    )
    assert (
        request("/api/course/node-digest?course=Math&concept_id=1")["conversation"][
            "rounds"
        ]
        == 1
    )
    summary = request(
        "/api/course/node-digest/summarize", dict(course="Math", concept_id=1)
    )
    assert summary["summary"] == ["一", "二", "三"]
