"""Exercise every registered CLI spelling through main and the real application services."""

import argparse
from contextlib import closing, nullcontext
from functools import partial
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import sys
from threading import Thread
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.request import ProxyHandler, build_opener

import pytest

from cram_coach import (
    cli,
    db,
    desktop,
    mock_exam,
    outline,
    providers,
    service,
    updates,
    web,
)
from test_v5_mock import _model
from test_v5_papers import pdf

# Argument lists, expected JSON field, rejected arguments. Each token beginning
# with $ is replaced by an isolated path or an ID from an actual prerequisite.
CASES = {
    "demo": ("-c Atlas", "Atlas", "-c Missing"),
    "demo_clear": ("-c Orbit", "ok", "-c Missing"),
    "courses": ("", "courses", "--data-dir $file"),
    "setup": ("--daily-hours 2", "ok", "--daily-hours 25"),
    "ingest": ("$source --offline", "questions", "$data --offline"),
    "ingest_preview": ("$parent", "documents", "$data"),
    "doctor": ("", "recommendation", "--api-key $secret"),
    "settings": ("", "current_version", "--api-key $secret"),
    "check_update": ("", "latest_version", "--install"),
    "status": ("", "step", "-c Missing"),
    "next": ("", "step", "-c Missing"),
    "submit-intuition": ("Multiply", "intuition", "3+4"),
    "grade": ("12", "graded_score", "12 --mastery-level 0"),
    "confidence": ("--certain", "uncertain", "--certain --uncertain"),
    "variant": ("", "stem", "-c Missing"),
    "tag": ("misread", "mistake_tag", "not/a/tag"),
    "cheatsheet": ("", "content", "--format docx"),
    "search": ("光帆", "results", "nonexistent-query-qzqx"),
    "info": ("", "anchors", "--data-dir $file"),
    "issues": ("", "issues", "--data-dir $file"),
    "ask": ("explain --offline", "provider", "invented_task --offline"),
    "page": ("1", "body", "99999"),
    "graph": ("", "nodes", "-c Missing"),
    "export-anki": ("-o $deck", "bytes", "-o $file"),
    "audio_brief": ("--source course", "items", "-o $file"),
    "sync": ("--offline", "unchanged", "--offline --folder-ids 99999"),
    "folders": ("", "folders", "-c Missing"),
    "tree": ("", "chapters", "-c Missing"),
    "index": ("--offline", "index", "--offline -c Missing"),
    "coach_mode": ("free", "coach_mode", "disabled"),
    "overview": ("", "courses", "--minutes -1"),
    "dashboard": ("", "due_cards", "-c Missing"),
    "exam_lock": ("", "locked", "-c Missing"),
    "paper_sources": ("", "sources", "-c Missing"),
    "paper_split": (
        "--offline --file-id $paper",
        "questions",
        "--offline --file-id 99999",
    ),
    "practice_reveal": ("1", "answer", "2"),
    "drill": ("--question-id 1", "stem", "--question-id 99999"),
    "t0_mastery": ("", "total", "--limit -1"),
    "t0_attempt": ("1 --no-correct", "red_card", "1"),
    "archive": ("", "concepts", "-c Missing"),
    "assess": ("1 2", "assessment", "1 3"),
    "backup_health": ("--retry", "healthy", "--data-dir $file --retry"),
    "concept": ("1", "pages", "99999"),
    "course_delete": ("--confirm Orbit", "undo_id", "--confirm Harbor"),
    "course_rename": ("Nova", "previous_name", "Harbor"),
    "course_status": ("archived", "status", "deleted"),
    "course_trash": ("", "courses", "--data-dir $file"),
    "course_undo": ("$undo", "course", "expired"),
    "exam_readiness": ("", "metrics", "-c Missing"),
    "flashcards": ("", "cards", "-c Missing"),
    "followup": ("1 Why --offline", "prompt", "99999 Why --offline"),
    "generate": ("1 --offline", "prompt", "99999 --offline"),
    "lesson_start": ("1 --offline", "session", "99999 --offline"),
    "mastery": ("1 3", "mastery", "1 4"),
    "merge": ("--offline", "prompt", "--offline -c Missing"),
    "mistake_radar": ("", "by_tag", "-c Missing"),
    "mock_adjudicate": ("1 1 review", "report", "1 99999 review"),
    "mock_create": ("--count 1 --offline", "items", "--count 0 --offline"),
    "mock_disputes": ("", "items", "-c Missing"),
    "mock_get": ("1", "items", "99999"),
    "mock_save": (
        "1 1 --student-answer 12",
        "revision",
        "1 1 --revision 77 --student-answer 12",
    ),
    "mock_submit": ("1 --offline", "report", "99999 --offline"),
    "note": ("1 Revisit", "note", "1"),
    "outline": ("", "concepts", "-c Missing"),
    "outline_undo": ("$undo", "id_map", "99999"),
    "panorama": ("", "plan", "--offset -1"),
    "plan": ("", "plan", "--offset -1"),
    "placement": ("--answer 1 2", "count", "--answer 1 2 --answer 1 1"),
    "practice": ("1", "step", "99999"),
    "priority_queue": ("", "queue", "--minutes -1"),
    "rethink": ("1 --offline", "prompt", "99999 --offline"),
    "review": ("$card --mastery-level 1", "effective_level", "99999 --mastery-level 1"),
    "review_queue": ("", "cards", "--limit 0"),
    "snapshot_create": ("", "snapshot", "--data-dir $file"),
    "snapshot_list": ("", "snapshots", "--data-dir $file"),
    "snapshot_restore": ("$snapshot --confirm", "undo_snapshot_id", "$snapshot"),
    "srs_optimize": ("", "sample_count", "-c Missing"),
    "teach": ("1 --offline", "prompt", "99999 --offline"),
    "tutor_followup": ("1 Why --offline", "turns", "99999 Why --offline"),
    "tutor_hint": ("1 --offline", "turns", "99999 --offline"),
    "tutor_live": ("1 --offline", "live", "99999 --offline"),
    "tutor_next": ("1 --offline", "turns", "99999 --offline"),
    "tutor_reply": ("1 Length --offline", "turns", "1 --offline"),
    "tutor_reveal": ("1 --offline", "turns", "99999 --offline"),
    "tutor_start": ("1 --offline", "session", "99999 --offline"),
    "tutor_state": ("1 --offline", "turns", "99999 --offline"),
}
SERVERS = ("serve", "--web", "desktop")


