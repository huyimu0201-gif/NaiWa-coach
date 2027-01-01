"""Resolve in-course citations and read a single, permitted source page locally."""

from base64 import b64encode
from collections import OrderedDict
from contextlib import closing
from io import BytesIO
import re
from threading import Lock

from . import mastery, material_health, media, search, sprint, verification
from .documents import PDF_LOCK


def _resolve(db, course, args):
    filename = args.get("filename")
    number = args.get("num")
    if (
        not isinstance(filename, str)
        or not 0 < len(filename) <= 512
        or re.search(r"[/\\\x00-\x1f]", filename)
        or type(number) is not int
        or not 0 < number < 10**9
    ):
        raise ValueError("Invalid page citation")
    # The same basename can occur in multiple imported folders. Return choices
    # without filesystem paths. Never silently open another course's namesake.
    for label in (filename, filename + ".pdf"):
        rows = db.execute(
            """SELECT id,filename,num,title,anchor FROM active_pages
            WHERE course=? AND num=? AND (
                filename=? COLLATE NOCASE OR
                substr(replace(filename,char(92),'/'), -length(?)-1) = '/'||? COLLATE NOCASE
            )
            ORDER BY id LIMIT 32""",
            (course, number, label, label, label),
        ).fetchall()
        if rows:
            return {"matches": [search.public_page(r) for r in rows]}
    return {"matches": []}


def _glyphs(page, bitmap, pdfium):
    """Glyph boxes in top-left image coordinates, including crop and rotation.

    Use PDFium's character indices directly: get_text_range() may skip or insert
    Unicode characters. Cap work on pathological layers and retain the original
    raster plus the complete ingested transcript for selection in that case.
    """
    pos = bitmap.get_posconv(page)
    width, height = bitmap.width, bitmap.height
    glyphs, space = [], ""
    with closing(page.get_textpage()) as text:
        count = text.count_chars()
        if count > 12000:
            return []
        for index in range(count):
            value = pdfium.raw.FPDFText_GetUnicode(text, index)
            if not 0 < value <= 0x10FFFF or 0xD800 <= value <= 0xDFFF:
                continue
            char = chr(value)
            if char.isspace():
                space = "\n" if char in "\r\n" else space or " "
                continue
            if not char.isprintable():
                continue
            left, bottom, right, top = text.get_charbox(index)
            x1, y1 = pos.to_bitmap(left, bottom)
            x2, y2 = pos.to_bitmap(right, top)
            x, y = max(0, min(x1, x2)), max(0, min(y1, y2))
            w, h = min(width, max(x1, x2)) - x, min(height, max(y1, y2)) - y
            if w <= 0 or h <= 0:
                continue
            glyphs.append(
                (
                    space + char,
                    round(x / width, 6),
                    round(y / height, 6),
                    round(w / width, 6),
                    round(h / height, 6),
                )
            )
            space = ""
    return glyphs


def _render(raw, number, glyphs):
    import pypdfium2 as pdfium

    with PDF_LOCK, pdfium.PdfDocument(raw) as doc:
        if not 1 <= number <= len(doc):
            return None
        with closing(doc[number - 1]) as page:
            scale = min(2.5, 2200 / max(page.get_size()))
            with closing(page.render(scale=scale)) as bitmap:
                try:
                    glyphs.extend(_glyphs(page, bitmap, pdfium))
                except (AttributeError, ValueError, OverflowError, pdfium.PdfiumError):
                    # Broken text geometry must not prevent checking a scan.
                    pass
                buf = BytesIO()
                bitmap.to_pil().save(buf, format="PNG")
    if buf.tell() > media.MAX_BYTES:
        # Bound the reply even on noisy scanned pages. Normalized rectangles
        # remain valid if the preview needs to be scaled down.
        return "image/png", media._normalize(buf.getvalue(), None)[0]
    return "image/png", buf.getvalue()


# Each entry is capped at media.MAX_BYTES and 12,000 glyphs. Only the verified
# PDF's pixels and immutable boxes are reusable. Never cache a permission.
_rasters = OrderedDict()
_raster_lock = Lock()


