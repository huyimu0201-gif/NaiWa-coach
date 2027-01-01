"""Exercise image selections using only in-memory test artwork and temporary libraries."""

from base64 import b64decode, b64encode
from contextlib import closing
from io import BytesIO
import json
from zipfile import ZipFile

import pytest
from PIL import Image, ImageDraw

from cram_coach import db, media, mobile, service, snapshots, sprint, study_cards

MASKS = [
    {"x": 0.10, "y": 0.10, "w": 0.25, "h": 0.4, "label": "U=IR"},
    {"x": 0.60, "y": 0.10, "w": 0.25, "h": 0.4, "label": "R1+R2"},
]


def diagram():
    im = Image.new("RGB", (420, 180), "#ffffff")
    pen = ImageDraw.Draw(im)
    pen.text((65, 36), "U=IR", fill="black")
    pen.text((265, 36), "R1+R2", fill="black")
    stream = BytesIO()
    im.save(stream, format="PNG")
    return b64encode(stream.getvalue()).decode("ascii")


def course(data, name="Circuits"):
    service.handle(data, "setup", name, mode="closed")
    return service.handle(data, "exam_lock", name)["scope_id"]


def cards(data, name="Circuits", **overrides):
    args = dict(
        scope_id=service.handle(data, "exam_lock", name)["scope_id"],
        mime="image/png",
        image=diagram(),
        mode="all",
        masks=MASKS,
        front="Which expression?",
    )
    return service.handle(data, "study_cards", name, **(args | overrides))["card_ids"]


def focused(data, cid, name="Circuits"):
    return service.handle(data, "review_queue", name, focus_card_id=cid)["cards"][0]


def test_media_change_refreshes_cached_due_counts(tmp_path):
    course(tmp_path)
    ids = cards(tmp_path)

    def counts():
        return (service.handle(tmp_path, "dashboard", "Circuits")["due_count"],
                service.handle(tmp_path, "overview")["courses"][0]["due_count"])

    assert counts() == (len(ids), len(ids))
    with closing(db.connect(tmp_path)) as conn, conn:
        digest = conn.execute("SELECT digest FROM media").fetchone()[0]
        conn.execute("UPDATE media SET digest='different' WHERE course='Circuits'")
    assert counts() == (0, 0)
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("UPDATE media SET digest=? WHERE course='Circuits'", (digest,))
    assert counts() == (len(ids), len(ids))


def event(card, **extra):
    return (
        dict(
            course=card["course"],
            card_id=card["id"],
            scope_id=card["scope_id"],
            card_version=card["anchor"]["version"],
            closed_book=True,
            mastery_level=4,
            recall_score=1,
        )
        | extra
    )


@pytest.mark.parametrize("mode", ["one", "all"])
def test_siblings_are_scheduled_independently_and_redacted(tmp_path, mode):
    scope = course(tmp_path)
    ids = cards(tmp_path, mode=mode)
    assert len(set(ids)) == 2 and cards(tmp_path, mode=mode) == ids
    assert {
        c["id"] for c in service.handle(tmp_path, "review_queue", "Circuits")["cards"]
    } == set(ids)
    first = focused(tmp_path, ids[0])
    assert first["scope_id"] == scope and first["media"] == []
    assert first["recall_target"] == "U=IR" and "R1+R2" not in json.dumps(first)
    assert first["anchor"]["mode"] == mode and first["anchor"]["target"] == 0
    assert "masks" not in json.dumps(service.handle(tmp_path, "dashboard", "Circuits"))
    with closing(db.connect(tmp_path)) as conn:
        assert conn.execute("SELECT count(*) FROM media").fetchone()[0] == 1
        assert not media.is_upload(conn, "Circuits", first["anchor"]["media_id"])
        assert not conn.execute("SELECT 1 FROM review_logs").fetchone()
        a, b = study_cards.rendered_pair(conn, "Circuits", ids[0])
        front, back = (Image.open(BytesIO(raw)) for raw in (a, b))
        white = (255, 255, 255)
        assert front.getpixel((50, 25)) != white and back.getpixel((50, 25)) == white
        for face in (front, back):
            assert (face.getpixel((270, 25)) == white) == (mode == "one")
    result = service.handle(tmp_path, "review", **event(first))
    assert result["independent"] and result["card"]["reps"] == 1
    other = focused(tmp_path, ids[1])
    assert other["reps"] == 0 and other["recall_target"] == "R1+R2"
    assert (
        service.handle(tmp_path, "review_queue", "Circuits")["cards"][0]["id"] == ids[1]
    )
    assert cards(tmp_path, mode=mode) == ids
    assert focused(tmp_path, ids[0])["reps"] == 1