def test_cli_all_registered_names_have_contract_cases():
    [registry] = [
        a for a in cli.parser()._actions if isinstance(a, argparse._SubParsersAction)
    ]
    assert set(registry.choices) | {"--web"} == set(CASES) | set(SERVERS) | {"mcp"}


@pytest.fixture(scope="module")
def seed(tmp_path_factory):
    # All connections are closed before copying the isolated template.
    data = tmp_path_factory.mktemp("cli-template")
    service.handle(data, "demo")
    return data / "study.sqlite"


@pytest.fixture
def invoke(tmp_path, monkeypatch, capsys):
    for key in list(os.environ):
        if key.startswith("CRAM_COACH_") or key in {
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
        }:
            monkeypatch.delenv(key)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    data = tmp_path / "library"

    def run(*args, reject=False, rpc_error=False):
        monkeypatch.setattr(
            sys,
            "argv",
            ["naiwa-coach", "--data-dir", str(data), "--json", *map(str, args)],
        )
        status = cli.main()
        streams = capsys.readouterr()
        assert not streams.err, streams.err
        result = json.loads(streams.out)
        if rpc_error:
            assert status == 0 and result.get("error")
        elif reject:
            assert status in (2, 4) and result.get("error"), (args, status, result)
            assert "private-sentinel" not in streams.out
        else:
            assert status == 0 and not result.get("error"), (args, status, result)
        return result

    return data, run


