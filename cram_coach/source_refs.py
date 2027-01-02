"""Public courseware spans in Unicode code points of pages.body or pages.anchor."""

from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata

from . import content_hygiene, engine, lexical, material_tier, public_text, verification


_PAGE = re.compile(r"(?:第\s*(\d{1,9})\s*页|(?<![a-z])(?:page|p\.)\s*(\d{1,9})(?!\d))", re.I)
_BREAK = re.compile(r"[。！？\n]|[.!?](?=\s|$)")
_ROWS = """SELECT p.*,coalesce(t.tier,'T2') AS tier
           FROM active_pages p LEFT JOIN file_tiers t ON t.file_id=p.file_id AND t.course=p.course
           WHERE p.course=? AND NOT EXISTS(
               SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)"""


def revision(row):
    """Bind the source layer, independently of a local course rename or ID remap."""
    return page_revision(row["num"], row["ocr"], row["body"], row["anchor"])


def page_revision(num, ocr, body, anchor):
    values = [num, ocr, body, anchor]
    return sha256(json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def public_body(row):
    """Retain an exact prefix, including leading spaces in source code."""
    from .ingest import SNIPPETS

    text = (row["body"] or "").partition(content_hygiene.OCR_LABEL)[0]
    if Path(row["filename"] or "").suffix.lower() not in SNIPPETS:
        main, marker, notes = text.partition(public_text.NOTES)
        if marker and public_text.SOLUTION.search(notes):
            text = main.rstrip()
        text = material_tier._KEYS.split(text, maxsplit=1)[0]
    if content_hygiene.page_state(text) == "empty":
        return ""
    return text


def _valid_id(value):
    return type(value) is int and 0 < value < 2**63


def _ranges(db, row, pool, *, exact_body=False):
    """Protected pages may contribute only individually permitted stems."""
    body = public_body(row)
    # A short native text layer beside a picture can also set the scan flag.
    # It supports an exact citation, never an inferred fact or a separate anchor.
    if not body or (row["ocr"] and not exact_body):
        return
    permitted = []
    protected = row["id"] in pool.pages
    if protected or pool.rejected:
        for qid, stem in db.execute(
            """SELECT id,stem FROM active_questions WHERE course=? AND page_id=?
               AND parent IS NULL AND label='' ORDER BY id""", (row["course"], row["id"]),
        ):
            if qid in pool.held or qid in pool.rejected:
                protected = True
            elif stem:
                start = body.find(stem)
                if start >= 0:
                    permitted.append(("body", start, stem))
    if protected:
        yield from permitted
        return
    yield "body", 0, body
    if row["ocr"]:
        return
    # Explicit slide anchors may be stored separately from the visible stems.
    # Do not promote an answer-derived anchor, OCR label or filename to a fact.
    anchor = row["anchor"] or ""
    if (
        anchor.strip() and anchor not in body and anchor != row["filename"]
        and body == row["body"] and material_tier.public_text(anchor) == anchor.strip()
        and content_hygiene.page_state(anchor) != "empty"
    ):
        yield "anchor", 0, anchor


def _reference(row, start, end, match, field="body"):
    body = row[field]
    verified = _valid_id(row["file_id"])
    span = dict(start=start, end=end)
    if field == "anchor":
        span["field"] = field
    return dict(
        file_id=row["file_id"], page_id=row["id"], source_revision=revision(row),
        span=span, quote=body[start:end], cite=engine.citation(row),
        filename=(row["filename"] or "").replace("\\", "/").rsplit("/", 1)[-1],
        num=row["num"], tier=row["tier"], verified=verified, match=match if verified else "unverified",
        partial=start > 0 or end < len(body),
    )


def resolve(db, course, ref, *, pool=None):
    """Validate a selection against the live page, without trusting client prose."""
    if not isinstance(ref, dict) or not _valid_id(ref.get("page_id")):
        raise ValueError("Invalid source reference")
    span = ref.get("span")
    if not isinstance(span, dict) or not _valid_id(ref.get("file_id")):
        raise ValueError("Invalid source reference")
    start, end = span.get("start"), span.get("end")
    if type(start) is not int or type(end) is not int or not 0 <= start < end:
        raise ValueError("Invalid source span")
    row = db.execute(_ROWS + " AND p.id=?", (course, ref["page_id"])).fetchone()
    if not row or row["file_id"] != ref["file_id"] or revision(row) != ref.get("source_revision"):
        raise ValueError("Source changed or unavailable")
    pool = pool or verification.teaching_pool(db, course)
    field = span.get("field", "body")
    if not any(name == field and offset <= start < end <= offset + len(text)
               for name, offset, text in _ranges(db, row, pool, exact_body=True)):
        raise ValueError("Source span unavailable")
    result = _reference(row, start, end, "exact", field)
    if not result["quote"].strip() or ("quote" in ref and ref["quote"] != result["quote"]):
        raise ValueError("Source quote does not match")
    return result


def _unverified(source):
    return dict(span=None, source_revision="", file_id=None) | source | dict(
        verified=False, match="unverified"
    )


def bind(db, course, source, *, pool=None):
    """Project a legacy excerpt. Do not re-anchor a stale or synthetic quote."""
    pid, quote = source.get("page_id"), source.get("quote")
    unknown = _unverified(source)
    if not _valid_id(pid) or source.get("legal_update"):
        return unknown
    if "source_revision" in source or "span" in source:
        try:
            resolved = resolve(db, course, source, pool=pool)
        except ValueError:
            return unknown
        if source.get("match") in ("page", "related"):
            resolved["match"] = source["match"]
        return source | resolved
    if not isinstance(quote, str) or not quote.strip():
        return unknown
    row = db.execute(_ROWS + " AND p.id=?", (course, pid)).fetchone()
    fid = source.get("file_id")
    if not row or (fid is not None and (not _valid_id(fid) or fid != row["file_id"])):
        return unknown
    pool = pool or verification.teaching_pool(db, course)
    for field, offset, text in _ranges(db, row, pool, exact_body=True):
        index = text.find(quote)
        if index >= 0:
            start = offset + index
            return source | _reference(row, start, start + len(quote), "exact", field)
        # A display-only script conversion can be reversed only when the
        # complete line agrees. Return the untouched source, not the rendering.
        if not row["ocr"] and ("^{" in quote or "_{" in quote):
            for line in re.finditer(r"[^\r\n]+", text):
                raw = line[0]
                rendered = re.sub(
                    r"<(sup|sub)>([^<>]*)</\1>",
                    lambda m: ("^{" if m[1].lower() == "sup" else "_{") + m[2] + "}",
                    raw, flags=re.I,
                )
                if rendered.strip() == quote and rendered != raw:
                    return source | _reference(
                        row, offset + line.start(), offset + line.end(), "exact", field
                    )
    return unknown | dict(
        file_id=row["file_id"], source_revision=revision(row),
        filename=(row["filename"] or "").replace("\\", "/").rsplit("/", 1)[-1],
        num=row["num"], cite=engine.citation(row),
    )


def display_page(source):
    """Recognize old '(name p.N)' labels without exposing an absolute path."""
    name, num = source.get("filename"), source.get("num")
    label = unicodedata.normalize("NFKC", str(source.get("cite") or "")).strip()
    match = re.fullmatch(r"\(?(.+?)\s+(?:·\s*)?(?:p\.|page|第)\s*(\d{1,9})\s*页?\)?", label, re.I)
    if match:
        name, num = name or match[1], num or int(match[2])
    name = str(name or label).replace("\\", "/").rsplit("/", 1)[-1]
    return " ".join(unicodedata.normalize("NFKC", name).split()), num if _valid_id(num) else None


def handout_parts(db, course, pid, quote, *, pool):
    """A handout can join a separate formula, lecture lines and public stems."""
    return [bind(db, course, dict(page_id=pid, quote=line.removeprefix("题干：")), pool=pool)
            for line in quote.splitlines() if line.strip()]


def history(db, course, source, *, pool):
    """A stale locator never falls back to its label or a similar quote."""
    if source.get("legal_update") or source.get("span") is not None:
        return bind(db, course, source, pool=pool)
    ref = {k: v for k, v in source.items() if k not in ("span", "source_revision")}
    name, num = display_page(ref)
    fid, pid = ref.get("file_id"), ref.get("page_id")
    version = source.get("source_revision")
    if any(v is not None and not _valid_id(v) for v in (fid, pid)):
        return _unverified(source)
    if version and not (pid and fid):
        return _unverified(source)
    if (num and (name or fid)) or (pid and fid):
        # Printed page numbers can repeat within a file and different folders
        # can contain the same basename. Require a unique active folio.
        field, value = ("id", pid) if pid else ("num", num)
        rows = db.execute(_ROWS + f" AND p.{field}=? AND (? IS NULL OR p.file_id=?)",
                          (course, value, fid, fid))
        matches = [r for r in rows if (num is None or r["num"] == num)
                   and (not name or display_page(dict(r))[0].casefold() == name.casefold())]
        if len(matches) != 1 or (version and revision(matches[0]) != version):
            return _unverified(source)
        row = matches[0]
        ref["page_id"] = row["id"]
        if not ref.get("quote"):
            # Verify the current page location only, never a historical quote.
            for field, start, text in _ranges(db, row, pool):
                if text[:180].strip():
                    return _reference(row, start, start + min(180, len(text)), "page", field)
    result = bind(db, course, ref, pool=pool)
    quote = ref.get("quote")
    if (not result["verified"] and result["source_revision"] and isinstance(quote, str)
            and ("\n" in quote or quote.startswith("题干："))):
        # Restore old concatenations only if every constituent still matches.
        parts = handout_parts(db, course, ref["page_id"], quote, pool=pool)
        if parts and all(part["verified"] for part in parts):
            result["references"] = parts
    return result


def _sentence(text, hit, width):
    """Prefer full sentences and never cut the matching expression in half."""
    if not hit:
        return 0, min(width, len(text))
    a, b = hit
    width = max(width, b - a)
    left = max(0, a - (width - b + a) // 3)
    right = min(left + width, len(text))
    left = max(0, right - width)
    for mark in _BREAK.finditer(text, left, a):
        left = mark.end()
    mark = _BREAK.search(text, b, right)
    if mark:
        right = mark.end()
    while left < a and text[left].isspace():
        left += 1
    return left, right


def lookup(db, course, query, *, pool=None, page_id=None, file_id=None, limit=4, width=1200):
    """Rank the full current course locally, then select verifiable passages only."""
    if (
        not isinstance(query, str) or "\0" in query
        or any(not _valid_id(i) for i in (limit, width))
        or any(i is not None and not _valid_id(i) for i in (page_id, file_id))
    ):
        raise ValueError("Invalid source lookup")
    marker = _PAGE.search(query)
    number = int(marker[1] or marker[2]) if marker else None
    question = _PAGE.sub(" ", query).strip()
    scores, terms = lexical.matches(db, course, question)
    precise = lexical.literals(question)
    if question and len(question) <= 500:
        precise.append(question)
    if page_id is not None or number is not None:
        field, value = ("id", page_id) if page_id is not None else ("num", number)
        candidates = [r[0] for r in db.execute(
            f"SELECT id FROM active_pages WHERE course=? AND {field}=?", (course, value)
        )]
    else:
        candidates = scores
    if not candidates:
        return []
    ranked = sorted(candidates, key=lambda pid: (-scores.get(pid, 0), pid))
    pool = pool or verification.teaching_pool(db, course)
    results = []
    for pid in ranked:
        row = db.execute(_ROWS + " AND p.id=?", (course, pid)).fetchone()
        if not row or (file_id is not None and row["file_id"] != file_id):
            continue
        chosen = None
        for field, offset, text in _ranges(db, row, pool):
            exact = lexical.exact_span(text, precise) if scores.get(pid, 0) >= lexical.EXACT_WEIGHT else None
            hit = exact or lexical.locate(text, terms)
            if not hit and number is None and page_id is None and not lexical.locate(row["title"] or "", terms):
                continue
            match = "exact" if exact else (
                "page" if not hit and (page_id is not None or number is not None) else "related"
            )
            start, end = _sentence(text, hit, width)
            if text[start:end].strip() and (exact or not chosen or (hit and chosen["match"] == "page")):
                chosen = _reference(row, offset + start, offset + end, match, field)
                if exact:
                    break
        if chosen:
            results.append(chosen)
            if len(results) == limit:
                break
    return results