def test_independent_requires_a_closed_unassisted_checked_attempt(tmp_path):
    course(tmp_path)
    first = focused(tmp_path, cards(tmp_path)[0])
    for args in [
        dict(scope_id=None),
        dict(card_version="changed"),
        dict(recall_score=None),
        dict(recall_score=0),
        dict(recall_score=0.5),
    ]:
        with pytest.raises((ValueError, LookupError)):
            service.handle(tmp_path, "review", **event(first, **args))
    for args in [
        dict(peeked_answer=True),
        dict(used_hint=True),
        dict(uncertain=True),
        dict(mistake_tag="guessed"),
        dict(closed_book=False),
        dict(mastery_level=2),
    ]:
        assert not service.handle(tmp_path, "review", **event(first, **args))[
            "independent"
        ]
    service.handle(tmp_path, "setup", "Circuits", mode="open")
    assert not service.handle(tmp_path, "review", **event(first))["independent"]
    with closing(db.connect(tmp_path)) as conn:
        assert (
            conn.execute("SELECT max(mastery_level) FROM review_logs").fetchone()[0] < 4
        )
        assert not conn.execute("SELECT 1 FROM t0_events").fetchone()


@pytest.mark.parametrize(
    "args",
    [
        dict(masks=[]),
        dict(masks=MASKS * 13),
        dict(masks=[MASKS[0], MASKS[0]]),
        dict(masks=[dict(MASKS[0], x=True)]),
        dict(masks=[dict(MASKS[0], x=float("nan"))]),
        dict(masks=[dict(MASKS[0], w=0)]),
        dict(masks=[dict(MASKS[0], w=1)]),
        dict(masks=[dict(MASKS[0], w=0.0002)]),
        dict(masks=[dict(MASKS[0], label="X" * 301)]),
        dict(mode="bad"),
        dict(mode="excerpt"),
        dict(scope_id="other"),
        dict(image="not-an-image"),
        dict(mime="image/svg+xml"),
        dict(page_id=999, page_version="does not exist"),
    ],
)
def test_invalid_input_rolls_back_image_and_cards(tmp_path, args):
    course(tmp_path)
    with pytest.raises((ValueError, LookupError)):
        cards(tmp_path, **args)
    with closing(db.connect(tmp_path)) as conn:
        for table in ("media", "card_anchors", "card_media", "srs_cards"):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone(), table


def test_shared_image_decode_is_limited_to_each_export(tmp_path, monkeypatch):
    course(tmp_path)
    cards(tmp_path)
    calls = []
    read = media.read

    def counted(*args):
        calls.append(args[-1])
        return read(*args)

    monkeypatch.setattr(media, "read", counted)
    with closing(db.connect(tmp_path)) as conn:
        assert len(mobile.snapshot(conn, "Circuits", scoped=True)["study_cards"]) == 2
    assert len(calls) == 1
    assert service.anki_package(tmp_path, "Circuits")
    assert calls == [calls[0]] * 2
    with closing(db.connect(tmp_path)) as conn:
        assert len(mobile.snapshot(conn, "Circuits", scoped=True)["study_cards"]) == 2
    assert calls == [calls[0]] * 3