def prerequisites(name, data, tmp_path, monkeypatch):
    run = partial(service.handle, data, course="Orbit")
    occupied = tmp_path / "existing"
    occupied.write_bytes(b"do not overwrite")
    tokens = {
        "$file": occupied,
        "$data": data,
        "$deck": tmp_path / "deck.apkg",
        "$secret": "private-sentinel",
    }
    if name in {"ingest", "ingest_preview", "paper_split"}:
        folder = tmp_path / "inputs" / "Math"
        folder.mkdir(parents=True)
        tokens.update({"$source": folder, "$parent": folder.parent})
        if name == "paper_split":
            (folder / "exam.pdf").write_bytes(
                pdf(["1. Compute speed.", "2. Compute time."])
            )
            report = run("ingest", path=folder, offline=True)
            tokens["$paper"] = report["paper_candidates"][0]["file_id"]
        else:
            (folder / "lesson.md").write_text(
                "Anchor: speed\nQ: 2 + 3\nAnswer: 5", "utf8"
            )
    if name == "doctor":
        monkeypatch.setattr(providers, "cli_doctor", lambda *a, **kw: {})
        monkeypatch.setattr(providers, "_ollama", lambda *a: dict(available=False))
        monkeypatch.setattr(
            providers, "_openai_models", lambda *a: dict(available=False)
        )
    if name == "check_update":
        conn = MagicMock()
        response = conn.getresponse.return_value.__enter__.return_value
        response.status, response.length = 200, None
        response.read.return_value = b'{"tag_name":"v8.0.0"}'
        monkeypatch.setattr(
            updates.http.client, "HTTPSConnection", lambda *a, **kw: conn
        )
    if name in {
        "submit-intuition",
        "grade",
        "tag",
        "ask",
        "confidence",
        "variant",
        "practice_reveal",
    }:
        run("drill", question_id=1)
        if name != "practice_reveal":
            run("next")
            run("next")
            if name != "submit-intuition":
                run("submit-intuition", intuition="Multiply")
                if name != "grade":
                    run("grade", answer="0")
    if name in {
        "tutor_followup",
        "tutor_hint",
        "tutor_next",
        "tutor_reply",
        "tutor_reveal",
        "tutor_state",
    }:
        run("tutor_start", id=1, offline=True)
        if name in {"tutor_hint", "tutor_reveal", "tutor_next"}:
            run("tutor_reply", session_id=1, message="Area", offline=True)
        if name == "tutor_next":
            run("tutor_reveal", session_id=1, offline=True)
            run("tutor_reply", session_id=1, message="Multiply", offline=True)
    if name in {"review", "export-anki"}:
        tokens["$card"] = run("flashcards")["cards"][0]["id"]
    if name == "t0_attempt":
        run("file_tier", file_id=1, tier="T0")
    if name == "course_undo":
        tokens["$undo"] = run("course_delete", confirm="Orbit")["undo_id"]
    if name == "outline_undo":
        with closing(db.connect(data)) as conn, conn:
            node = dict(
                title="Updated", chapter="First", pages=[1, 2, 3], stars=3, prereqs=[]
            )
            tokens["$undo"] = outline.replace(conn, "Orbit", [node], {1, 2, 3})[
                "undo_id"
            ]
    if name == "snapshot_restore":
        tokens["$snapshot"] = run("snapshot_create")["snapshot"]["snapshot_id"]
    if name in {"mock_get", "mock_save", "mock_submit"}:
        run("mock_create", count=1)
    if name == "mock_adjudicate":
        run("mock_create", count=1, dual_grade=True)
        run("mock_save", exam_id=1, item_id=1, student_answer="12")
        with closing(db.connect(data)) as conn, conn:
            graded = mock_exam.dispatch(
                conn, "Orbit", "mock_submit", dict(exam_id=1), _model()
            )
            assert graded["report"]["dispute_count"] == 1
    return tokens


