"""Local citation index and explicitly requested checks against public registries."""

from hashlib import sha256
import json
import re
from time import time

from . import legal_registry, material_tier, sprint, study_settings

_YEAR = r"(?:19|20)[0-9]{2}"
_EDITION = rf"{_YEAR}\s*年?\s*(?:修订|修正|施行|实施|发布|通过)?(?:文本|版本|版)?"
_CITATION = re.compile(
    rf"《(?P<title>{legal_registry._TITLE})(?:[（(](?P<edition>{_EDITION})[）)])?》"
    rf"|(?<![A-Za-z0-9])(?P<standard>GB\s*(?:/\s*[TZ])?\s*[0-9]{{1,6}}(?:\.[0-9]{{1,4}})?)(?![0-9])"
    rf"(?:\s*[-—–－]\s*(?P<year>{_YEAR}))?",
    re.I,
)
_AFTER = re.compile(rf"^\s*[(（]?\s*({_EDITION})\s*[)）]?")
_BEFORE = re.compile(rf"({_EDITION})[)）]?\s*$")
_PAGE_SIZE = 6
_DAY = 24 * 3600


def ensure_schema(db):
    """The cache is local to this installation. Never trust an imported legal verdict."""
    db.execute("""CREATE TABLE IF NOT EXISTS legal_cache(
        course TEXT NOT NULL, title TEXT NOT NULL, article TEXT NOT NULL,
        checked_at INTEGER NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(course, title, article))""")
    db.execute("""CREATE TABLE IF NOT EXISTS legal_refs(
        course TEXT NOT NULL, page_id INTEGER NOT NULL, title TEXT NOT NULL, article TEXT NOT NULL,
        year TEXT NOT NULL, start INTEGER NOT NULL, length INTEGER NOT NULL,
        PRIMARY KEY(page_id,title,article,year))""")
    db.execute(
        "CREATE INDEX IF NOT EXISTS legal_course ON legal_refs(course,title,article,year)"
    )
    db.execute("""CREATE TABLE IF NOT EXISTS legal_pending(
        course TEXT NOT NULL, page_id INTEGER NOT NULL, PRIMARY KEY(course,page_id))""")
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='legal_page_added'"
    ).fetchone():
        db.execute(
            "INSERT OR IGNORE INTO legal_pending SELECT course,id FROM pages WHERE course IS NOT NULL"
        )
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_page_added AFTER INSERT ON pages
        WHEN new.course IS NOT NULL BEGIN
            INSERT OR IGNORE INTO legal_pending VALUES(new.course,new.id);
        END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_page_changed AFTER UPDATE OF title,body ON pages BEGIN
        DELETE FROM legal_pending WHERE course=old.course AND page_id=old.id;
        DELETE FROM legal_refs WHERE page_id=old.id;
        INSERT OR IGNORE INTO legal_pending SELECT new.course,new.id WHERE new.course IS NOT NULL;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_page_moved AFTER UPDATE OF course ON pages BEGIN
        UPDATE legal_refs SET course=new.course WHERE page_id=new.id;
        UPDATE legal_pending SET course=new.course WHERE course=old.course AND page_id=new.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_page_deleted AFTER DELETE ON pages BEGIN
        DELETE FROM legal_pending WHERE course=old.course AND page_id=old.id;
        DELETE FROM legal_refs WHERE page_id=old.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_course_renamed AFTER UPDATE OF name ON courses BEGIN
        UPDATE legal_cache SET course=new.name WHERE course=old.name;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS legal_course_deleted AFTER DELETE ON courses BEGIN
        DELETE FROM legal_cache WHERE course=old.name;
    END""")


def _citations(text):
    """Yield normalized identifiers and local-only coordinates, never surrounding text."""
    matches = list(_CITATION.finditer(text))
    for pos, match in enumerate(matches):
        if standard := match["standard"]:
            title = re.sub(r"\s+", "", standard.upper())
            title = re.sub(r"(?=[0-9])", " ", title, count=1)
            yield title, "", match["year"] or "", match.start(), len(match[0])
            continue
        title = match["title"]
        start = match.end()
        stop = matches[pos + 1].start() if pos + 1 < len(matches) else len(text)
        after = _AFTER.match(text[start : min(stop, start + 20)])
        before = _BEFORE.search(text[max(0, match.start() - 18) : match.start()])
        edition = after or before
        year = (match["edition"] or (edition[1] if edition else ""))[:4]
        if after:
            start += after.end()
        found = False
        for article in legal_registry.ARTICLE.finditer(text, start, stop):
            gap = text[max(start, article.start() - 40) : article.start()]
            if not found and (len(gap) > 24 or re.search(r"[。？！\n].+\n", gap)):
                break
            if found and not re.search(r"(?:^|[\n、，,；;及和])\s*$", gap):
                continue
            found = True
            start = article.end()
            number = legal_registry.article_number(article)
            suffix = _AFTER.match(text[start : min(stop, start + 20)])
            if not year and suffix and suffix[0].lstrip().startswith(("(", "（")):
                year = suffix[1][:4]
            # Only quote the cited paragraph for the local comparison panel.
            end = min(stop, article.start() + 1200)
            cut = re.search(r"\n|[、，,；;]\s*第\S{1,12}条", text[start:end])
            if cut:
                end = start + cut.start()
            yield title, number, year, article.start(), end - article.start()
        if not found:
            yield title, "", year, match.start(), len(match[0])


def extract_citations(text):
    """Metadata-only representation, independent of page names, notes and IDs."""
    unique = dict.fromkeys(
        (title, article, year) for title, article, year, *_ in _citations(text)
    )
    return [
        dict(title=title, article=article, year=year) for title, article, year in unique
    ]


def index_pending(db, course):
    """Drain only new/changed pages. The caller owns commit and exam guard."""
    if not db.execute(
        "SELECT 1 FROM legal_pending WHERE course=? LIMIT 1", (course,)
    ).fetchone():
        return
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    pages = db.execute(
        """SELECT p.id,p.title,p.body FROM legal_pending l CROSS JOIN pages p ON p.id=l.page_id
           WHERE l.course=? AND p.course=l.course AND (
              instr(p.body,'《') OR instr(upper(p.body),'GB') OR
              instr(p.title,'《') OR instr(upper(p.title),'GB'))""",
        (course,),
    )
    for pid, heading, raw in pages:
        raw = raw or ""
        body = material_tier.public_text(raw)
        leading = len(raw) - len(raw.lstrip())
        # Some slide readers store the law title separately from the numbered
        # paragraphs. Keep coordinates in the original body, not the heading.
        prefix = (
            heading + "\n"
            if heading and _CITATION.search(heading) and heading not in body
            else ""
        )
        db.executemany(
            """INSERT OR IGNORE INTO legal_refs(course,page_id,title,article,year,start,length)
               VALUES(?,?,?,?,?,?,?)""",
            (
                (
                    course,
                    pid,
                    title,
                    article,
                    year,
                    max(1, start - len(prefix) + leading + 1),
                    length if start >= len(prefix) else 0,
                )
                for title, article, year, start, length in _citations(prefix + body)
            ),
        )
    db.execute("DELETE FROM legal_pending WHERE course=?", (course,))


def _refs(db, course, cid, *, offset=None, selection=None, grouped=False):
    # Only use the indexed legal hits. Never return answers from a held bank page.
    args = {"course": course, "cid": cid, "offset": offset, "limit": _PAGE_SIZE}
    scope = "legal_refs r"
    if cid is not None:
        scope = "concept_pages m CROSS JOIN legal_refs r ON r.page_id=m.page_id AND m.concept_id=:cid"
    condition = ""
    if selection is not None:
        args["title"], args["article"] = selection
        condition = " AND r.title=:title AND r.article=:article"
    elif offset is None and not grouped:
        condition = " AND cache.result IS NOT NULL"
    page = "LIMIT 1" if selection is not None else ""
    fields = "r.page_id,NULL total"
    if grouped:
        # Preserve every page until we know which edition carries the warning.
        # A GROUP BY with an arbitrary representative can hide a wording change.
        fields = "r.page_id,r.start,r.length"
        page = "ORDER BY r.title,r.article,r.year DESC,r.page_id"
    if offset is not None:
        fields = "min(r.page_id) page_id,count(*) OVER () total"
        page = """GROUP BY r.title,r.article,r.year
            ORDER BY cache.checked_at DESC,r.title,r.article,r.year
            LIMIT :limit OFFSET :offset"""
    rows = db.execute(
        f"""SELECT r.title,r.article,r.year,{fields},cache.result,cache.checked_at,
            CASE WHEN cache.result IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM questions q WHERE q.page_id=r.page_id AND q.course=r.course
                AND q.label='' AND q.parent IS NULL)
            THEN substr(p.body,r.start,r.length) ELSE '' END original_text
            FROM {scope} CROSS JOIN active_pages p ON p.id=r.page_id AND p.course=r.course
            LEFT JOIN legal_cache cache ON cache.course=r.course
               AND cache.title=r.title AND cache.article=r.article
            WHERE r.course=:course AND NOT EXISTS (
                SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)
                {condition} {page}
        """,
        args,
    )
    return rows


def _plain(text):
    text = legal_registry.ARTICLE.sub("", text, count=1)
    return re.sub(r"\W+", "", text)


def _record(row):
    values = {
        key: row[key] for key in ("title", "article", "year", "page_id", "checked_at")
    }
    if not row["result"]:
        return dict(values, status="unchecked")
    facts = json.loads(row["result"])
    local = row["original_text"].strip()
    old = _plain(local)
    edition = values["year"]
    if facts["status"] == "repealed":
        reason = "repealed"
    elif edition and edition < facts["published"][:4]:
        reason = "edition"
    elif (
        values["article"]
        and facts["latest_text"]
        and len(old) >= 8
        and old not in _plain(facts["latest_text"])
    ):
        # A paraphrase may differ even with the right edition. Flag for comparison
        # without representing the difference as a proven amendment.
        reason = "wording"
    else:
        reason = ""
    if reason:
        if reason != "repealed":
            facts["status"] = "updated"
        values["original_text"] = local
    return dict(values, **facts, reason=reason, stale=row["checked_at"] < time() - _DAY)


def _updates(db, course, cid, *, fill_missing=False):
    if not db.execute(
        "SELECT 1 FROM legal_cache WHERE course=? LIMIT 1", (course,)
    ).fetchone():
        return
    for row in _refs(db, course, cid):
        record = _record(row)
        if record["reason"] or (
            fill_missing
            and record["latest_text"]
            and len(_plain(row["original_text"])) < 8
        ):
            yield record


def legal_update(db, course, cid):
    """A read-only projection used on both full and metadata-only concept views."""
    return next(_updates(db, course, cid), None)


def _applicable(db, course, cid):
    if not study_settings.get(db, course)["old_syllabus"]:
        yield from _updates(db, course, cid, fill_missing=True)


def fingerprint(db, course, cid):
    """A changed or withdrawn authority invalidates older lessons and cached checks."""
    rows = [
        (
            r["page_id"],
            r["title"],
            r["article"],
            r["status"],
            r["effective_date"],
            r["latest_text"],
        )
        for r in _applicable(db, course, cid)
    ]
    return sha256(json.dumps(sorted(rows)).encode()).hexdigest() if rows else ""


INSTRUCTION = (
    " 标为 legal_update 的来源按官方核查的现行文本讲解、出题和评分，注明法名、条号及生效日。"
    "课件页码只定位历史引用，不能将新条文冒充课件原文。条号可能变动，不推断新旧对应关系。"
    "遇已废止或缺少现行正文的条款，只说明可核验状态，不按旧版设题，不补写法条。"
)


def teaching_sources(db, course, cid, sources):
    """Keep local page attribution, replacing superseded prose in model inputs only."""
    by_page = {}
    for record in _applicable(db, course, cid):
        by_page.setdefault(record["page_id"], []).append(record)
    if not by_page:
        return sources
    result = []
    for source in sources:
        updates = by_page.get(source.get("page_id", source.get("id")))
        if not updates:
            result.append(source)
            continue
        lines = []
        for update in updates:
            label = update["full_title"]
            if update["status"] == "repealed":
                lines.append(label + " 已废止。无可核验的现行正文。")
            else:
                lines.append(
                    f"{label}（{update['effective_date']} 生效）\n"
                    + (update["latest_text"] or "仅核验到现行版本，未核验条文正文。")
                )
        key = "quote" if "quote" in source else "body"
        amended = dict(source, legal_update=True)
        if any(field in source for field in ("verified", "span", "source_revision", "references")):
            # This prose comes from a registry, not a span in the cited handout.
            # Keep the old page as historical context only.
            amended.update(verified=False, span=None, source_revision="", match="unverified")
            amended.pop("references", None)
        if not any(update["latest_text"] for update in updates):
            amended["metadata_only"] = True
        amended[key] = "\n".join(dict.fromkeys(lines))
        if key == "quote" and "body" in amended:
            amended["body"] = amended[key]
        if "anchor" in amended:
            amended["anchor"] = ""
        result.append(amended)
    return sorted(result, key=lambda x: not x.get("legal_update"))


def _status(db, course, cid, offset):
    rows = list(_refs(db, course, cid, offset=offset))
    items = [_record(row) for row in rows]
    update = next((r for r in items if r.get("reason")), None)
    if not update and rows and rows[0]["total"] > len(rows):
        update = legal_update(db, course, cid)
    return dict(
        items=items,
        total=rows[0]["total"] if rows else 0,
        offset=offset,
        old_syllabus=study_settings.get(db, course)["old_syllabus"],
        legal_update=update,
    )


def _location(db, course, row, pool):
    """Resolve the stored offset, never the first occurrence of similar text."""
    from . import source_refs

    if not row["length"] or row["page_id"] in pool.pages:
        return None
    page = db.execute(
        """SELECT * FROM active_pages p WHERE p.course=? AND p.id=?
           AND NOT EXISTS (SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id)
           AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.page_id=p.id
               AND q.course=p.course AND q.label='' AND q.parent IS NULL)""",
        (course, row["page_id"]),
    ).fetchone()
    if not page:
        return None
    start = row["start"] - 1
    ref = dict(
        page_id=page["id"], file_id=page["file_id"],
        source_revision=source_refs.revision(page),
        span=dict(start=start, end=start + row["length"]),
    )
    try:
        return source_refs.resolve(db, course, ref, pool=pool)
    except ValueError:
        # Header-only, OCR and restricted references have no verified body span.
        return None


def _grouped_status(db, course, cid, offset, limit, anomalies_only):
    """Local metadata projection. Comparing editions never triggers a lookup."""
    from . import verification

    priority = {"repealed": 0, "edition": 1, "wording": 2}

    def rank(entry):
        record = entry["record"]
        return (
            priority.get(record.get("reason"), 3),
            -(record.get("checked_at") or 0),
            record["title"], record["article"], -int(record["year"] or 0), record["page_id"],
        )

    groups = {}
    for row in _refs(db, course, cid, grouped=True):
        entry = dict(record=_record(row), row=row)
        key = row["title"], row["article"]
        editions, pages = groups.setdefault(key, ({}, set()))
        pages.add(row["page_id"])
        year = row["year"]
        candidate = editions.get(year)
        entry["count"] = candidate["count"] + 1 if candidate else 1
        if not candidate or rank(entry) < rank(candidate):
            editions[year] = entry
        else:
            candidate["count"] += 1
    ordered = []
    for editions, pages in groups.values():
        entries = sorted(editions.values(), key=rank)
        ordered.append(dict(lead=entries[0], entries=entries, page_count=len(pages)))
    ordered.sort(key=lambda group: rank(group["lead"]))
    anomaly_count = sum(bool(group["lead"]["record"].get("reason")) for group in ordered)
    if anomalies_only:
        ordered = ordered[:anomaly_count]
    pool = verification.teaching_pool(db, course) if ordered else None

    def project(group):
        editions = []
        for entry in group["entries"]:
            rec = entry["record"]
            editions.append(dict(
                year=rec["year"], status=rec["status"], reason=rec.get("reason", ""),
                page_count=entry["count"], source=_location(db, course, entry["row"], pool),
            ))
        return dict(
            group["lead"]["record"], editions=editions, page_count=group["page_count"],
            source=editions[0]["source"],
        )

    items = [project(group) for group in ordered[offset : offset + limit]]
    update = None
    if anomaly_count:
        update = project(ordered[0]) if offset else items[0]
    return dict(
        grouped=True, items=items, anomaly_count=anomaly_count, offset=offset, total=len(ordered),
        has_more=offset + len(items) < len(ordered),
        old_syllabus=study_settings.get(db, course)["old_syllabus"],
        legal_update=update,
    )


def _guard(db, course, cid, action, args):
    sprint.guard(db, course, action, args)
    if cid is not None and (
        type(cid) is not int
        or not 0 < cid < 2**63
        or not db.execute(
            "SELECT 1 FROM concepts WHERE course=? AND id=? AND active", (course, cid)
        ).fetchone()
    ):
        raise LookupError("Unknown concept")


def dispatch(db, course, action, args):
    """Nothing reaches a network call until the precise preview is approved."""
    cid = args.get("concept_id")
    offset = args.get("offset", 0)
    if type(offset) is not int or not 0 <= offset < 2**63:
        raise ValueError("Expected a non-negative offset")
    grouped, anomalies = args.get("grouped", False), args.get("anomalies_only", False)
    limit = args.get("limit", _PAGE_SIZE)
    if type(grouped) is not bool or type(anomalies) is not bool:
        raise ValueError("Expected boolean citation filters")
    if (grouped or anomalies) and (type(limit) is not int or not 1 <= limit <= 50):
        raise ValueError("Invalid citation limit")

    def status(start=offset):
        if grouped or anomalies:
            return _grouped_status(db, course, cid, start, limit, anomalies)
        return _status(db, course, cid, start)

    _guard(db, course, cid, action, args)
    index_pending(db, course)
    if not db.in_transaction:
        db.execute("BEGIN")
    _guard(db, course, cid, action, args)
    if action == "legal_status":
        return status()
    if action != "legal_verify" or args.get("consent") is not True:
        raise ValueError("Review the citation and approve the online check")
    selection = args.get("title"), args.get("article", "")
    if any(not isinstance(v, str) for v in selection):
        raise ValueError("Invalid citation")
    row = next(_refs(db, course, cid, selection=selection), None)
    if not row:
        raise LookupError("Citation not found in this course")
    if (
        row["checked_at"]
        and row["checked_at"] > time() - _DAY
        and args.get("refresh") is not True
    ):
        return status()
    # Release both writer locks and read snapshots while waiting on the network.
    db.commit()
    result = legal_registry.verify(row["title"], row["article"])
    db.execute("BEGIN IMMEDIATE" if result else "BEGIN")
    _guard(db, course, cid, action, args)
    if not next(_refs(db, course, cid, selection=selection), None):
        raise LookupError("Citation changed during verification")
    if not result:
        return dict(status(), unavailable=True)
    db.execute(
        """INSERT INTO legal_cache(course,title,article,checked_at,result) VALUES(?,?,?,?,?)
           ON CONFLICT(course,title,article) DO UPDATE SET
           checked_at=excluded.checked_at,result=excluded.result""",
        (course, *selection, int(time()), json.dumps(result, ensure_ascii=False)),
    )
    return status(0)