def test_mobile_replay_and_rename_restore_boundaries(tmp_path):
    scope = course(tmp_path)
    first = focused(tmp_path, cards(tmp_path)[0])
    with closing(db.connect(tmp_path)) as conn:
        pack = mobile.snapshot(conn, "Circuits", scoped=True)
        assert pack["scope_id"] == scope
        assert "masks" not in json.dumps(pack)
        assert not pack["clozes"] and len(pack["study_cards"]) == 2
        front, back = pack["study_cards"][0]["faces"]
        assert front != back and Image.open(BytesIO(b64decode(front))).format == "JPEG"
        assert pack["study_cards"][0]["card_version"] == first["anchor"]["version"]
    service.handle(tmp_path, "course_rename", "Circuits", new_name="Wires")
    assert focused(tmp_path, first["id"], "Wires")["scope_id"] == scope
    post = event(first, kind="review", event_id="rated-before-rename")
    with closing(db.connect(tmp_path)) as conn:
        assert mobile.sync_events(conn, [post])["accepted"] == [post["event_id"]]
        assert mobile.sync_events(conn, [post])["duplicates"] == [post["event_id"]]
        with pytest.raises(LookupError):
            mobile.sync_events(
                conn, [dict(post, event_id="old-media", card_version="other")]
            )
    snap = service.handle(tmp_path, "snapshot_create")["snapshot"]
    service.handle(
        tmp_path, "snapshot_restore", snapshot_id=snap["snapshot_id"], confirm=True
    )
    fresh = focused(tmp_path, first["id"], "Wires")
    assert fresh["reps"] == 1 and fresh["scope_id"] != scope
    with pytest.raises(LookupError):
        service.handle(tmp_path, "review", **event(first, course="Wires"))
    with closing(db.connect(tmp_path)) as conn:
        with pytest.raises(LookupError):
            mobile.sync_events(conn, [dict(post, event_id="old-pack", course="Wires")])
        assert mobile.sync_events(conn, [post])["duplicates"] == [post["event_id"]]
        assert conn.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 1
    service.handle(tmp_path, "course_delete", "Wires", confirm="Wires")
    assert course(tmp_path, "Wires") != fresh["scope_id"]
    with pytest.raises(LookupError):
        cards(tmp_path, "Wires", scope_id=fresh["scope_id"])


def test_closed_exam_and_archive_freeze_selections(tmp_path):
    service.handle(tmp_path, "demo")
    chosen = focused(tmp_path, cards(tmp_path, "Orbit")[0], "Orbit")
    service.handle(tmp_path, "course_status", "Orbit", status="archived")
    with pytest.raises(ValueError, match="Archived"):
        cards(tmp_path, "Orbit")
    service.handle(tmp_path, "course_status", "Orbit", status="active")
    service.handle(
        tmp_path, "mock_create", "Orbit", count=1, mode="closed", duration_min=60
    )
    with pytest.raises(sprint.ExamLocked):
        cards(tmp_path, "Orbit")
    with pytest.raises(sprint.ExamLocked):
        service.handle(tmp_path, "review", **event(chosen))
    with closing(db.connect(tmp_path)) as conn, pytest.raises(sprint.ExamLocked):
        mobile.sync_events(conn, [event(chosen, event_id="during-exam", kind="review")])


def test_import_remaps_material_and_rejects_modified_masks(tmp_path):
    src, dest = tmp_path / "src", tmp_path / "dest"
    service.handle(src, "demo")
    page = service.handle(src, "page", "Orbit", id=1)
    kwargs = dict(page_id=1, page_version=page["page_version"], region=MASKS[0])
    ids = cards(src, "Orbit", **kwargs)
    assert len(service.handle(src, "page", "Orbit", id=1)["linked_cards"]) == 2
    backup = snapshots.export_course(src, "Orbit")
    service.handle(dest, "demo")
    service.handle(dest, "course_rename", "Orbit", new_name="Existing")
    cards(dest, "Existing")
    assert snapshots.import_course(dest, backup, "Orbit")["remapped"]
    with closing(db.connect(dest)) as conn:
        old = study_cards.get_anchor(conn, "Existing", ids[0])
        new_id = conn.execute(
            "SELECT id FROM srs_cards WHERE course='Orbit' ORDER BY id"
        ).fetchone()[0]
        new = study_cards.get_anchor(conn, "Orbit", new_id)
        assert (
            old and new and new["media_id"] != old["media_id"] and new["page_id"] != 1
        )
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert (
            len(study_cards.page_context(conn, "Orbit", new["page_id"])["linked_cards"])
            == 2
        )
    scope = focused(dest, new_id, "Orbit")["scope_id"]
    payload = BytesIO()
    with ZipFile(BytesIO(backup)) as source, ZipFile(payload, "w") as out:
        for path in source.namelist():
            raw = source.read(path)
            if path == "study.sqlite":
                assert b"U=IR" in raw
                raw = raw.replace(b"U=IR", b"XXXX")
            out.writestr(path, raw)
    with pytest.raises(ValueError):
        snapshots.import_course(dest, payload.getvalue(), "Orbit", replace=True)
    assert focused(dest, new_id, "Orbit")["scope_id"] == scope


