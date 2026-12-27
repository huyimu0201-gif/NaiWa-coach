"""Cross-library sharing and updates, always with disposable source folders."""

from contextlib import closing
from hashlib import sha256
from io import BytesIO
import json
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zipfile import ZipFile

import pytest

from cram_coach import course_package as package
from cram_coach import db, service, snapshots, sprint, srs, web


def _learn(data, course, owner):
    with closing(db.connect(data)) as conn, conn:
        cid, qid = conn.execute(
            """SELECT cp.concept_id,q.id FROM questions q JOIN concept_pages cp
               ON cp.page_id=q.page_id WHERE q.course=? ORDER BY q.id LIMIT 1""",
            (course,),
        ).fetchone()
        conn.execute(
            """UPDATE concepts SET assessment=2,assessed=1,mastery=3,
               mastery_level=5,lesson_passed=1 WHERE id=?""",
            (cid,),
        )
        conn.execute(
            "INSERT INTO concept_notes(concept_id,note) VALUES(?,?)",
            (cid, owner + "-notes"),
        )
        aid = conn.execute(
            """INSERT INTO attempts(course,qid,response,score,feedback)
               VALUES(?,?,?,0,'[]')""",
            (course, qid, owner + "-answer"),
        ).lastrowid
        card = srs._ensure(
            conn, course, cid, qid, "question", owner + "-front", "12", "ref"
        )
        srs._answer(conn, course, card, 1, attempt_id=aid, note=owner + "-review")


@pytest.fixture
def author(tmp_path):
    data = tmp_path / "author"
    root = tmp_path / "materials"
    root.mkdir()
    (root / "final.md").write_text(
        "## Page 2\nAnchor: Rules\nQ: 4 + 8 = ?\nAnswer: 12\nAnalysis: Add\n"
        "## Page 7\nAnchor: Geometry\nQ: 2 x 4\nA. 5\nB. 8\nAnswer: B\n",
        encoding="utf8",
    )
    service.handle(data, "ingest", "Math", path=root, index_mode="directory")
    with closing(db.connect(data)) as conn, conn:
        conn.execute("UPDATE concepts SET prereqs='[1]' WHERE id=2")
        conn.execute("UPDATE questions SET concept_id=id")
        conn.execute("UPDATE courses SET intuition='teacher-draft',term='private-term'")
    _learn(data, "Math", "teacher")
    return data


def _read(raw):
    with ZipFile(BytesIO(raw)) as z:
        return {k: json.loads(z.read(k)) for k in z.namelist()}


def _rewrite(raw, mutate):
    layers = _read(raw)
    mutate(layers)
    info = layers.pop("manifest.json")
    payload = {k: json.dumps(v).encode() for k, v in layers.items()}
    info["layers"] = {k: sha256(value).hexdigest() for k, value in payload.items()}
    info["revision"] = package._revision(info["layers"])
    output = BytesIO()
    with ZipFile(output, "w") as z:
        z.writestr("manifest.json", json.dumps(info))
        for k, value in payload.items():
            z.writestr(k, value)
    return output.getvalue()


def _history(data, course):
    with closing(db.connect(data)) as conn:
        return [
            [tuple(row) for row in conn.execute("SELECT " + sql, (course,))]
            for sql in (
                "id,assessment,assessed,mastery,mastery_level,lesson_passed FROM concepts WHERE course=?",
                "* FROM attempts WHERE course=?",
                "* FROM srs_cards WHERE course=?",
                "r.* FROM review_logs r JOIN srs_cards c ON c.id=r.card_id WHERE c.course=?",
                "n.* FROM concept_notes n JOIN concepts c ON c.id=n.concept_id WHERE c.course=?",
                "* FROM mobile_scopes WHERE name=?",
            )
        ]


