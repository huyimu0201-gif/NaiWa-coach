"""Local, immutable source anchors. Drawing drafts never enter the study database."""

from base64 import b64decode, b64encode
from hashlib import sha256
from io import BytesIO
import json
from math import ceil, floor, isfinite

from . import content_hygiene, engine, media, papers

KINDS = ("excerpt", "occlusion")
MAX_MASKS = 24
# A pocket pack contains small, already composited review faces, never the editor
# layers or the original media. The cap is on *encoded* bytes across the pack.
POCKET_LIMIT = 8 * 1024**2


def _migrate_table(db):
    if db.execute(
        "SELECT 1 FROM sqlite_master WHERE name='card_anchors' AND type='table'"
    ).fetchone():
        return
    db.execute("""CREATE TABLE card_anchors(
        card_id INTEGER PRIMARY KEY REFERENCES srs_cards(id) ON DELETE CASCADE,
        page_id INTEGER REFERENCES pages(id), page_version TEXT NOT NULL,
        region TEXT NOT NULL, media_id INTEGER REFERENCES media(id),
        digest TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('excerpt','all','one')),
        masks TEXT NOT NULL, target INTEGER NOT NULL, version TEXT NOT NULL)""")
    db.execute("CREATE INDEX anchor_page ON card_anchors(page_id,card_id)")
    db.execute("CREATE INDEX anchor_version ON card_anchors(version)")
    db.execute("CREATE INDEX anchor_image ON card_anchors(media_id)")
    # Preserve the old uniqueness rule for generated cards. User selections on
    # the same page can have identical prompts and completely different answers.
    db.execute("DROP INDEX srs_key")
    db.execute("""CREATE UNIQUE INDEX srs_key ON srs_cards(
        course,ifnull(concept_id,0),ifnull(question_id,0),card_type,
        CASE WHEN card_type='check' THEN front ELSE '' END)
        WHERE card_type NOT IN ('vision','excerpt','occlusion')""")


def migrate(db):
    _migrate_table(db)
    if db.execute(
        "SELECT 1 FROM sqlite_master WHERE name='visible_card_anchors' AND type='view'"
    ).fetchone():
        return
    # Keep snapshots and their review logs for recovery, but never overlay an
    # old answer on a replacement page, or reveal a reclassified PDF.
    db.execute("ALTER TABLE card_anchors ADD COLUMN stale INTEGER NOT NULL DEFAULT 0")
    db.execute("""CREATE TRIGGER stale_page_cards AFTER UPDATE OF filename,num,body,file_id ON pages
        WHEN new.filename IS NOT old.filename OR new.num IS NOT old.num
          OR new.body IS NOT old.body OR new.file_id IS NOT old.file_id
        BEGIN UPDATE card_anchors SET stale=1 WHERE page_id=old.id; END""")
    db.execute("""CREATE TRIGGER stale_file_cards AFTER UPDATE OF hash ON files
        WHEN new.hash IS NOT old.hash
        BEGIN UPDATE card_anchors SET stale=1 WHERE page_id IN
          (SELECT id FROM pages WHERE file_id=old.id); END""")
    db.execute(f"""CREATE VIEW visible_card_anchors AS
        SELECT a.* FROM card_anchors a JOIN srs_cards c ON c.id=a.card_id
        WHERE a.stale=0 AND (a.page_id IS NULL OR EXISTS(
          SELECT 1 FROM active_pages p WHERE p.id=a.page_id AND p.course=c.course
          AND NOT EXISTS(SELECT 1 FROM paper_sealed x WHERE x.page_id=p.id)))
        AND (a.media_id IS NULL OR EXISTS(
          SELECT 1 FROM media m WHERE m.id=a.media_id AND m.course=c.course AND m.digest=a.digest
          AND {papers.READABLE_MEDIA}))""")
    db.execute("DROP VIEW available_cards")
    db.execute("""CREATE VIEW available_cards AS SELECT s.* FROM srs_cards s
        WHERE (s.session_id IS NULL OR EXISTS(SELECT 1 FROM tutor_sessions t
          WHERE t.id=s.session_id AND t.current_step>=3))
        AND (s.card_type NOT IN ('excerpt','occlusion') OR EXISTS(
          SELECT 1 FROM visible_card_anchors a WHERE a.card_id=s.id))""")


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _version(*parts):
    return sha256(_json(parts).encode()).hexdigest()