def _preview(data, source):
    key = None
    cached = None
    if source.path.suffix.lower() == ".pdf" and len(source.digest) == 64:
        key = source.digest, source.number
        with _raster_lock:
            cached = _rasters.get(key)
            if cached:
                _rasters.move_to_end(key)
    glyphs = []
    image = search.render_preview(
        data, source,
        pdf_reader=lambda raw, number: _render(raw, number, glyphs),
        cached_pdf=cached[0] if cached else None,
    )
    if not image:
        return None, []
    if cached:
        glyphs = list(cached[1])
    elif key:
        with _raster_lock:
            _rasters[key] = image, tuple(glyphs)
            if len(_rasters) > 4:
                _rasters.popitem(last=False)
    mime, raw = image
    return {"mime": mime, "data": b64encode(raw).decode("ascii")}, glyphs


def _neighbor(db, page, forward):
    # _save_pages inserts a file's folios in source order. The printed number
    # is a label and can repeat or restart at a chapter boundary.
    op, order = (">", "ASC") if forward else ("<", "DESC")
    row = db.execute(
        f"""SELECT id,num FROM active_pages WHERE course=? AND file_id=?
        AND id {op} ? ORDER BY id {order} LIMIT 1""",
        (page["course"], page["file_id"], page["id"]),
    ).fetchone()
    return dict(row) if row else None


def _context(db, course, pid, reveal):
    pool = None
    if not reveal and db.execute(
        "SELECT 1 FROM questions WHERE course=? AND page_id=? LIMIT 1", (course, pid)
    ).fetchone():
        pool = verification.teaching_pool(db, course)
    protected = pool is not None and pid in pool.pages
    page = search.page(db, course, pid, include_cards=not protected)
    page.update(image=None, glyphs=[], previous=None, following=None, can_edit=False, can_transcribe=False)
    if not page["current"]:
        return page, None
    if protected:
        return verification.sanitize(pool, db, [page])[0], None
    page.update(
        previous=_neighbor(db, page, False),
        following=_neighbor(db, page, True),
        can_transcribe=material_health.can_transcribe(db, course, pid),
        can_edit=bool(
            page.get("page_version")
            and db.execute(
                "SELECT 1 FROM courses WHERE name=? AND status='active'", (course,)
            ).fetchone()
        ),
    )
    return page, search.preview_source(db, course, pid)


def dispatch(db, data, course, action, args):
    if action == "resolve_citation":
        return _resolve(db, course, args)
    page, preview = _read(db, data, course, action, args)
    if action == "preview":
        return preview
    if preview:
        page.update(image=preview[0], glyphs=preview[1])
    return page


def _read(db, data, course, action, args):
    if action == "preview":
        # The raw image endpoint has no reveal operation.
        pid, reveal, render = int(args["id"]), False, search.render_preview
    else:
        pid, reveal, render = args["id"], mastery.flag(args, "reveal"), _preview
        if type(pid) is not int or not 0 < pid < 2**63:
            raise ValueError("Invalid page id")
    version = db.execute("PRAGMA data_version").fetchone()[0]
    page, source = _context(db, course, pid, reveal)
    if not page["current"] or (not source and not reveal):
        return page, None
    # Release even the read snapshot while waiting for PDFium. If another
    # connection commits, refresh all disclosure checks before using the image.
    db.commit()
    preview = render(data, source) if source else None
    db.execute("BEGIN IMMEDIATE" if reveal else "BEGIN")
    sprint.guard(db, course, action, args)
    if db.execute("PRAGMA data_version").fetchone()[0] != version:
        fresh, origin = _context(db, course, pid, reveal)
        if not fresh["current"] or fresh.get("partial"):
            return fresh, None
        if origin != source or any(fresh[k] != page[k] for k in ("scope_id", "page_version", "source_revision")):
            raise LookupError("Source changed")
        page = fresh
    if reveal:
        verification.expose_page(db, course, pid)
    return page, preview