def test_default_public_projection_and_offline_round_trip(author, tmp_path):
    service.handle(
        author, "quick_capture", "Math", text="teacher-clip", answer="teacher-private"
    )
    with closing(db.connect(author)) as conn, conn:
        conn.execute(
            """INSERT INTO questions(course,page_id,parent,stem,answer,label)
               VALUES('Math',1,1,'teacher-variant','secret','generated')"""
        )
        conn.execute("UPDATE pages SET body='teacher-raw'")
    raw = package.export_course(author, "Math", version_notes="Edition 1")
    layers = _read(raw)
    assert set(layers) == {"manifest.json", "structure.json", "verification.json"}
    strings = json.dumps(layers, ensure_ascii=False)
    for private in (
        "teacher-",
        "private-term",
        "assessment",
        "fsrs_",
        "attempts",
        "mobile_scopes",
    ):
        assert private not in strings
    graph = layers["structure.json"]
    assert graph["concepts"][1]["prereqs"] == [graph["concepts"][0]["key"]]
    assert [q["kind"] for q in graph["questions"]] == ["arithmetic", "choice"]
    assert "answer" not in graph["questions"][0]
    refs = layers["verification.json"]
    assert refs["version_notes"] == "Edition 1"
    assert [s["page"] for s in refs["sources"]] == [2, 7]
    assert refs["corrections"][0]["analysis"] == "Add"
    dest = tmp_path / "student"
    result = package.import_course(dest, raw, "我的数学")
    assert result["created"] and result["questions"] == 2
    assert not result["private_imported"] and result["version_notes"] == "Edition 1"
    with closing(db.connect(dest)) as conn:
        for table in (
            "attempts",
            "review_logs",
            "srs_cards",
            "source_roots",
            "bindings",
        ):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone()
        assert (
            conn.execute(
                "SELECT count(*) FROM files f JOIN text_only t ON t.file_id=f.id WHERE root=''"
            ).fetchone()[0]
            == 1
        )
    outline = service.handle(dest, "outline", "我的数学")["concepts"]
    assert outline[1]["prereqs"] == [outline[0]["id"]]
    assert not any(n["lesson_passed"] for n in outline)
    assert service.handle(dest, "search", "我的数学", query="Geometry")["results"]
    assert service.handle(dest, "next", "我的数学")["stem"] in {"4 + 8 = ?", "2 x 4"}


def test_paths_keys_and_quarantined_material_are_not_public(author, monkeypatch):
    (author / "config.toml").write_text('[web]\napi_key="stored-secret"\n', "utf8")
    monkeypatch.setenv("NAIWA_COACH_API_KEY", "local-secret")
    with closing(db.connect(author)) as conn, conn:
        conn.execute(
            "UPDATE concepts SET title='stored-secret', section='local-secret', chapter=?",
            ("/Users/" + "unsafe/path",),
        )
        conn.execute(
            r"""UPDATE pages SET filename=?,anchor='\\server\unsafe\key'""",
            (r"C:\Users" + r"\unsafe\math.pdf",),
        )
        conn.execute("UPDATE questions SET analysis='sk-proj-unsafe-key'")
        conn.execute(
            "INSERT INTO transcriptions VALUES(2,'digest','example','private-transcript')"
        )
        conn.execute("UPDATE questions SET answer='private-transcript' WHERE id=2")
    raw = package.export_course(
        author, "Math", version_notes=r"new D:\unsafe\tmp\a.pdf"
    )
    layers = _read(raw)
    text = json.dumps(layers)
    for marker in (
        "stored-secret",
        "local-secret",
        "unsafe",
        "private-transcript",
        "server",
    ):
        assert marker not in text
    assert layers["verification.json"]["sources"][0]["filename"] == "math.pdf"
    assert len(layers["structure.json"]["concepts"]) == 1


