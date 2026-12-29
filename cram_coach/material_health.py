"""Local evidence checks. A vision draft is never a page or a question."""

from collections import defaultdict
from hashlib import sha256
import json
from pathlib import PurePosixPath
import re
from unicodedata import normalize

from . import content_hygiene, engine, ingest, material_tier, sprint, verification, vision


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS scan_drafts(
        page_id INTEGER PRIMARY KEY, digest TEXT NOT NULL,
        provider TEXT NOT NULL, text TEXT NOT NULL)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS clear_scan_draft AFTER DELETE ON pages
        BEGIN DELETE FROM scan_drafts WHERE page_id=old.id; END""")


# Only recognize explicit edition markers. "Lecture 1" and "Lecture 2"
# are separate chapters, even when they have very similar headers.
_MARK = (
    r"\(?(?:v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)*版?"
    r"|第?[\d一二三四五六七八九十]+版|20\d{2}(?:年?版)?|修订版?|新版|旧版|最终版|副本|final|copy)\)?"
)
_EDITION = re.compile(rf"^{_MARK}[ _.-]*|[ _.-]*(?:\(\d+\)|{_MARK})$")
_CLAIM = re.compile(r"^([\w ()%/-]{1,48}?)\s*(?:=|:|为|是)\s*([^=?:？]{1,120})$")
_GENERIC = re.compile(
    r"定义|考点|标题|重点|例题?|题目|题干|问题|答案|解析|注意|公式|条件|结论|"
    r"步骤|先修|前置知识|锚点|第?\d+页|anchor|title|definition|example|answer|question|page|q",
    re.I,
)
_ISSUES = {
    "scan", "conflict", "duplicate", "version", "pending_review", "unverified",
    "stale_draft", "empty", "low_density", "erratum",
}
_EMPHASIS = re.compile(r"重点|必考|必背|必会|考点|key point|must[ -]know", re.I)


def _name(value):
    return PurePosixPath((value or "").replace("\\", "/")).name


def _edition(name):
    stem = normalize("NFKC", PurePosixPath(name).stem).casefold().strip()
    while (base := _EDITION.sub("", stem)) != stem:
        stem = base
    return stem


def _compact(text):
    # Keep signs, decimal points and the case of symbols in scientific claims.
    return "".join(normalize("NFC", text or "").split()).rstrip("。；;")


def _rows(db, course, pid=None):
    # Limit heuristic text analysis per page. Use only active, public folios.
    return db.execute(
        """SELECT p.id,p.file_id,p.filename,p.num,p.ocr,
           CASE WHEN d.page_id IS NOT NULL OR ? IS NOT NULL THEN p.body
                ELSE substr(p.body,1,16384) END AS body,
           f.hash,t.tier,d.digest AS draft,d.provider AS draft_provider,d.text AS draft_text,
           s.page_id IS NOT NULL AS sealed,
           CASE WHEN d.page_id IS NOT NULL OR ? IS NOT NULL THEN (
              SELECT group_concat(digest) FROM (
                 SELECT i.digest FROM page_media m JOIN media i ON i.id=m.media_id
                 WHERE m.page_id=p.id AND i.course=p.course ORDER BY i.digest
              )) END AS images,
           instr(p.body,?)>0 AS transcribed,
           (SELECT q.stem FROM questions q WHERE q.page_id=p.id AND q.parent IS NULL
               AND q.label='' ORDER BY q.id LIMIT 1) AS first_stem,
           x.file_id IS NULL AND s.page_id IS NULL
             AND (lower(p.filename) LIKE '%.pdf' OR
                  EXISTS(SELECT 1 FROM page_media m WHERE m.page_id=p.id))
             AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.page_id=p.id
                 AND (q.answer!='' OR q.analysis!='')) AS image_allowed
        FROM active_pages p LEFT JOIN files f ON f.id=p.file_id AND f.course=p.course
        LEFT JOIN file_tiers t ON t.file_id=p.file_id AND t.course=p.course
        LEFT JOIN scan_drafts d ON d.page_id=p.id
        LEFT JOIN text_only x ON x.file_id=p.file_id
        LEFT JOIN paper_sealed s ON s.page_id=p.id
        WHERE p.course=?"""
        + (" AND p.id=?" if pid is not None else "")
        + " ORDER BY p.id",
        (pid, pid, ingest.OCR_LABEL, course) + ((pid,) if pid is not None else ()),
    )


def _digest(*parts):
    return sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()


def _source(row):
    # No database IDs here. A course restore may legitimately remap every ID.
    return _digest(row["hash"], row["num"], row["body"], row["images"])


def _current_draft(row):
    return bool(
        row["draft"] and row["draft"].startswith(_source(row) + ":")
        and re.fullmatch(r"[\da-f]{64}:[\da-f]{64}", row["draft"])
    )


def _page(row):
    name = _name(row["filename"])
    current = _current_draft(row)
    state = content_hygiene.page_state(
        row["body"], ocr=row["ocr"], sealed=row["sealed"], pending=current or row["transcribed"]
    )
    scan = state in ("scan", "pending_review")
    flags = ["scan", "unverified"] if scan else []
    if state == "pending_review":
        flags.append("pending_review")
    if state == "empty":
        flags.extend(["empty", "unverified"])
    if row["draft"] and not current:
        flags.append("stale_draft")
    return dict(
        page_id=row["id"],
        file_id=row["file_id"],
        filename=name,
        num=row["num"],
        tier=row["tier"],
        page_state=state,
        flags=flags,
        emphasized=False,
        can_transcribe=scan and bool(row["image_allowed"]),
    )


def _claims(body):
    """Compare explicit key/value statements only. Never return their values."""
    for line in body.splitlines():
        line = normalize("NFC", line.strip(" \t#*。"))
        if match := _CLAIM.fullmatch(line):
            key, value = map(_compact, match.groups())
            if key and value and not _GENERIC.fullmatch(key):
                yield key, value


def _sources(db, course, assertions):
    files, pages = {}, {}
    editions = defaultdict(list)
    fingerprints, lengths = {}, defaultdict(int)
    for row in _rows(db, course):
        page = _page(row)
        pid, fid = page["page_id"], page["file_id"]
        pages[pid] = page
        if fid not in files:
            name = page["filename"]
            files[fid] = dict(
                file_id=fid,
                filename=name,
                pages=0,
                scan_pages=0,
                duplicate_copies=0,
                duplicate_names=[],
                related_file_ids=[],
            )
            if key := _edition(name):
                editions["name", key].append(fid)
        source = files[fid]
        source["pages"] += 1
        source["scan_pages"] += int("scan" in page["flags"])
        if page["page_state"] not in ("text", "low_density"):
            continue
        body = material_tier.public_text(row["body"])
        text = _compact(body)
        if text:
            lengths[fid] += len(text)
            fingerprints.setdefault(fid, sha256()).update((text + "\0").encode())
        # Exercise givens may intentionally vary between problems.
        if row["first_stem"]:
            body = body.partition(row["first_stem"])[0]
        page["emphasized"] = bool(_EMPHASIS.search(body))
        for key, value in _claims(body):
            assertions["claim", key].append((pid, value))
    for fid, digest in fingerprints.items():
        if lengths[fid] >= 40:
            editions["text", digest.digest()].append(fid)
    for group in editions.values():
        if len(group) > 1:
            for fid in group:
                others = files[fid]["related_file_ids"]
                others.extend(x for x in group[:9] if x != fid and x not in others)
    seen = set()
    for fid, path in db.execute(
        """SELECT b.file_id,b.path FROM bindings b JOIN source_roots r ON r.id=b.root_id
        WHERE r.course=? ORDER BY b.file_id,b.rowid""",
        (course,),
    ):
        if fid not in files:
            continue
        if fid in seen:
            files[fid]["duplicate_copies"] += 1
            names = files[fid]["duplicate_names"]
            if len(names) < 8:
                names.append(_name(path))
        seen.add(fid)
    for file in files.values():
        file["text_page_ratio"] = round(1 - file["scan_pages"] / file["pages"], 4)
        file["low_text_pdf"] = (
            file["filename"].lower().endswith(".pdf")
            and file["scan_pages"] * 2 >= file["pages"]
        )
    for page in pages.values():
        file = files[page["file_id"]]
        if file["duplicate_copies"]:
            page["flags"].append("duplicate")
        if file["related_file_ids"]:
            page["flags"].append("version")
    return files, pages


def _audit(db, course, concept_id=None):
    assertions, originals = defaultdict(list), set()
    files, pages = _sources(db, course, assertions)
    for question in db.execute(
        """SELECT page_id,concept_id,stem,options,answer,label FROM active_questions
           WHERE course=? AND label='' AND parent IS NULL AND trim(stem)!='' ORDER BY id""",
        (course,),
    ):
        pid = question["page_id"]
        key = verification.fingerprint(question["stem"])
        answer = engine.reference(question)[0].strip()
        if answer:
            values = assertions["answer", key]
            values.append((pid, (question["options"], normalize("NFC", answer))))
            calc = engine.arithmetic(question["stem"])
            if calc and not engine.matches(answer, calc[1]):
                values.append((pid, (question["options"], calc[1])))
        elif "unverified" not in pages[pid]["flags"]:
            pages[pid]["flags"].append("unverified")
        if concept_id and question["concept_id"] in (None, concept_id):
            originals.add((pid, key))
    conflicts = 0
    for (kind, _), values in assertions.items():
        if len({v for _, v in values}) < 2:
            continue
        conflicts += 1
        ids = list(dict.fromkeys(pid for pid, _ in values))
        related = ids[:9]
        for pid in ids:
            page = pages[pid]
            if "conflict" not in page["flags"]:
                page["flags"].append("conflict")
            peers = page.setdefault("conflicts", {}).setdefault(kind, [])
            for other in related:
                if other != pid and other not in peers and len(peers) < 8:
                    peers.append(other)
    counts = dict(
        files=len(files),
        pages=len(pages),
        conflicts=conflicts,
        scan_pages=sum(f["scan_pages"] for f in files.values()),
        low_text_pdfs=sum(f["low_text_pdf"] for f in files.values()),
        duplicate_copies=sum(f["duplicate_copies"] for f in files.values()),
        version_files=sum(bool(f["related_file_ids"]) for f in files.values()),
        pending_review=sum("pending_review" in p["flags"] for p in pages.values()),
        unverified_pages=sum("unverified" in p["flags"] for p in pages.values()),
        readable_pages=sum(p["page_state"] in ("text", "low_density") for p in pages.values()),
        empty_pages=sum(p["page_state"] == "empty" for p in pages.values()),
        low_density_pages=sum(p["page_state"] == "low_density" for p in pages.values()),
        stale_drafts=sum("stale_draft" in p["flags"] for p in pages.values()),
    )
    return counts, pages, files, originals


def summary(db, course):
    """Inspect one read snapshot without reopening source files or calling a model."""
    if db.in_transaction:
        return _audit(db, course)[0]
    with db:
        db.execute("BEGIN")
        return _audit(db, course)[0]


def _evidence(pages, node, originals):
    questions = len({key for pid, key in originals if pid in pages})
    high = {p["file_id"] for p in pages.values() if p["tier"] == "T0"}
    reasons = []
    if questions:
        reasons.append(f"关联 {questions} 道去重原题")
    if high:
        reasons.append(f"来自 {len(high)} 份 T0 重点资料")
    if marked := sum(p["emphasized"] for p in pages.values()):
        reasons.append(f"{marked} 页资料提到考点或重点")
    if node["stars"]:
        reasons.append(f"当前重要度为 {node['stars']} 星，供排课参考")
    warnings = sorted({flag for p in pages.values() for flag in p["flags"]})
    if not pages:
        warnings.append("unverified")
    return dict(
        id=node["id"],
        stars=node["stars"],
        source_count=len(pages),
        questions=questions,
        reasons=reasons,
        warnings=warnings,
    )


def report(db, course, args):
    offset, limit = args.get("offset", 0), args.get("limit", 50)
    issue, cid = args.get("issue"), args.get("concept_id")
    if (
        type(offset) is not int
        or offset < 0
        or type(limit) is not int
        or not 1 <= limit <= 200
    ):
        raise ValueError("Invalid page range")
    if issue is not None and (not isinstance(issue, str) or issue not in _ISSUES):
        raise ValueError("Unknown material issue")
    if not db.in_transaction:
        db.execute("BEGIN")
    sprint.guard(db, course, "material_health", args)
    if cid is not None:
        node = db.execute(
            "SELECT id,stars FROM concepts WHERE course=? AND id=? AND active",
            (course, vision._id(cid)),
        ).fetchone()
        if not node:
            raise LookupError("Unknown concept")
    counts, pages, files, originals = _audit(db, course, cid)
    concept = None
    if cid is not None:
        ids = db.execute(
            "SELECT page_id FROM concept_pages WHERE concept_id=? ORDER BY position,page_id",
            (cid,),
        )
        pages = {pid: pages[pid] for (pid,) in ids if pid in pages}
        concept = _evidence(pages, node, originals)
    from .course_package import erratum_candidates

    matches = [p for p in pages.values() if not issue or issue in p["flags"] or issue == p["page_state"]]
    targets = pages if issue == "erratum" else [p["page_id"] for p in matches[offset : offset + limit]]
    if targets:
        for question in erratum_candidates(db, course, targets):
            page = pages[question["page_id"]]
            page.setdefault("errata", []).append(dict(
                question_id=question["id"], stem=question["stem"][:240]
            ))
    if issue == "erratum":
        matches = [p for p in pages.values() if p.get("errata")]
    selection = matches[offset : offset + limit]
    return dict(
        summary=counts,
        concept=concept,
        pages=selection,
        files=[files[fid] for fid in dict.fromkeys(p["file_id"] for p in selection)],
        total=len(matches),
        offset=offset,
        has_more=offset + limit < len(matches),
    )


def can_transcribe(db, course, pid):
    row = _rows(db, course, pid).fetchone()
    return bool(row and _page(row)["can_transcribe"])


def _scan(db, course, pid, args):
    sprint.guard(db, course, "scan_transcribe", args)
    row = _rows(db, course, pid).fetchone()
    if not row or not _page(row)["can_transcribe"]:
        raise LookupError("Unknown or restricted scan")
    return row


def _draft(row, provider, text, revision):
    return dict(
        id=row["id"],
        num=row["num"],
        filename=_name(row["filename"]),
        status="pending_review",
        draft_revision=revision,
        verified=False,
        label=ingest.OCR_LABEL,
        provider=provider,
        text=text,
        warning="请对照原页核对，转写草稿未加入讲义、题库或卡片。",
    )


def _review(db, course, row, draft, args, cancel):
    """A correction contributes public text only, never an automatic answer key."""
    pid, revision = row["id"], args.get("draft_revision")
    if not draft or revision != draft["draft_revision"]:
        raise ValueError("Scan draft changed")
    confirm = args["review"] == "confirm"
    text = ""
    if confirm:
        value = args.get("text", draft["text"])
        if not isinstance(value, str) or "\0" in value or len(value) > 100_000:
            raise ValueError("Invalid transcript")
        text, _ = ingest.transcript(value)
        if content_hygiene.empty_page(content_hygiene.clean(text)) or ingest.OCR_LABEL in text:
            raise ValueError("Invalid transcript")
    db.commit()
    db.execute("BEGIN IMMEDIATE")
    current = _scan(db, course, pid, args)
    if current != row:
        raise ValueError("Page changed")
    db.execute("DELETE FROM scan_drafts WHERE page_id=?", (pid,))
    if confirm or row["transcribed"]:
        # Legacy page_recognize appended its draft behind a visible delimiter.
        # Keep the original text layer, even when the new transcript is rejected.
        original = (row["body"] or "").partition(ingest.OCR_LABEL)[0].rstrip()
        body = "\n".join(filter(None, (original, text if text != original else "")))
        db.execute(
            "UPDATE pages SET body=?,ocr=? WHERE id=? AND course=?",
            (body, int(not confirm), pid, course),
        )
        db.execute("DELETE FROM page_maps WHERE page_id=?", (pid,))
    if cancel.is_set():
        db.rollback()
        return dict(error="Cancelled")
    return dict(
        id=pid, num=row["num"], filename=_name(row["filename"]),
        provider=draft["provider"], text=text, draft_revision=revision,
        status="confirmed" if confirm else "rejected", verified=confirm,
    )


def transcribe(db, data, course, args, cancel):
    """Explicit single-page request. Recheck the source after unlocked model I/O."""
    pid = vision._id(args.get("id"))
    review = args.get("review", "read")
    if review not in ("read", "retry", "confirm", "reject"):
        raise ValueError("Invalid scan review action")
    if type(args.get("offline", False)) is not bool:
        raise ValueError("Expected boolean offline")
    db.execute("BEGIN")
    row = _scan(db, course, pid, args)
    if cancel.is_set():
        return dict(error="Cancelled")
    image = vision._page_image(db, data, course, pid, None)
    if not image:
        return vision._unavailable("image_unavailable")
    fingerprint = vision.image_digest(image)
    digest = _source(row) + ":" + fingerprint
    cached = db.execute(
        """SELECT provider,text FROM scan_drafts
           WHERE page_id=? AND digest IN (?,?)""",
        (pid, digest, fingerprint),
    ).fetchone()
    if not cached and row["transcribed"] and not row["draft"]:
        cached = db.execute(
            "SELECT provider,text FROM transcriptions WHERE page_id=? AND digest=?",
            (pid, fingerprint),
        ).fetchone()
    draft = _draft(row, *cached, _digest(digest, *cached)) if cached else None
    if review in ("confirm", "reject"):
        return _review(db, course, row, draft, args, cancel)
    if draft and review == "read":
        if row["draft"] == fingerprint:
            # An image-only digest from older versions was verified against
            # the real image above. Bind it to the full current source now.
            db.execute(
                "UPDATE scan_drafts SET digest=? WHERE page_id=? AND digest=?",
                (digest, pid, fingerprint),
            )
        return draft
    if not vision.scan_enabled(data, dict(args, recognize_scans=True)):
        return vision._unavailable()
    db.commit()
    result = vision._transcribe(
        data, "page_recognize", image, cancel, bypass_cache=review == "retry"
    )
    if cancel.is_set():
        return dict(error="Cancelled")
    if not result.get("text"):
        return result
    text, _ = ingest.transcript(result["text"])
    if content_hygiene.empty_page(content_hygiene.clean(text)):
        return vision._unavailable("invalid_vision_result")
    db.execute("BEGIN IMMEDIATE")
    current = _scan(db, course, pid, args)
    if current != row:
        raise ValueError("Page changed")
    db.execute(
        """INSERT INTO scan_drafts(page_id,digest,provider,text) VALUES(?,?,?,?)
           ON CONFLICT(page_id) DO UPDATE SET digest=excluded.digest,
             provider=excluded.provider,text=excluded.text""",
        (pid, digest, result["provider"], text),
    )
    if cancel.is_set():
        db.rollback()
        return dict(error="Cancelled")
    return _draft(row, result["provider"], text, _digest(digest, result["provider"], text))