def scope(db, course):
    record = db.execute(
        "SELECT scope_id FROM mobile_scopes WHERE name=?", (course,)
    ).fetchone()
    if not record:
        raise LookupError("Unknown study scope")
    return record[0]


def check_scope(db, course, args):
    if args.get("scope_id") != scope(db, course):
        raise LookupError("Course replaced")


def _source_row(db, course, pid):
    if type(pid) is not int or not 0 < pid < 2**63:
        raise ValueError("Invalid source page")
    row = db.execute(
        """SELECT p.filename,p.num,p.body,f.hash,p.ocr FROM active_pages p
           LEFT JOIN files f ON f.id=p.file_id AND f.course=p.course
           WHERE p.course=? AND p.id=?""",
        (course, pid),
    ).fetchone()
    if row and not papers.sealed(db, pid):
        return row


def _identity(row):
    if not row:
        return "", ""
    version = _version(row["filename"], row["num"], row["body"], row["hash"])
    return version, engine.citation(row)


def _source(db, course, pid):
    return _identity(_source_row(db, course, pid))


def page_context(db, course, page_id, *, active_page=None):
    if active_page is None:
        version, _ = _source(db, course, page_id)
    elif papers.sealed(db, page_id):
        version = ""
    else:
        # Use the unredacted, active page from this read snapshot. A display
        # filename or public excerpt would give a different card version.
        file = db.execute(
            "SELECT hash FROM files WHERE id=? AND course=?", (active_page["file_id"], course)
        ).fetchone()
        version, _ = _identity(dict(active_page, hash=file[0] if file else None))
    return dict(scope_id=scope(db, course), page_version=version,
                linked_cards=_links(db, course, page_id, version))


def _links(db, course, page_id, version):
    links = []
    if version:
        for row in db.execute(
            """SELECT a.card_id,c.front,a.region,a.mode FROM card_anchors a
               JOIN available_cards c ON c.id=a.card_id
               WHERE c.course=? AND a.page_id=? AND a.page_version=?
               ORDER BY a.card_id DESC""",
            (course, page_id, version),
        ):
            links.append(dict(row, region=json.loads(row["region"])))
    return links


def _text(value, limit, *, optional=False):
    if (
        not isinstance(value, str)
        or len(value) > limit
        or "\0" in value
        or (not optional and not value.strip())
    ):
        raise ValueError("Invalid card text")
    return value.strip()


def _box(raw):
    if not isinstance(raw, dict):
        raise ValueError("Invalid selection")
    box = {}
    for key in ("x", "y", "w", "h"):
        n = raw.get(key)
        if type(n) not in (float, int) or not isfinite(n) or not 0 <= n <= 1:
            raise ValueError("Invalid coordinate")
        box[key] = round(float(n), 7)
    for start, size in (("x", "w"), ("y", "h")):
        if box[size] < 0.0001 or box[start] + box[size] > 1.0000001:
            raise ValueError("Empty or out-of-bounds selection")
    return box


def _masks(items):
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_MASKS:
        raise ValueError("Expected 1 to 24 masks")
    masks = []
    for item in items:
        box = _box(item)
        if any(
            all(
                box[axis] < earlier[axis] + earlier[size] - 1e-7
                and earlier[axis] < box[axis] + box[size] - 1e-7
                for axis, size in (("x", "w"), ("y", "h"))
            )
            for earlier in masks
        ):
            raise ValueError("Overlapping masks")
        masks.append(dict(box, label=_text(item.get("label", ""), 300, optional=True)))
    return masks


def _stamp(page_version, region, digest, mode, masks, target, front, back):
    # Database ids and course names are deliberately excluded. They are remapped
    # on import or rename. Review writes verify card id and live scope separately.
    return _version(page_version, region, digest, mode, masks, target, front, back)