def test_optional_private_layer_requires_two_opt_ins_and_remaps_ids(author, tmp_path):
    dest = tmp_path / "receiver"
    service.handle(dest, "demo", "Atlas")
    clean = package.export_course(author, "Math")
    payload = package.export_course(author, "Math", include_private=True)
    public, shared = _read(clean), _read(payload)
    assert public["manifest.json"]["revision"] == shared["manifest.json"]["revision"]
    assert public["structure.json"] == shared["structure.json"]
    assert public["verification.json"] == shared["verification.json"]
    assert "teacher-answer" in json.dumps(shared["private.json"])
    assert package.import_course(dest, payload, "Public")["private_ignored"]
    assert not _history(dest, "Public")[1]
    result = package.import_course(dest, payload, "Personal", include_private=True)
    assert result["private_imported"] and not result["private_ignored"]
    before, after = _history(author, "Math"), _history(dest, "Personal")
    assert after[0][0][1:] == before[0][0][1:]
    assert after[1][0][3:] == before[1][0][3:]
    assert after[2][0][9:] == before[2][0][9:]
    assert after[2][0][0] != before[2][0][0]
    assert json.loads(after[2][0][8])["card_id"] == after[2][0][0]
    assert after[3][0][1] == after[2][0][0] and after[3][0][12] == after[1][0][0]
    assert "teacher-review" in after[3][0]
    service.handle(dest, "review", "Personal", card_id=after[2][0][0], mastery_level=4)
    assert len(_history(dest, "Personal")[3]) == 2


def test_updates_merge_public_fields_and_never_overwrite_student_history(
    author, tmp_path
):
    dest = tmp_path / "receiver"
    initial = package.export_course(author, "Math")
    first = package.import_course(dest, initial, "Local")
    _learn(dest, "Local", "student")
    with closing(db.connect(dest)) as conn, conn:
        conn.execute("UPDATE concepts SET locked=1,title='My title' WHERE id=2")
    history = _history(dest, "Local")
    with closing(db.connect(author)) as conn, conn:
        conn.execute("UPDATE concepts SET title='New title'")
        conn.execute("UPDATE questions SET analysis='Updated analysis' WHERE id=1")
        conn.execute(
            """INSERT INTO questions(course,page_id,concept_id,stem,answer)
               VALUES('Math',2,2,'24 + 8 = ?','32')"""
        )
    changed = package.export_course(
        author, "Math", include_private=True, version_notes="Errata 2"
    )
    for _ in range(2):
        update = package.import_course(dest, changed, "Local", include_private=True)
        assert update["private_ignored"] and not update["created"]
        assert update["revision"] != first["revision"]
        assert update["version_notes"] == "Errata 2"
        assert _history(dest, "Local") == history
    with closing(db.connect(dest)) as conn:
        assert [
            r[0] for r in conn.execute("SELECT title FROM concepts ORDER BY id")
        ] == ["New title", "My title"]
        assert conn.execute("SELECT count(*) FROM questions").fetchone()[0] == 3
        assert (
            conn.execute("SELECT analysis FROM questions WHERE id=1").fetchone()[0]
            == "Updated analysis"
        )


def test_first_import_into_unbound_library_preserves_existing_data(author, tmp_path):
    dest = tmp_path / "receiver"
    service.handle(
        dest, "ingest", "Math", path=tmp_path / "materials", index_mode="directory"
    )
    _learn(dest, "Math", "student")
    before = _history(dest, "Math")
    migrated = package.import_course(
        dest,
        package.export_course(author, "Math", include_private=True),
        "Math",
        include_private=True,
    )
    assert migrated["private_ignored"] and not migrated["created"]
    assert _history(dest, "Math") == before
    with closing(db.connect(dest)) as conn:
        assert conn.execute("SELECT count(*) FROM source_roots").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM files").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM pages").fetchone()[0] == 2
        assert conn.execute("SELECT count(*) FROM questions").fetchone()[0] == 2


