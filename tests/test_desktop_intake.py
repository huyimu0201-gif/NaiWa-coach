"""Desktop-only imports and zero-configuration probes on a fresh library."""

from contextlib import closing, contextmanager
from functools import partial
from http.client import HTTPConnection
import json
from pathlib import Path
import sys
from threading import Thread
from time import monotonic, sleep
from urllib.parse import urlencode

import pytest

from cram_coach import (
    db,
    learning_evidence,
    learning_path,
    local_tools,
    material_uploads,
    providers,
    service,
    sprint,
    web,
)


@contextmanager
def desktop(data):
    with web.server(data, 0) as server:
        thread = Thread(target=server.serve_forever, args=(0.03,), daemon=True)
        thread.start()

        def post(
            action="", *, upload=None, body=b"x", headers=None, status=200, **params
        ):
            url, mime = "/api", "application/json"
            if upload is not None:
                url = "/api/materials?" + urlencode(upload)
                mime = "application/octet-stream"
            else:
                body = json.dumps(dict(action=action, **params)).encode()
            with closing(
                HTTPConnection("127.0.0.1", server.server_port, timeout=15)
            ) as conn:
                conn.request(
                    "POST", url, body, {"Content-Type": mime, **(headers or {})}
                )
                response = conn.getresponse()
                content = response.read()
                assert response.status == status, content
                return json.loads(content)

        try:
            yield post
        finally:
            server.shutdown()
            thread.join(2)


@pytest.mark.parametrize("space", ["\u3000", "\u00a0"])
def test_interior_material_spaces_preserve_original_filename(tmp_path, space):
    name = f"第三讲{space}讲义.md"
    with desktop(tmp_path) as post:
        staged = post(upload={"name": name}, body=b"Q: 3+5\nAnswer: 8")
        assert staged["name"] == name
        assert (material_uploads.folder(tmp_path, staged["batch"]) / name).is_file()
        for bad in ("..\u3000/lecture.md", "a\u202eb.md", "a\tb.md"):
            post(upload={"name": bad}, status=400)


def test_multi_file_folder_new_append_sync_and_cleanup(tmp_path, monkeypatch):
    data = tmp_path / "library"
    folder = tmp_path / "讲义"
    folder.mkdir()
    (folder / "lesson.md").write_text("# Math\nQ: 1+2\nAnswer: 3", encoding="utf-8")

    def deny_model(*args, **kwargs):
        pytest.fail("Offline import unexpectedly called a provider")

    monkeypatch.setattr(providers, "run", deny_model)
    params = dict(
        course="Lab", offline=True, recognize_scans=False, index_mode="directory"
    )
    with desktop(data) as post:
        first = post(upload={"name": "习题.md"}, body=b"Q: 2+3\nAnswer: 5")
        assert first["path"] == "naiwa-files:" + first["batch"]
        assert str(data) not in str(first)
        batch = dict(name="习题.md", batch=first["batch"])
        other = post(upload=batch, body=b"Q: 3+4\nAnswer: 7")
        assert other["name"] == "习题 (2).md" and other["path"] == first["path"]
        preview = post("ingest_preview", path=first["path"], single=True)
        assert preview["documents"] == 2
        root = material_uploads.folder(data, first["batch"])
        post("ingest_preview", path=str(root), single=True, status=400)
        job = post(
            "start",
            task="ingest",
            paths=[first["path"], str(folder)],
            new_only=True,
            **params,
        )
        deadline = monotonic() + 8
        while (state := post("poll", job=job["job"]))["state"] != "done":
            assert monotonic() < deadline
            sleep(0.02)
        result = state["result"]
        assert result["files"] == result["questions"] == 3
        post(upload=batch, status=400)
        extra = post(upload={"name": "new.txt"}, body=b"Q: 6+7\nAnswer: 13")
        assert post("ingest", path=extra["path"], **params)["files"] == 1
        post(upload=dict(name="x.txt", batch=extra["batch"]), status=400)
        pending = post(upload={"name": "unused.txt"})["batch"]
        assert material_uploads.folder(data, pending).exists()
    assert not material_uploads.folder(data, pending).exists()
    assert (root / first["name"]).read_bytes() == b"Q: 2+3\nAnswer: 5"
    assert (root / other["name"]).read_bytes() == b"Q: 3+4\nAnswer: 7"
    assert service.handle(data, "sync", **params)["unchanged"] == 4


def test_question_only_reader_does_not_start_or_grade_a_lesson(tmp_path):
    data = tmp_path / "library"
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "forces.md").write_text("# Motion\nQ: Define speed?", encoding="utf8")
    service.handle(data, "ingest", "Nova", path=str(folder), offline=True)
    topic = service.handle(data, "outline", "Nova")["concepts"][0]["id"]
    with pytest.raises(LookupError, match="No source text"):
        service.handle(data, "tutor_live", "Nova", id=topic)
    with desktop(data) as post:
        assert post("tutor_live", course="Nova", id=topic, allow_read_only=True) == {
            "read_only": True
        }
        assert "Define speed?" in post("concept", course="Nova", id=topic)["pages"][0]["body"]
        post("tutor_live", course="Nova", id=99999, allow_read_only=True, status=404)
    with closing(db.connect(data)) as conn:
        assert not conn.execute("SELECT 1 FROM tutor_sessions").fetchone()
        assert not conn.execute("SELECT 1 FROM attempts").fetchone()