def create(db, course, args):
    """Validate in the service read snapshot and commit all siblings atomically."""
    from . import sprint, srs

    snapshot = db.execute("PRAGMA data_version").fetchone()[0]
    check_scope(db, course, args)
    mode = args.get("mode")
    if mode not in ("all", "one", "excerpt"):
        raise ValueError("Invalid card mode")
    front = _text(args.get("front"), 1000)
    pid = args.get("page_id")
    page_version, source = "", ""
    region = None
    if pid is not None:
        row = _source_row(db, course, pid)
        page_version, source = _identity(row)
        if not page_version or args.get("page_version") != page_version:
            raise LookupError("Source changed")
        if args.get("region") is not None:
            region = _box(args["region"])
    elif args.get("region") is not None or mode == "excerpt":
        raise ValueError("Missing source page")

    mid, digest, masks = None, "", []
    if mode == "excerpt":
        answer = _text(args.get("back"), 12000)
        if (
            content_hygiene.empty_page(content_hygiene.clean(answer))
            or content_hygiene.page_state(row["body"], ocr=row["ocr"]) not in ("text", "low_density")
        ):
            raise ValueError("请先核对原页文字，再保存摘录。")
    else:
        masks = _masks(args.get("masks"))
        mime, encoded = args.get("mime"), args.get("image")
        if (
            mime not in media.MIMES.values()
            or not isinstance(encoded, str)
            or len(encoded) > media.MAX_BYTES * 4 // 3
        ):
            raise ValueError("Invalid card image")

    # Pillow may decode and re-encode several MiB. Keep both database readers
    # and writers free until the input is ready to store.
    db.commit()
    if masks:
        normalized = media._normalize(b64decode(encoded, validate=True), mime)
    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "study_cards", args)
    check_scope(db, course, args)
    if pid is not None and db.execute("PRAGMA data_version").fetchone()[0] != snapshot:
        if _source_row(db, course, pid) != row:
            raise LookupError("Source changed")
    if masks:
        # Unlike an explicit handwriting upload, this image must not gain an
        # upload capability usable by handwriting, OCR or closed exams.
        image = media.store_normalized(db, course, normalized)
        mid = image["id"]
        if not papers.can_read(db, course, mid):
            raise LookupError("Hidden image")
        digest = image["digest"]
        if any(
            m["w"] * image["width"] < 1 or m["h"] * image["height"] < 1 for m in masks
        ):
            raise ValueError("Selection smaller than one pixel")

    ids = []
    for index in range(len(masks) or 1):
        prompt = front
        if masks:
            prompt = f"{front} · {index + 1}/{len(masks)}"
            answer = masks[index]["label"] or (
                "Check the marked area."
                if args.get("lang") == "en"
                else "对照高亮区域自评。"
            )
        version = _stamp(
            page_version, region, digest, mode, masks, index, prompt, answer
        )
        prior = db.execute(
            """SELECT a.card_id FROM card_anchors a JOIN srs_cards c ON c.id=a.card_id
               WHERE c.course=? AND a.stale=0 AND a.version=? AND a.page_id IS ?""",
            (course, version, pid),
        ).fetchone()
        if prior:
            ids.append(prior[0])
            continue
        card = srs._ensure(
            db,
            course,
            None,
            None,
            "occlusion" if masks else "excerpt",
            prompt,
            answer,
            source,
        )
        cid = card["id"]
        if mid:
            db.execute("INSERT INTO card_media VALUES(?,?)", (cid, mid))
        db.execute(
            """INSERT INTO card_anchors(card_id,page_id,page_version,region,media_id,
               digest,mode,masks,target,version) VALUES(?,?,?,?,?,?,?,?,?,?)""",
            (
                cid,
                pid,
                page_version,
                _json(region),
                mid,
                digest,
                mode,
                _json(masks),
                index,
                version,
            ),
        )
        ids.append(cid)
    result = dict(card_ids=ids)
    if pid is not None and args.get("include_links") is True:
        result.update(scope_id=args["scope_id"], page_version=page_version,
                      linked_cards=_links(db, course, pid, page_version))
    return result


def _read_anchor(db, course, card_id, *, visible):
    table = "visible_card_anchors" if visible else "card_anchors"
    row = db.execute(
        f"""SELECT a.* FROM {table} a JOIN srs_cards c ON a.card_id=c.id
           LEFT JOIN media m ON m.id=a.media_id AND m.course=c.course
           WHERE c.course=? AND c.id=? AND (a.media_id IS NULL OR m.digest=a.digest)""",
        (course, card_id),
    ).fetchone()
    if row is None:
        return None
    return dict(row, region=json.loads(row["region"]), masks=json.loads(row["masks"]))


def get_anchor(db, course, card_id):
    return _read_anchor(db, course, card_id, visible=True)


def attach(db, course, card):
    anchor = get_anchor(db, course, card["id"])
    if anchor is None:  # New, not yet linked inside create().
        return
    card["scope_id"] = scope(db, course)
    if anchor["masks"]:
        card["recall_target"] = anchor["masks"][anchor["target"]]["label"] or None
        # Do not project sibling answers or pass artwork to generic galleries.
        anchor["masks"] = [_box(mask) for mask in anchor["masks"]]
        card["media"] = []
    card["anchor"] = anchor