def test_snapshot_remaps_package_links_and_rename_undo_keep_identity(author, tmp_path):
    dest = tmp_path / "receiver"
    package.import_course(dest, package.export_course(author, "Math"), "Study")
    transfer = snapshots.backup(dest, "Study")
    final = tmp_path / "final"
    service.handle(final, "demo", "Atlas")
    assert snapshots.restore(final, transfer, "Study")["remapped"]
    service.handle(final, "course_rename", "Study", new_name="New")
    deleted = service.handle(final, "course_delete", "New", confirm="New")
    service.handle(final, "course_undo", "New", undo_id=deleted["undo_id"])
    package.import_course(final, package.export_course(author, "Math"), "New")
    with closing(db.connect(final)) as conn:
        assert (
            conn.execute(
                "SELECT count(*) FROM questions WHERE course='New'"
            ).fetchone()[0]
            == 2
        )
        assert not conn.execute(
            """SELECT 1 FROM package_links b JOIN concepts c ON b.concept_id=c.id
               WHERE b.course!=c.course"""
        ).fetchone()


def test_corrupt_archive_and_invalid_graph_rejected_before_creating_library(
    author, tmp_path
):
    dest = tmp_path / "receiver"
    raw = package.export_course(author, "Math")
    malicious = BytesIO(raw)
    with ZipFile(malicious, "a") as z:
        z.writestr("../unexpected", b"data")

    def cycle(layers):
        nodes = layers["structure.json"]["concepts"]
        nodes[0]["prereqs"] = [nodes[1]["key"]]

    def invalid_path(layers):
        layers["verification.json"]["sources"][0]["filename"] = "../outside.md"

    for payload in (
        malicious.getvalue(),
        raw[:64],
        _rewrite(raw, cycle),
        _rewrite(raw, invalid_path),
    ):
        with pytest.raises(ValueError):
            package.import_course(dest, payload, "New")
        assert not dest.exists()


def test_rollback_on_late_failure_and_different_identity(author, tmp_path):
    dest = tmp_path / "library"
    raw = package.export_course(author, "Math")
    package.import_course(dest, raw, "Math")
    _learn(dest, "Math", "student")
    history = _history(dest, "Math")

    def incompatible(layers):
        layers["structure.json"]["concepts"][0]["title"] = "Rollback required"
        layers["structure.json"]["questions"][1]["stem"] = "Not the same exercise"

    with pytest.raises(ValueError, match="identity"):
        package.import_course(dest, _rewrite(raw, incompatible), "Math")
    service.handle(author, "setup", "Different")
    with pytest.raises(ValueError, match="identity"):
        package.import_course(dest, package.export_course(author, "Different"), "Math")
    assert _history(dest, "Math") == history
    assert service.handle(dest, "outline", "Math")["concepts"][0]["title"] == "Rules"
    service.handle(dest, "mock_create", "Math", count=1, mode="closed")
    with pytest.raises(sprint.ExamLocked):
        package.import_course(dest, raw, "Math")
    with pytest.raises(sprint.ExamLocked):
        package.export_course(dest, "Math")


def test_naiwa_loopback_http(author):
    with web.server(author, 0) as srv:
        thread = Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"
        try:
            with urlopen(
                base + "/export/naiwa/Math?version_notes=edition%202", timeout=10
            ) as r:
                assert r.headers["Content-Type"] == "application/vnd.naiwa.course+zip"
                assert "course.naiwa" in r.headers["Content-Disposition"]
                raw = r.read()
            assert "private.json" not in _read(raw)
            edit = dict(
                course="Math",
                page_id=1,
                question_id=1,
                answer="12",
                analysis="4 plus 8 is 12",
                version_notes="Checked page 2",
            )
            with urlopen(
                Request(
                    base + "/api/course/erratum",
                    json.dumps(edit).encode(),
                    {"Content-Type": "application/json"},
                ),
                timeout=10,
            ) as r:
                result = json.load(r)
                assert result["ok"] and "answer" not in result
            url = base + "/restore/naiwa/Study"
            headers = {"Content-Type": "application/vnd.naiwa.course+zip"}
            with urlopen(Request(url, raw, headers), timeout=10) as r:
                result = json.load(r)
                assert result["created"] and result["version_notes"] == "edition 2"
            with pytest.raises(HTTPError) as error:
                urlopen(Request(url + "?replace=1", raw, headers), timeout=10)
            assert error.value.code in (400, 403)
        finally:
            srv.shutdown()
            thread.join()


