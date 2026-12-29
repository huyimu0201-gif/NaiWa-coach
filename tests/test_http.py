import json
import subprocess
import sys
import threading
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import pytest
from cram_coach.web import server


def test_server_startup_failure_releases_listener_and_database(tmp_path):
    import sqlite3

    class BrokenTLS:
        def wrap_socket(self, listening, *, server_side):
            assert server_side
            self.address = listening.getsockname()
            self.socket = listening
            raise OSError("TLS initialization failed")

    tls = BrokenTLS()
    with pytest.raises(OSError, match="TLS initialization failed"):
        server(tmp_path, 0, tls=tls)
    assert tls.socket.fileno() == -1
    with server(tmp_path, tls.address[1]):
        pass
    database = next(tmp_path.glob("*.sqlite*"))
    with sqlite3.connect(database) as connection:
        connection.execute("BEGIN EXCLUSIVE")


@pytest.fixture
def api(tmp_path):
    data = tmp_path / "state"
    with server(data, 0) as srv:
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        url = f"http://127.0.0.1:{srv.server_port}"

        def post(action, **kwargs):
            payload = json.dumps(dict(action=action, course="Echo", **kwargs)).encode()
            with urlopen(
                Request(url + "/api", payload, {"Content-Type": "application/json"}),
                timeout=10,
            ) as response:
                return json.load(response)

        try:
            yield post, data, url
        finally:
            srv.shutdown()
            t.join()


def cmd(data, *args):
    p = subprocess.run(
        [
            sys.executable,
            "-m",
            "cram_coach.cli",
            "--data-dir",
            str(data),
            "-c",
            "Echo",
            "--json",
            *args,
        ],
        capture_output=True,
        timeout=15,
    )
    return p.returncode, json.loads(p.stdout)


def test_manual_is_read_only_and_reports_live_effective_routes(api, monkeypatch):
    from cram_coach import local_tools, providers
    from cram_coach.providers import cli

    post, data, url = api

    def get():
        with urlopen(url + "/api/manual", timeout=10) as response:
            assert response.headers.get_content_type() == "application/json"
            return json.load(response)

    def unexpected(*args, **kwargs):
        pytest.fail("GET /api/manual must not run a model or a subprocess")

    monkeypatch.setattr(providers, "run", unexpected)
    monkeypatch.setattr(cli, "invoke", unexpected)
    initial = get()
    assert initial["language"] == "zh-CN"
    assert len(initial["sections"]) == len({section["id"] for section in initial["sections"]}) == 7
    for section in initial["sections"]:
        assert set(section) == {"id", "title", "summary", "keywords", "route_target", "items"}
        assert section["keywords"] and section["items"]
        assert all(item["title"] and item["body"] for item in section["items"])
    runtime = initial["runtime_summary"]
    assert set(runtime["ai_routing"]) == {"teaching", "vision", "organizing", "grading"}
    assert all(route["mode"] == "完全离线" for route in runtime["ai_routing"].values())
    assert runtime["local_data_directory"]["path"] == str(data.resolve())
    assert runtime["local_data_directory"]["read_only"] is True
    assert runtime["mcp"] == dict(transport="stdio", tool_count=local_tools.mcp_info(data)["tools"], status="untested")

    monkeypatch.setenv("NAIWA_COACH_CORE", "local")
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "openai")
    monkeypatch.setenv("NAIWA_COACH_INDEX_PROVIDER", "codex")
    monkeypatch.setenv("NAIWA_COACH_VISION_PROVIDER", "anthropic")
    monkeypatch.setenv("NAIWA_COACH_VISION", "false")
    monkeypatch.setenv("NAIWA_COACH_API_KEY", "manual-test-secret")
    monkeypatch.setattr(cli, "executable", lambda name, path: "mock-launcher")

    current = get()
    routes = current["runtime_summary"]["ai_routing"]
    assert routes["teaching"] == routes["grading"]
    assert routes["teaching"]["provider_id"] == "openai"
    assert routes["teaching"]["mode"] == "在线服务" and routes["teaching"]["status"] == "untested"
    assert routes["organizing"]["provider_id"] == "codex" and routes["organizing"]["mode"] == "本机工具"
    assert routes["vision"]["mode"] == "完全离线" and routes["vision"]["status"] == "disabled"
    assert "manual-test-secret" not in json.dumps(current)
    assert not (data / "config.toml").exists()

    def mcp_reply(*args):
        return "\n".join(json.dumps(dict(id=index, result=result)) for index, result in enumerate([
            {"protocolVersion": local_tools.mcp_server.VERSIONS[0]},
            {"tools": [{"name": "list_courses"}]},
            {"isError": False, "structuredContent": {"courses": []}},
        ], 1))

    monkeypatch.setattr(cli, "invoke", mcp_reply)
    assert post("mcp_test")["ok"]
    assert get()["runtime_summary"]["mcp"]["status"] == "available"


def test_session(api, tmp_path):
    post, data, url = api
    src = tmp_path / "course"
    src.mkdir()
    (src / "questions.md").write_text(
        "Anchor: S = a × b\nQ: 3 × 4 = ?\nAnswer: 12\nAnalysis: multiply the lengths",
        encoding="utf8",
    )
    assert post("ingest", path=str(src), template="stem_formula")["questions"] == 1
    assert cmd(data, "search", "无匹配")[0] == 4
    assert cmd(data, "next")[1]["step"] == 1
    assert post("next")["step"] == 2
    assert post("next")["step"] == 3
    with pytest.raises(HTTPError):
        post("grade", answer="12")
    assert cmd(data, "submit-intuition", "面积会变大")[1]["step"] == 4
    assert post("status")["derivation"]
    assert post("grade", answer="11")["mistakes"] == 1
    assert post("tag", tag="arithmetic")["heat"]["arithmetic"] == 1
    assert post("variant")["step"] == 1


def test_job(api, monkeypatch):
    post, data, url = api
    monkeypatch.setattr(
        "cram_coach.web.model", lambda data, cancel, **kw: cancel.wait(2)
    )
    key = post("start", task="test")["job"]
    assert post("poll", job=key)["state"] == "running"
    assert post("cancel", job=key)["state"] == "cancel_requested"


def test_local_boundary(api):
    post, data, url = api
    with pytest.raises(HTTPError) as e:
        urlopen(
            Request(
                url + "/api",
                b"{}",
                {"Origin": "https://example.org", "Content-Type": "application/json"},
            )
        )
    assert e.value.code == 403
