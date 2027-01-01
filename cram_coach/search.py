"""Course-scoped text index and optional, read-only page verification."""

from pathlib import Path
import hashlib
import json
import os
import tempfile
from typing import NamedTuple

from . import media
from .documents import PDF_LOCK


def public_page(row):
    """Legacy manually imported records can contain a path instead of a name."""
    from .public_text import NOTES, SOLUTION, visible

    doc = dict(row)
    main, marker, notes = (doc.get("body") or "").partition(NOTES)
    if marker and SOLUTION.search(notes):
        doc["body"] = main.rstrip()
        doc["title"] = visible(doc.get("title")) or "Page"
        doc["anchor"] = visible(doc.get("anchor")) if (doc.get("anchor") or "") in main else doc["title"]
    name = doc.get("filename") or ""
    doc["filename"] = name.replace("\\", "/").rsplit("/", 1)[-1]
    if name != doc["filename"]:
        for field in ("title", "anchor"):
            if doc.get(field) == name:
                doc[field] = doc["filename"]
    return doc


def search(db, course, query, limit=20, *, offset=0, counts=None):
    from . import lexical, source_refs, verification
    from .content_hygiene import OCR_LABEL
    from .retrieval import rank, window

    if not isinstance(query, str):
        raise ValueError("Expected search text")
    term = query.strip()
    if not term or len(term) > 500 or "\0" in term or (limit <= 0 and counts is None):
        return []
    passages = {}
    exact = set()
    scores, terms = rank(db, course, term, passages=passages, exact=exact)
    ordered = sorted(scores, key=lambda pid: (-scores[pid], pid))
    if counts is not None:
        # A sealed or withdrawn page must not contribute to the visible total.
        allowed = {r[0] for r in db.execute(
            """SELECT p.id FROM json_each(?) ids CROSS JOIN active_pages p ON p.id=ids.value
            WHERE p.course=? AND NOT EXISTS(
                SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)""",
            (json.dumps(ordered), course),
        )}
        ordered = [pid for pid in ordered if pid in allowed]
        counts.append(len(ordered))
    selected = ordered[offset:offset + limit]
    if not selected:
        return []
    rows = db.execute(
        """SELECT p.id,p.file_id,p.title,p.anchor,p.filename,p.num,p.ocr,p.body
        FROM json_each(?) ids CROSS JOIN active_pages p ON p.id=ids.value
        WHERE p.course=? AND NOT EXISTS(
            SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)
        ORDER BY ids.key""",
        (json.dumps(selected), course),
    )
    results = []
    pool = verification.teaching_pool(db, course)
    precise = [term, *lexical.literals(term)]
    for row in rows:
        doc = public_page(row)
        if doc["id"] in pool.pages or doc["id"] in pool.invalid_pages:
            verification.sanitize(pool, db, [doc])
        # Legacy OCR remains findable for correction. It is not a verified
        # teacher citation and never enters retrieval.recall or lookup.
        body = doc["body"] or ""
        if OCR_LABEL not in body:
            body = source_refs.public_body(doc)
        doc.pop("body")
        excerpt = window(body, terms, 200, offset=passages.get(row["id"], 0))
        anchor = doc["anchor"] or ""
        if (doc["id"] in exact and not lexical.exact_span(excerpt, precise)
                and lexical.exact_span(anchor, precise)):
            excerpt = window(anchor, precise, 200)
        ref = source_refs.bind(db, course, dict(page_id=doc["id"], quote=excerpt), pool=pool)
        ref.pop("quote")
        if ref["verified"] and (doc["id"] not in exact or not lexical.exact_span(excerpt, precise)):
            ref["match"] = "related"
        doc.update(excerpt=excerpt, cite=f"({doc['filename']} p.{doc['num']})")
        doc.update(ref)
        results.append(doc)
    return results


def page(db, course, pid, *, include_cards=False):
    from . import source_refs

    raw = db.execute(
        "SELECT * FROM pages WHERE course=? AND id=?", (course, pid)
    ).fetchone()
    if not raw:
        raise LookupError("Unknown page")
    r = public_page(raw) | dict(source_revision=source_refs.revision(raw))
    if db.execute(
        "SELECT 1 FROM paper_sealed WHERE page_id=? AND hidden", (pid,)
    ).fetchone():
        # A v4 upgrade preserves every old record in place. Never return a
        # legacy mixed page or an answer-only folio through direct id access.
        label = Path(r["filename"]).stem
        return dict(r, title=label, anchor=label, body="", media=[], current=False, source_revision="")
    current = db.execute("SELECT 1 FROM active_pages WHERE id=?", (pid,)).fetchone()
    if include_cards and current:
        from .study_cards import page_context

        r.update(page_context(db, course, pid, active_page=raw))
    return dict(r, current=bool(current), media=media.for_page(db, course, pid))


def regular(root, path):
    if not path.is_relative_to(root) or ".." in path.parts:
        return False
    for node in (path, *path.parents):
        if node.is_symlink() or getattr(node.lstat(), "st_file_attributes", 0) & 1024:
            return False
        if node == root:
            break
    return (
        path.is_file()
        and path.resolve().is_relative_to(root)
        and path.stat().st_size <= 50 * 1024**2
    )


class PreviewSource(NamedTuple):
    root: Path
    path: Path
    digest: str
    number: int
    pdf_digest: str = ""


def _previewable(db, pid, file_id):
    from . import ingest, papers

    if papers.sealed(db, pid) or not db.execute(
        "SELECT 1 FROM active_pages WHERE id=?", (pid,)
    ).fetchone():
        return False
    if db.execute(
        "SELECT 1 FROM questions WHERE page_id=? AND label IN ('',?) AND (answer!='' OR analysis!='')",
        (pid, ingest.OCR_LABEL),
    ).fetchone():
        return False
    return not db.execute(
        "SELECT 1 FROM text_only WHERE file_id=?", (file_id,)
    ).fetchone()