def validate_import(db, course):
    """Do not accept a dangling, cross-course or mismatched anchor from a ZIP."""
    where = "" if course is None else " AND c.course=?"
    for row in db.execute(
        """SELECT c.id,c.course,c.front,c.back,c.card_type,a.card_id,p.course AS owner,
                  m.digest AS actual FROM srs_cards c
           LEFT JOIN card_anchors a ON a.card_id=c.id
           LEFT JOIN pages p ON p.id=a.page_id LEFT JOIN media m ON m.id=a.media_id
           WHERE (c.card_type IN ('excerpt','occlusion') OR a.card_id IS NOT NULL)"""
        + where,
        () if course is None else (course,),
    ):
        card = _read_anchor(db, row["course"], row["id"], visible=False)
        if not card or row["card_type"] not in KINDS:
            raise ValueError("Missing or unexpected study anchor")
        image = row["card_type"] == "occlusion"
        target = card["target"]
        masks = _masks(card["masks"]) if image else []
        region = _box(card["region"]) if card["region"] is not None else None
        if (
            card["stale"] not in (0, 1)
            or (card["page_id"] is not None and row["owner"] != row["course"])
            or (card["page_id"] is None and (region is not None or not image))
            or image != (card["mode"] in ("one", "all"))
            or image != (card["media_id"] is not None)
            or (image and row["actual"] != card["digest"])
            or type(target) is not int
            or not 0 <= target < (len(masks) or 1)
            or masks != card["masks"]
            or card["version"]
            != _stamp(
                card["page_version"],
                region,
                card["digest"],
                card["mode"],
                masks,
                target,
                row["front"],
                row["back"],
            )
        ):
            raise ValueError("Invalid study anchor")


def rendered_pair(db, course, card_id, *, pocket=False, rasters=None):
    """Flatten both faces with opaque fills. Keep siblings hidden in all mode."""
    from PIL import Image, ImageDraw

    anchor = get_anchor(db, course, card_id)
    if not anchor or not anchor["masks"]:
        raise LookupError("No image card")
    # Sibling targets share one decode, scoped to the current export. Always
    # authorize the specific anchor above. Never retain raw artwork globally.
    key = course, anchor["media_id"], anchor["digest"], pocket
    image = rasters.get(key) if rasters is not None else None
    if image is None:
        if rasters is not None:
            rasters.clear()
        _, raw = media.read(db, course, anchor["media_id"])
        with Image.open(BytesIO(raw), formats=("JPEG", "PNG")) as source:
            if source.width * source.height > media.MAX_PIXELS:
                raise ValueError("Invalid image size")
            source.thumbnail((960, 960) if pocket else (2400, 2400))
            image = Image.new("RGB", source.size, "white")
            image.paste(
                source, mask=source.getchannel("A") if "A" in source.getbands() else None
            )
        if rasters is not None:
            rasters[key] = image

    def face(revealed):
        output = image.copy()
        draw = ImageDraw.Draw(output)
        for index, box in enumerate(anchor["masks"]):
            chosen = index == anchor["target"]
            if not chosen and anchor["mode"] == "one":
                continue
            rect = (
                floor(box["x"] * image.width),
                floor(box["y"] * image.height),
                ceil((box["x"] + box["w"]) * image.width) - 1,
                ceil((box["y"] + box["h"]) * image.height) - 1,
            )
            if chosen and revealed:
                draw.rectangle(rect, outline="#087355", width=2)
            else:
                draw.rectangle(rect, fill="#164e76" if chosen else "#495564")
                if chosen and rect[2] - rect[0] > 12 and rect[3] - rect[1] > 14:
                    draw.text(
                        ((rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2),
                        "?",
                        fill="white",
                        anchor="mm",
                    )
        buf = BytesIO()
        output.save(buf, format="JPEG" if pocket else "PNG", quality=88)
        return buf.getvalue()

    return face(False), face(True)


def pocket_card(db, course, row, *, rasters=None):
    anchor = get_anchor(db, course, row["id"])
    if not anchor:
        raise LookupError("Missing anchor")
    item = dict(
        card_id=row["id"],
        card_version=anchor["version"],
        front=row["front"],
        back=row["back"],
    )
    if anchor["masks"]:
        item["faces"] = [
            b64encode(face).decode("ascii")
            for face in rendered_pair(db, course, row["id"], pocket=True, rasters=rasters)
        ]
        if label := anchor["masks"][anchor["target"]]["label"]:
            item["target"] = label
    return item
