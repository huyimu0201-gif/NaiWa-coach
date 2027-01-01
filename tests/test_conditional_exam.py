from contextlib import closing
from datetime import UTC, datetime, timedelta
from http.client import HTTPConnection
import json
from threading import Thread

from cram_coach import mock_exam, service, sprint, web
from test_course_scale import COURSE, populate


def test_conditional_reads_follow_closed_exam_until_submission(tmp_path, monkeypatch):
    class Clock(datetime):
        instant = datetime(2026, 1, 1, 12, tzinfo=UTC)

        @classmethod
        def now(cls, tz=None):
            return cls.instant.astimezone(tz)

    monkeypatch.setattr(sprint, "datetime", Clock)
    monkeypatch.setattr(mock_exam, "_now", lambda: Clock.instant)
    populate(tmp_path, files=1, pages_per_file=10)
    with web.server(tmp_path, 0) as app, closing(HTTPConnection(*app.server_address, timeout=10)) as client:
        worker = Thread(target=app.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        tags = {}

        def request(action, status):
            headers = {"Content-Type": "application/json"}
            if action in tags:
                headers["If-None-Match"] = tags[action]
            client.request("POST", "/api", json.dumps(dict(course=COURSE, action=action)), headers)
            response = client.getresponse()
            body = response.read()
            assert response.status == status, (action, response.status)
            if status == 304:
                assert not body and response.getheader("ETag") == tags[action]
                return
            if status == 200:
                tags[action] = response.getheader("ETag")
                assert tags[action]
            else:
                assert not response.getheader("ETag")
            return json.loads(body)

        try:
            for action in ("tree", "outline", "dashboard", "overview"):
                request(action, 200)
                request(action, 304)
            exam = service.handle(tmp_path, "mock_create", COURSE, count=1, mode="closed", duration_min=1)
            assert request("overview", 200)["courses"][0]["locked"]
            dashboard = request("dashboard", 200)
            assert dashboard["locked"] and not dashboard["due_cards"]
            assert dashboard["active_exam"]["remaining_seconds"] == 60
            request("dashboard", 304)
            # Within one dashboard cache minute, the live countdown must still tick.
            for advance, remaining in ((7, 53), (53, 0)):
                Clock.instant += timedelta(seconds=advance)
                assert request("dashboard", 200)["active_exam"]["remaining_seconds"] == remaining
                for action in ("tree", "outline"):
                    lock = request(action, 423)
                    assert lock["exam"]["remaining_seconds"] == remaining
            service.handle(tmp_path, "mock_submit", COURSE, exam_id=exam["exam_id"], tier="local")
            assert not request("overview", 200)["courses"][0]["locked"]
            assert request("dashboard", 200)["active_exam"] is None
            request("tree", 304)
        finally:
            app.shutdown()
            worker.join(timeout=5)