def test_desktop_only_origins_upload_bounds_and_invalid_names(tmp_path, monkeypatch):
    monkeypatch.setattr(material_uploads, "FILE_LIMIT", 8)
    monkeypatch.setattr(material_uploads, "BATCH_LIMIT", 10)
    monkeypatch.setattr(material_uploads, "MAX_FILES", 2)
    with desktop(tmp_path) as post:
        for headers in (
            {"Origin": "https://foreign.invalid"},
            {"Host": "192.0.2.1:8765"},
        ):
            post(upload={"name": "file.txt"}, headers=headers, status=403)
            for action in ("local_tools", "mcp_info", "mcp_test", "error_context"):
                post(action, headers=headers, status=403)
        for name in (
            "../x.md",
            r"C:\x.md",
            "NUL.md",
            "a:note.md",
            "a\nb.md",
            "a.exe",
            ".env",
            "",
        ):
            post(upload={"name": name}, status=400)
        post(upload={"name": "a.md", "batch": "1" * 32}, status=400)
        post(
            upload={"name": "a.md"}, headers={"Content-Type": "text/plain"}, status=403
        )
        post("ingest_preview", path="naiwa-files:../", single=True, status=400)
        assert not (tmp_path / "materials").exists()
        with pytest.raises(ValueError):
            material_uploads.Uploads(tmp_path).add("large.md", b"x" * 9)
        first = post(upload={"name": "a.md"}, body=b"12345678")
        second = dict(name="b.md", batch=first["batch"])
        post(upload=second, body=b"abc", status=400)
        post(upload=second)
        post(upload=second, status=400)
        for action in ("local_tools", "mcp_info", "mcp_test"):
            post(action, command="other", status=400)


def test_probes_stay_local_and_separate_embeddings(tmp_path, monkeypatch):
    calls = []

    def executable(name, path):
        if name != "codex":
            raise providers.cli.Failed("Not found")
        return str(tmp_path / "sensitive" / "codex.exe")

    def tags(target, path, timeout):
        calls.append((target.hostname, path, timeout))
        return dict(
            models=[
                {"name": "local-chat:8b", "capabilities": 3},
                {"name": "bge-m3:latest"},
                {"model": "nomic-embed-text"},
                {"name": "custom", "capabilities": ["embedding"]},
                {"name": "remote", "remote_host": "https://somewhere.invalid"},
                {"name": "remote:cloud"},
                {"name": "bge-reranker"},
                {"name": "not a model"},
                None,
            ]
        )

    def unexpected(*args, **kwargs):
        pytest.fail("Discovery must not run CLIs, fetch credentials or ask a model")

    monkeypatch.setenv("NAIWA_COACH_LOCAL_URL", "http://127.0.0.1:11434/service/v1")
    monkeypatch.setattr(providers.cli, "executable", executable)
    monkeypatch.setattr(providers.cli, "invoke", unexpected)
    monkeypatch.setattr(providers, "_key", unexpected)
    monkeypatch.setattr(providers, "run", unexpected)
    monkeypatch.setattr(providers, "_probe_json", tags)
    result = service.handle(tmp_path, "local_tools")
    assert calls == [("127.0.0.1", "/service/api/tags", 0.35)]
    assert result["codex"]["installed"] and not result["codex"]["verified"]
    assert not result["claude"]["available"] and "sensitive" not in str(result)
    ollama = result["ollama"]
    assert ollama["running"] and ollama["available"]
    assert ollama["models"] == ["local-chat:8b"]
    assert ollama["embedding_models"] == ["bge-m3:latest", "nomic-embed-text", "custom"]
    for reply in ({}, {"models": []}, {"models": [{"name": "nomic-embed-text"}]}):
        monkeypatch.setattr(providers, "_probe_json", lambda *args, reply=reply: reply)
        report = service.handle(tmp_path, "local_tools")["ollama"]
        assert not report["available"]
        assert report["running"] == ("models" in reply)


def test_explicit_teacher_check_uses_reasoning_route_without_material(
    tmp_path, monkeypatch
):
    prompts = []

    class Local:
        def __init__(self, url, model, timeout, **kwargs):
            assert model == "teacher:8b"

        def complete(self, content, cancel, on_delta):
            prompts.append(content)
            return "OK"

    monkeypatch.setattr(providers, "LocalProvider", Local)
    monkeypatch.setenv("NAIWA_COACH_CORE", "offline")
    monkeypatch.setenv("NAIWA_COACH_REASONING_PROVIDER", "local")
    monkeypatch.setenv("NAIWA_COACH_REASONING_MODEL", "teacher:8b")
    assert service.model(tmp_path, "test")["provider"] == "offline"
    for _ in range(2):
        result = service.model(tmp_path, "test_teacher", message="private")
        assert result["provider"] == "local" and not result["cache_hit"]
    assert len(prompts) == 2 and "private" not in str(prompts)