@pytest.mark.parametrize("name", CASES)
def test_cli_minimal_and_rejected_request(name, invoke, tmp_path, monkeypatch, seed):
    data, run = invoke
    data.mkdir()
    if name != "demo":
        shutil.copyfile(seed, data / "study.sqlite")
    tokens = prerequisites(name, data, tmp_path, monkeypatch)
    good, expected, bad = CASES[name]
    rejection = run(name, *(tokens.get(t, t) for t in bad.split()), reject=True)
    result = run(name, *(tokens.get(t, t) for t in good.split()))
    assert expected in result and result[expected] is not None, (name, result)
    assert tokens["$file"].read_bytes() == b"do not overwrite"
    if name in {"export-anki", "audio_brief"}:
        assert rejection["error"] == "Output already exists"
    if name == "export-anki":
        assert tokens["$deck"].read_bytes().startswith(b"PK")
    if name == "course_undo":
        assert result["ok"] and result["course"] == "Orbit"
        assert service.handle(data, "outline", "Orbit")["concepts"]
    if name == "tutor_live":
        assert result["session"]["concept_id"] == 1
        follow = [
            name,
            "--offline",
            "--session-id",
            result["session"]["id"],
            "--intent",
            "ask",
            "--message",
            "Why?",
            "--scope-id",
            result["scope_id"],
            "--last-turn-id",
            result["turns"][-1]["id"],
            "--check-id",
            result["live"]["check"]["check_id"],
        ]
        reply = run(*follow)
        assert len(reply["turns"]) > len(result["turns"])
        run(*follow, reject=True)
        run(name, "--session-id", "1", "--offline", reject=True)
    if name == "placement":
        assert result["count"] == 1
        batch = [dict(id=1, assessment=1), dict(id=2, assessment=2)]
        assert run(name, "--answers", json.dumps(batch))["count"] == 2
        run(name, "--answers", "[]", reject=True)
    if name == "paper_split":
        assert result["questions"] == 2
    if name == "check_update":
        assert result["latest_version"] == "8.0.0"


def test_cli_mcp_stdio_valid_and_invalid_request(invoke, monkeypatch):
    _, run = invoke
    request = dict(jsonrpc="2.0", id=1, method="tools/list")
    for method, key in (("tools/list", "result"), ("tools/missing", "error")):
        stream = BytesIO(json.dumps(request | dict(method=method)).encode())
        monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=stream))
        # Stdio replies use JSON-RPC error codes, not process exit codes.
        if key == "result":
            assert len(run("mcp")[key]["tools"]) == 9
        else:
            reply = run("mcp", rpc_error=True)
            assert reply[key]["code"] == -32601


@pytest.mark.parametrize("name", SERVERS)
def test_cli_servers_valid_and_invalid_request(name, invoke, monkeypatch):
    _, run = invoke
    requests = []

    def probe(url):
        with build_opener(ProxyHandler({})).open(url, timeout=5) as reply:
            requests.append((url, reply.status))

    if name == "desktop":
        # Run the real desktop HTTP server. Only the native window boundary
        # is substituted here; packaged WinForms runs in check_desktop.py.
        monkeypatch.setattr(desktop, "sys", SimpleNamespace(platform="win32"))
        monkeypatch.setattr(desktop, "_host", lambda: Path(__file__))
        monkeypatch.setattr(desktop, "_window_job", lambda _: nullcontext())
        monkeypatch.setattr(desktop, "_show", lambda host, url, *a: probe(url) or 0)
        flags = []
    else:
        serve = web.StudyServer.serve_forever

        def serve_once(server):
            thread = Thread(target=serve, args=(server, 0.1), daemon=True)
            thread.start()
            try:
                probe(f"http://127.0.0.1:{server.server_port}")
            finally:
                server.shutdown()
                thread.join()

        monkeypatch.setattr(web.StudyServer, "serve_forever", serve_once)
        flags = ["--no-open"]
    run(name, "--port", "65536", *flags, reject=True)
    result = run(name, "--port", "0", *flags)
    assert requests == [(result["url"], 200)]