def test_errata_require_exposure_scope_and_survive_reimports(author, tmp_path):
    dest = tmp_path / "student"
    original = package.export_course(author, "Math")
    package.import_course(dest, original, "Math")
    edit = dict(
        question_id=2,
        page_id=2,
        answer="B",
        analysis="4 pairs",
        version_notes="Checked",
    )
    with pytest.raises(LookupError):
        service.handle(author, "course_erratum", "Math", **edit)
    service.handle(author, "page", "Math", id=2)
    with pytest.raises(LookupError):
        service.handle(author, "course_erratum", "Math", **(edit | {"page_id": 1}))
    with pytest.raises(ValueError):
        service.handle(
            author,
            "course_erratum",
            "Math",
            **(edit | {"page_id": 1, "question_id": 1, "answer": "5"}),
        )
    assert service.handle(author, "course_erratum", "Math", **edit)["ok"]
    updated = package.export_course(author, "Math")
    corrected = _read(updated)["verification.json"]["corrections"][1]
    assert (
        corrected["version_notes"] == "Checked" and corrected["status"] == "corrected"
    )
    package.import_course(dest, updated, "Math")
    package.import_course(dest, original, "Math")
    with closing(db.connect(dest)) as conn:
        assert (
            conn.execute("SELECT analysis FROM questions WHERE id=2").fetchone()[0]
            == "4 pairs"
        )
    service.handle(dest, "page", "Math", id=2)
    _learn(dest, "Math", "student")
    before = _history(dest, "Math")
    service.handle(
        dest, "course_erratum", "Math", **(edit | {"analysis": "local correction"})
    )
    for payload in (original, updated):
        package.import_course(dest, payload, "Math")
        assert _history(dest, "Math") == before
        with closing(db.connect(dest)) as conn:
            assert (
                conn.execute("SELECT analysis FROM questions WHERE id=2").fetchone()[0]
                == "local correction"
            )


def test_sealed_sources_are_never_revealed_by_import(author, tmp_path):
    with closing(db.connect(author)) as conn, conn:
        conn.execute("INSERT INTO paper_sealed VALUES(2,0)")
        conn.execute("INSERT INTO paper_reveals VALUES(2)")
        conn.execute("INSERT INTO paper_sealed VALUES(1,1)")
    raw = package.export_course(author, "Math")
    assert "4 + 8" not in json.dumps(_read(raw))
    dest = tmp_path / "clean"
    package.import_course(dest, raw, "Math")
    service.handle(dest, "page", "Math", id=1)
    with pytest.raises(LookupError):
        service.handle(
            dest,
            "course_erratum",
            "Math",
            question_id=1,
            page_id=1,
            answer="B",
            analysis="4 pairs",
            version_notes="Checked",
        )
    with closing(db.connect(dest)) as conn:
        assert conn.execute("SELECT count(*) FROM paper_sealed").fetchone()[0] == 1
        assert not conn.execute("SELECT 1 FROM paper_reveals").fetchone()


def test_corrupt_private_review_rolls_back_new_course(author, tmp_path):
    raw = package.export_course(author, "Math", include_private=True)

    def break_reference(layers):
        layers["private.json"]["reviews"][0]["card_id"] = 999

    dest = tmp_path / "receiver"
    with pytest.raises(ValueError):
        package.import_course(
            dest, _rewrite(raw, break_reference), "Math", include_private=True
        )
    with closing(db.connect(dest)) as conn:
        for table in (
            "courses",
            "concepts",
            "questions",
            "pages",
            "srs_cards",
            "package_links",
        ):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone()