def preview_source(db, course, pid):
    """Resolve an allowed origin under the caller's course and exam snapshot."""
    from . import verification

    p = db.execute(
        "SELECT file_id,num FROM pages WHERE course=? AND id=?", (course, pid)
    ).fetchone()
    if not p:
        raise LookupError("Unknown page")
    if not _previewable(db, pid, p["file_id"]):
        return None
    f = db.execute(
        """SELECT r.root,b.path,f.hash FROM files f JOIN bindings b ON b.file_id=f.id
        JOIN source_roots r ON r.id=b.root_id AND r.course=f.course
        WHERE f.course=? AND f.id=? AND NOT r.safe LIMIT 1""",
        (course, p["file_id"]),
    ).fetchone()
    if not f:
        f = db.execute(
            """SELECT root,path,hash FROM files WHERE course=? AND id=?
            AND NOT EXISTS(SELECT 1 FROM bindings WHERE file_id=files.id)""",
            (course, p["file_id"]),
        ).fetchone()
    if not f or not f["root"] or not f["path"] or not isinstance(f["hash"], str):
        return None
    root = Path(f["root"])
    src = root / f["path"]
    n = int(p["num"])
    try:
        # A transcript cannot grant access to a restricted PDF with the same basename.
        sibling = Path(f["path"]).with_suffix(".pdf").as_posix()
        pdf_digest = ""
        for fid, digest, paper, page_id in db.execute(
            """SELECT b.file_id,f.hash,s.file_id,p.id
            FROM bindings b JOIN source_roots r ON r.id=b.root_id
            JOIN files f ON f.id=b.file_id AND f.course=r.course
            LEFT JOIN paper_sources s ON s.file_id=b.file_id
            LEFT JOIN pages p ON p.file_id=f.id AND p.course=r.course AND p.num=?
            WHERE r.course=? AND r.root=? AND lower(b.path)=lower(?)""",
            (n, course, f["root"], sibling),
        ):
            if paper is not None:
                return None
            if fid == p["file_id"]:
                continue
            if not isinstance(digest, str) or not _previewable(db, page_id, fid):
                return None
            if db.execute("SELECT 1 FROM questions WHERE page_id=? LIMIT 1", (page_id,)).fetchone():
                if page_id in verification.teaching_pool(db, course).pages:
                    return None
            pdf_digest = digest
        return PreviewSource(root, src, f["hash"], n, pdf_digest)
    except (ValueError, OSError):
        return None


def preview(db, data, course, pid, *, pdf_reader=None):
    source = preview_source(db, course, pid)
    if source:
        return render_preview(data, source, pdf_reader=pdf_reader)


def _file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def render_preview(data, source, *, pdf_reader=None, cached_pdf=None):
    """Verify the origin even for a cached raster or a sibling image."""
    root, src, digest, n, pdf_digest = source
    try:
        if not regular(root, src):
            return None
        native = src.suffix.lower() == ".pdf"
        pic = None
        if not (pdf_reader and native):
            for candidate in (src.with_suffix(f".p{n}.png"), src.with_suffix(f".p{n}.jpg")):
                if candidate.exists() and regular(root, candidate):
                    pic = candidate
                    break
        pdf = src if native else src.with_suffix(".pdf")
        if not pic and not native and not (pdf.exists() and regular(root, pdf)):
            return None
        if (pic or not native) and len(digest) == 64 and _file_digest(src) != digest:
            return None
        if pic:
            if not regular(root, pic):
                return None
            mime = "image/png" if pic.suffix == ".png" else "image/jpeg"
            return mime, media._normalize(pic.read_bytes(), mime)[0]
        if not native and not regular(root, pdf):
            return None
        pdf_digest = digest if native else pdf_digest
        indexed = len(pdf_digest) == 64
        if not indexed:
            pdf_digest = _file_digest(pdf)
        # On either cache hit verify the PDF without retaining a full copy.
        if pdf_reader and native:
            if cached_pdf is not None and indexed:
                return cached_pdf if _file_digest(pdf) == pdf_digest else None
        else:
            key = hashlib.sha256(
                f"{pdf}:{pdf.stat().st_mtime_ns}:{pdf_digest}:{n}".encode()
            ).hexdigest()
            folder = Path(data).resolve() / "cache"
            if folder.resolve() != folder:
                return None
            cached = folder / (key + ".png")
            if cached.exists():
                if indexed and _file_digest(pdf) != pdf_digest:
                    return None
                if folder.resolve() != folder or not regular(folder, cached):
                    return None
                return "image/png", media._normalize(cached.read_bytes(), "image/png")[0]
        # Render exactly the bytes we verified, including a transcript's sidecar.
        original = pdf.read_bytes()
        if hashlib.sha256(original).hexdigest() != pdf_digest:
            return None
        if pdf_reader and native:
            return pdf_reader(original, n)
        folder.mkdir(exist_ok=True)
        if folder.resolve() != folder:
            return None
        import pypdfium2 as pdfium

        with PDF_LOCK, pdfium.PdfDocument(original) as doc:
            if not 1 <= n <= len(doc):
                return None
            sheet = doc[n - 1]
            scale = min(1.8, 2200 / max(sheet.get_size()))
            bitmap = sheet.render(scale=scale)
            image = bitmap.to_pil()
            with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
                image.save(tmp, format="PNG")
            os.replace(tmp.name, cached)
            return "image/png", cached.read_bytes()
    except Exception:
        return None