@pytest.mark.parametrize(
    "change", ["sealed", "retired", "replaced", "corrected", "media"]
)
def test_unavailable_sources_never_escape_the_original_context(tmp_path, change):
    from cram_coach import papers

    service.handle(tmp_path, "demo")
    page = service.handle(tmp_path, "page", "Orbit", id=1)
    refs = dict(page_id=1, page_version=page["page_version"])
    ids = cards(tmp_path, "Orbit", **refs)
    old = focused(tmp_path, ids[0], "Orbit")
    media_id = old["anchor"]["media_id"]
    text_id = cards(tmp_path, "Orbit", **refs, mode="excerpt", back="excerpt")[0]
    service.handle(tmp_path, "review", **event(old))
    with closing(db.connect(tmp_path)) as conn, conn:
        if change == "sealed":
            papers.seal_source(conn, 1, "paper")
        elif change == "retired":
            conn.execute("INSERT INTO retired_files VALUES(1)")
        elif change == "replaced":
            conn.execute("UPDATE files SET hash='other' WHERE id=1")
        elif change == "corrected":
            conn.execute("UPDATE pages SET body='other' WHERE id=1")
        else:
            conn.execute("UPDATE media SET digest='other' WHERE id=?", (media_id,))
        assert not study_cards.get_anchor(conn, "Orbit", ids[0])
        assert not media.for_card(conn, "Orbit", ids[0])
        with pytest.raises(LookupError):
            media.read(conn, "Orbit", media_id)
        assert bool(study_cards.get_anchor(conn, "Orbit", text_id)) == (
            change == "media"
        )
        assert (
            conn.execute("SELECT reps FROM srs_cards WHERE id=?", (ids[0],)).fetchone()[
                0
            ]
            == 1
        )
        assert (
            conn.execute(
                "SELECT count(*) FROM review_logs WHERE card_id=?", (ids[0],)
            ).fetchone()[0]
            == 1
        )
        conn.commit()
        assert not any(
            c["card_id"] in ids
            for c in mobile.snapshot(conn, "Orbit", scoped=True).get("study_cards", [])
        )
    with pytest.raises(LookupError):
        focused(tmp_path, ids[0], "Orbit")
    with pytest.raises(LookupError):
        service.handle(tmp_path, "review", **event(old))
    queue = service.handle(tmp_path, "review_queue", "Orbit")["cards"]
    assert not set(ids) & {row["id"] for row in queue}


def test_legacy_review_command_accepts_an_explicit_study_card_identity(
    tmp_path, monkeypatch, capsys
):
    import sys
    from cram_coach import cli

    course(tmp_path)
    chosen = focused(tmp_path, cards(tmp_path)[0])
    args = [
        "cram-coach",
        "review",
        str(chosen["id"]),
        "-c",
        "Circuits",
        "--data-dir",
        str(tmp_path),
        "--json",
        "--mastery-level",
        "4",
        "--closed-book",
        "--recall-score",
        "1",
    ]
    monkeypatch.setattr(sys, "argv", args)
    assert cli.main() == 4
    capsys.readouterr()
    monkeypatch.setattr(
        sys,
        "argv",
        args
        + [
            "--scope-id",
            chosen["scope_id"],
            "--card-version",
            chosen["anchor"]["version"],
        ],
    )
    assert cli.main() == 0
    assert json.loads(capsys.readouterr().out)["independent"]