def test_mcp_info_and_real_stdio_use_same_private_library(tmp_path, monkeypatch):
    data = tmp_path / "library with spaces"
    service.handle(data, "setup", "Private subject")
    with desktop(data) as post:
        info = post("mcp_info")
        assert Path(info["command"]).samefile(sys.executable)
        args = ["mcp", "--data-dir", str(data.resolve())]
        assert info["args"] == ["-m", "cram_coach", *args]
        assert info["custom_data_dir"]
        assert post("mcp_test") == dict(ok=True, courses=1, tools=info["tools"])
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    assert local_tools.mcp_info(data)["args"] == args
    monkeypatch.setattr(db, "DEFAULT", data)
    assert local_tools.mcp_info(data)["args"] == ["mcp"]

    def failed(*args):
        raise providers.cli.Failed("private child stderr")

    monkeypatch.setattr(providers.cli, "invoke", failed)
    check = local_tools.McpCheck()
    assert check.run(data) == dict(
        ok=False, courses=0, tools=0, error="mcp_unavailable"
    )
    check.close()
    assert not check.run(data)["ok"]


@pytest.fixture
def run(tmp_path):
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.executescript("""
            INSERT INTO courses(name) VALUES('Lab'),('Other');
            INSERT INTO concepts(id,course,chapter,title,stars,locked)
              VALUES(1,'Lab','Math','乘法计算',3,1);
            INSERT INTO files(id,course,path) VALUES(1,'Lab','Math.md');
            INSERT INTO pages VALUES(1,'Lab',1,'Math.md',1,'Math','Private notes',0,'乘法计算');
            INSERT INTO concept_pages VALUES(1,1,1);
            INSERT INTO questions(course,page_id,concept_id,stem,answer)
              VALUES('Lab',1,1,'2 × 4','8'),('Lab',1,1,'71 × 3','213');
        """)
    return partial(service.handle, tmp_path, course="Lab")


def test_error_context_reads_one_submitted_response_only(tmp_path, run):
    check = run("verification_start", concept_id=1)["check"]
    assert not run("error_profile")["items"]
    run("verification_submit", token=check["token"], answer="212")
    history = run("error_profile")
    eid = history["items"][0]["id"]
    expected = dict(question="71 × 3", answer="212", reference="213")
    assert run("error_context", id=eid) == expected
    with closing(db.connect(tmp_path)) as conn:
        conn.execute("PRAGMA query_only=ON")
        assert learning_evidence.error_context(conn, "Lab", dict(id=eid)) == expected
    assert history == run("error_profile")
    with pytest.raises(LookupError):
        run("error_context", course="Other", id=eid)
    for params in (dict(id=True), dict(id=0), dict(id=eid, qid=1)):
        with pytest.raises(ValueError):
            run("error_context", **params)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE courses SET current=2,step=4 WHERE name='Lab'")
        conn.execute("UPDATE questions SET options=? WHERE id=2", ("A. 212\nB. 213",))
    detail = run("error_context", id=eid)
    assert detail["options"] == ["A. 212", "B. 213"] and "reference" not in detail
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE verification_trials SET outcome=NULL")
    with pytest.raises(LookupError):
        run("error_context", id=eid)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE verification_trials SET outcome='miss'")
        conn.execute("INSERT INTO paper_sealed VALUES(1,1)")
    with pytest.raises(LookupError):
        run("error_context", id=eid)


def test_error_context_self_rating_never_returns_review_note_or_back(tmp_path, run):
    with closing(db.connect(tmp_path)) as conn, conn:
        learning_path.complete(conn, "Lab", 1)
        card = conn.execute(
            "SELECT id,front FROM available_cards WHERE question_id IS NULL"
        ).fetchone()
    run("review", card_id=card["id"], mastery_level=1, note="private")
    cause = run("error_profile")["items"][0]
    assert run("error_context", id=cause["id"]) == dict(
        question=card["front"], answer=""
    )


def test_error_context_mock_drafts_closed_exams_and_dismissal(run):
    exam = run("mock_create", count=1)
    item = exam["items"][0]
    run(
        "mock_save",
        exam_id=exam["exam_id"],
        item_id=item["item_id"],
        student_answer="17",
    )
    assert not run("error_profile")["items"]
    run("mock_submit", exam_id=exam["exam_id"])
    cause = run("error_profile")["items"][0]
    assert cause["review_log_id"] and not cause["attempt_id"]
    assert run("error_context", id=cause["id"]) == dict(
        question="2 × 4", answer="17", reference="8"
    )
    exam = run("mock_create", mode="closed", count=1)
    with pytest.raises(sprint.ExamLocked):
        run("error_context", id=cause["id"])
    run("mock_submit", exam_id=exam["exam_id"])
    run("correct_error", id=cause["id"], tag=None)
    with pytest.raises(LookupError):
        run("error_context", id=cause["id"])
