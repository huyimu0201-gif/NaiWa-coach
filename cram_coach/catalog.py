"""Small, course-scoped lists. A source page opens only via its own endpoint."""

import json

from . import course_cache, learn, legal_freshness, material_tier, outline, verification
from .search import public_page


def page_range(args):
    offset, limit = args.get("offset", 0), args.get("limit", 50)
    if (
        type(offset) is not int
        or not 0 <= offset < 2**63
        or type(limit) is not int
        or not 1 <= limit <= 200
    ):
        raise ValueError("Invalid page range")
    return offset, limit


def _identifier(value):
    if value is not None and (type(value) is not int or not 1 <= value < 2**63):
        raise ValueError("Invalid catalog filter")
    return value


def _list(db, args, field, columns, source, order, params, project=dict):
    offset, limit = page_range(args)
    total = db.execute("SELECT count(*) " + source, params).fetchone()[0]
    rows = db.execute(
        f"SELECT {columns} {source} ORDER BY {order} LIMIT ? OFFSET ?",
        (*params, limit, offset),
    )
    return {
        field: [project(row) for row in rows],
        "total": total,
        "offset": offset,
        "has_more": offset + limit < total,
    }


def files(db, course, args, *, tiers_only=True):
    query = args.get("query", "")
    if not isinstance(query, str) or len(query) > 500 or "\0" in query:
        raise ValueError("Invalid material search")
    join = "JOIN" if tiers_only else "LEFT JOIN"
    source = f"""FROM files f {join} file_tiers t ON t.file_id=f.id AND t.course=f.course
                WHERE f.course=? AND NOT EXISTS (SELECT 1 FROM retired_files r WHERE r.id=f.id)"""
    params = [course]
    if term := query.strip():
        source += (
            " AND (instr(lower(f.path),lower(?)) OR instr(lower(t.tier),lower(?)))"
        )
        params.extend([term, term])
    columns = """f.id file_id,f.course,f.path,t.tier,t.source,t.confidence,
                 substr(t.reason,1,180) reason,t.manual_override"""
    return _list(db, args, "files", columns, source, "f.id", params)


def _page(row):
    item = public_page(row)
    excerpt = item.pop("excerpt")
    # A question page may mix withheld stems and answer keys even in the
    # heading. Keep the source reference, never open that page implicitly.
    if excerpt is None:
        item.update(title=item["filename"], anchor="")
    item["snippet"] = material_tier.public_text(excerpt)[:140]
    item["partial"] = True
    return item


def pages(db, course, args):
    cid = _identifier(args.get("concept_id"))
    fid = _identifier(args.get("file_id"))
    if cid is not None:
        source = """FROM concept_pages m CROSS JOIN active_pages p ON p.id=m.page_id
                    WHERE p.course=? AND m.concept_id=? AND EXISTS(
                        SELECT 1 FROM concepts c WHERE c.id=m.concept_id
                        AND c.course=p.course AND c.active)"""
        order, params = "m.position,m.page_id", [course, cid]
    else:
        source, order, params = "FROM active_pages p WHERE p.course=?", "p.id", [course]
    if fid is not None:
        source += " AND p.file_id=?"
        params.append(fid)
    columns = """p.id,p.file_id,p.filename,p.num,substr(p.title,1,160) title,
        substr(p.anchor,1,160) anchor,CASE WHEN NOT EXISTS(
            SELECT 1 FROM questions q WHERE q.page_id=p.id AND q.course=p.course
        ) THEN substr(coalesce(p.body,''),1,160) END excerpt"""
    return _list(db, args, "pages", columns, source, order, params, _page)


def questions(db, course, args):
    page_range(args)
    cid = _identifier(args.get("concept_id"))
    pid = _identifier(args.get("page_id"))
    if cid is not None:
        source = """FROM concept_pages m CROSS JOIN questions q ON q.page_id=m.page_id
                    WHERE q.course=? AND m.concept_id=?
                      AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
                      AND EXISTS(SELECT 1 FROM active_questions v WHERE v.id=q.id AND v.course=q.course)
                      AND EXISTS(SELECT 1 FROM concepts c WHERE c.id=m.concept_id
                                 AND c.course=q.course AND c.active)"""
        params = [course, cid]
    else:
        source, params = "FROM active_questions q WHERE q.course=?", [course]
    if pid is not None:
        source += " AND q.page_id=?"
        params.append(pid)
    source += """ AND q.parent IS NULL AND q.label='' AND length(trim(q.stem))>0
                  AND q.id NOT IN (SELECT value FROM json_each(?))"""
    params.append(json.dumps(course_cache.excluded_questions(db, course)))
    columns = "q.id,q.page_id,q.concept_id,q.label,substr(q.stem,1,140) snippet"
    return _list(
        db,
        args,
        "questions",
        columns,
        source,
        "q.id",
        params,
        lambda row: dict(row, snippet=material_tier.public_text(row["snippet"])),
    )


def concept(db, course, args):
    """Web reader projection. Preserve the existing full detail for CLI clients."""
    cid = _identifier(args["id"])
    if args.get("archived") or "pages" in args or cid is None:
        raise ValueError("Expected an active topic without an explicit page selection")
    # Only the first request per revision builds all verification reservations.
    node = next(
        (
            item
            for item in outline.overview(db, course)["concepts"]
            if item["id"] == cid
        ),
        None,
    )
    if node is None:
        node = learn.topic(db, course, cid)
        verification.enrich(db, course, [node])
    sources = pages(db, course, dict(args, concept_id=cid))
    saved = db.execute(
        "SELECT card,note FROM concept_notes WHERE concept_id=?", (cid,)
    ).fetchone()
    preview = questions(db, course, dict(concept_id=cid, limit=3))
    return dict(
        **sources,
        concept=node,
        truncated=sources["has_more"],
        card=json.loads(saved["card"]) if saved and saved["card"] else None,
        note=saved["note"] if saved else "",
        messages=[
            dict(row)
            for row in db.execute(
                """SELECT role,content FROM concept_messages
                   WHERE concept_id=? ORDER BY id DESC LIMIT 20""",
                (cid,),
            )
        ][::-1],
        questions=[dict(q, stem=q["snippet"]) for q in preview["questions"]],
        legal_update=legal_freshness.legal_update(db, course, cid),
    )
