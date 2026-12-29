"""Share a curriculum without cloning a library or replacing learner history.

All public fields are projected explicitly. Opaque local bindings survive a course
rename and snapshot ID remapping. They are never interpreted as SQL or paths.
"""

from collections import defaultdict
from contextlib import closing
from datetime import datetime
from graphlib import TopologicalSorter
from hashlib import sha256
from io import BytesIO
import json
import os
import re
import secrets
import sqlite3
import stat
from zipfile import BadZipFile, ZipFile, ZIP_DEFLATED, ZIP_STORED
import zlib

from . import course_lifecycle, db as storage, engine, ingest, mastery
from . import material_tier, outline, sprint, srs

MAX_BYTES = 64 * 1024**2
FORMAT = "naiwa-course"
VERSION = 1
PUBLIC = {"structure.json", "verification.json"}
ENTITIES = ("concept", "file", "page", "question")
CARD_KINDS = (
    "lesson_core",
    "lesson_pitfall",
    "question",
    "reasoning",
    "transfer",
    "check",
)


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS package_sources(
        course TEXT PRIMARY KEY, package_id TEXT NOT NULL,
        revision TEXT NOT NULL, version_notes TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS package_links(
        course TEXT NOT NULL, token TEXT NOT NULL, concept_id INTEGER, file_id INTEGER,
        page_id INTEGER, question_id INTEGER, PRIMARY KEY(course,token),
        UNIQUE(concept_id), UNIQUE(file_id), UNIQUE(page_id), UNIQUE(question_id),
        CHECK((concept_id IS NOT NULL)+(file_id IS NOT NULL)+
              (page_id IS NOT NULL)+(question_id IS NOT NULL)=1))""")
    db.execute("""CREATE TABLE IF NOT EXISTS package_errata(
        question_id INTEGER PRIMARY KEY, course TEXT NOT NULL, version_notes TEXT NOT NULL,
        local_override INTEGER NOT NULL CHECK(local_override IN (0,1)))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_package_erratum AFTER DELETE ON questions
                  BEGIN DELETE FROM package_errata WHERE question_id=old.id; END""")
    # A deleted rowid can be reused. Never apply a later upstream correction to
    # the new occupant of that rowid.
    for kind in ENTITIES:
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS forget_package_{kind}
            AFTER DELETE ON {kind}s BEGIN
                DELETE FROM package_links WHERE {kind}_id=old.id;
            END""")


def _json(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
        allow_nan=False,
    ).encode()


def _text(value, size=100_000, *, empty=True):
    if (
        not isinstance(value, str)
        or len(value) > size
        or "\0" in value
        or (not empty and not value.strip())
    ):
        raise ValueError("Invalid package text")
    return value


def _number(value, low=0, high=2**63 - 1):
    if type(value) is not int or not low <= value <= high:
        raise ValueError("Invalid package number")
    return value


def _token(value):
    if not isinstance(value, str) or not re.fullmatch("[a-f0-9]{32}", value):
        raise ValueError("Invalid package identity")
    return value


def _records(items):
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        raise ValueError("Expected a list of records")
    return items


def _bindings(db, course):
    refs = {kind: {} for kind in ENTITIES}
    for row in db.execute("SELECT * FROM package_links WHERE course=?", (course,)):
        for kind in ENTITIES:
            if (rid := row[kind + "_id"]) is not None:
                refs[kind][rid] = _token(row["token"])
    return refs


def _bind(db, course, kind, key, rid):
    db.execute(
        f"INSERT INTO package_links(course,token,{kind}_id) VALUES(?,?,?)",
        (course, key, rid),
    )


# Keep arbitrary local paths, credential lines and pasted provider tokens out
# even when they occur in a chapter label, citation, answer or release note.
_SENSITIVE = re.compile(
    r"(?i)[a-z]:[\\/]|\\\\|file:/|(?<!:)//|(?<![a-z0-9/])/(?![ /])[\w.~-]+"
    r"|(?:api[_ -]?key|access[_ -]?token|密钥|password|authorization)\s*['\"]?\s*[:=：]"
    r"|bearer\s+\S+|(?:sk-|gsk_|AIza|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{6,}"
)


def _redactor(data):
    conf = storage.config(data)
    keys = [conf.get(k, {}).get("api_key") for k in ("web", "providers")]
    keys.append(conf.get("web", {}).get("anthropic_api_key"))
    for prefix in ("NAIWA_COACH_", "CRAM_COACH_"):
        keys.extend(os.getenv(prefix + key) for key in ("API_KEY", "ANTHROPIC_API_KEY"))
    keys = [k for k in keys if isinstance(k, str) and k]

    def clean(value):
        value = _text(value or "")
        if _SENSITIVE.search(value) or any(key in value for key in keys):
            return "[已隐藏]"
        return value

    return clean


def erratum_candidates(db, course, page_ids, qid=None):
    """Read and submit use the same exposure rule. Listing never exposes a new exercise."""
    from .verification import fingerprint

    seen = {row[0] for row in db.execute(
        "SELECT fingerprint FROM question_views WHERE course=?", (course,)
    )}
    for row in db.execute(
        """SELECT q.id, q.page_id, q.stem, q.options, s.page_id IS NOT NULL AS sealed,
                EXISTS(SELECT 1 FROM attempts WHERE course=q.course AND qid=q.id) OR
                EXISTS(SELECT 1 FROM paper_reveals WHERE question_id=q.id) AS released
           FROM active_questions q LEFT JOIN paper_sealed s ON s.page_id=q.page_id
           WHERE q.course=? AND (? IS NULL OR q.id=?)
             AND q.page_id IN (SELECT value FROM json_each(?)) AND q.parent IS NULL AND q.label=''
             AND coalesce(s.hidden,0)=0
             AND NOT EXISTS(SELECT 1 FROM transcriptions t WHERE t.page_id=q.page_id)
             AND NOT EXISTS(SELECT 1 FROM verification_trials t WHERE t.course=q.course
                            AND t.question_id=q.id AND t.outcome IS NULL)
           ORDER BY q.id""",
        (course, qid, qid, json.dumps(list(page_ids))),
    ):
        if row["released"] or (not row["sealed"] and fingerprint(row["stem"]) in seen):
            yield row


def correct(db, course, args):
    """Publish a checked key without altering attempts, reviews or exposure."""
    qid = _number(args.get("question_id"), 1)
    pid = _number(args.get("page_id"), 1)
    answer = _text(args.get("answer"), 12_000, empty=False).strip()
    analysis = _text(args.get("analysis"), 12_000)
    notes = _text(args.get("version_notes"), 2000, empty=False).strip()
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "course_erratum", args)
    row = next(erratum_candidates(db, course, [pid], qid), None)
    if row is None:
        raise LookupError("Exercise unavailable")
    arithmetic = None if row["options"] else engine.arithmetic(row["stem"])
    if arithmetic and not engine.matches(answer, arithmetic[1]):
        raise ValueError("Check the arithmetic result")
    db.execute(
        "UPDATE questions SET answer=?,analysis=? WHERE course=? AND id=?",
        (answer, analysis, course, qid),
    )
    db.execute(
        """INSERT INTO package_errata(question_id,course,version_notes,local_override)
           VALUES(?,?,?,1) ON CONFLICT(question_id) DO UPDATE SET
           version_notes=excluded.version_notes, local_override=1""",
        (qid, course, notes),
    )
    return dict(ok=True, question_id=qid, page_id=pid, version_notes=notes)


def _file_key(package_id, digest):
    # Recognize an identical local original without shipping its source hash.
    if isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest):
        return sha256(f"{package_id}:file:{digest}".encode()).hexdigest()[:32]


def _project(db, course, clean, notes, package_id):
    from .verification import knowledge_type

    known = _bindings(db, course)
    shared = {kind: {} for kind in ENTITIES}

    def key(kind, rid, suggested=None):
        if rid not in known[kind]:
            known[kind][rid] = suggested or secrets.token_hex(16)
            _bind(db, course, kind, known[kind][rid], rid)
        shared[kind][rid] = known[kind][rid]
        return known[kind][rid]

    sources = []
    # Only positions and public labels travel. Raw documents, screenshots,
    # clipboard captures, unpublished transcripts and private labels stay here.
    for p in db.execute(
        """SELECT p.id,p.file_id,p.filename,p.num,p.title,p.anchor,f.path,f.root,f.hash,
            coalesce(t.tier,'T2') tier, s.page_id IS NOT NULL sealed
        FROM active_pages p LEFT JOIN files f ON f.id=p.file_id AND f.course=p.course
        LEFT JOIN file_tiers t ON t.file_id=f.id AND t.course=p.course
        LEFT JOIN paper_sealed s ON s.page_id=p.id
        WHERE p.course=? AND (s.page_id IS NULL OR NOT s.hidden)
          AND (p.file_id IS NULL OR f.id IS NOT NULL)
          AND coalesce(f.hash,'') NOT LIKE 'capture:%'
          AND NOT EXISTS (SELECT 1 FROM transcriptions x WHERE x.page_id=p.id)
        ORDER BY p.id""",
        (course,),
    ):
        if material_tier.layer(p["path"] or "", p["root"]) == "ignore":
            continue
        pid = key("page", p["id"])
        fid = (
            key("file", p["file_id"], _file_key(package_id, p["hash"]))
            if p["file_id"] is not None
            else sha256(("source:" + pid).encode()).hexdigest()[:32]
        )
        filename = re.split(r"[/\\]", p["filename"] or "")[-1] or "course.md"
        sources.append(
            dict(
                key=pid,
                file=fid,
                filename=clean(filename),
                page=p["num"] or 1,
                tier=p["tier"],
                title=clean(p["title"]),
                anchor=clean(p["anchor"]),
                sealed=bool(p["sealed"]),
            )
        )
    links, owners = defaultdict(list), defaultdict(set)
    for cid, pid in db.execute(
        """SELECT c.id,m.page_id FROM concepts c JOIN concept_pages m ON m.concept_id=c.id
           WHERE c.course=? AND c.active ORDER BY c.id,m.position,m.page_id""",
        (course,),
    ):
        if pid in shared["page"]:
            links[cid].append(shared["page"][pid])
            owners[pid].add(cid)
    concepts = []
    for c in db.execute(
        """SELECT id,chapter,section,title,stars,prereqs FROM concepts
           WHERE course=? AND active ORDER BY id""",
        (course,),
    ):
        if c["id"] not in links:
            continue
        concepts.append(
            dict(
                key=key("concept", c["id"]),
                chapter=clean(c["chapter"]),
                section=clean(c["section"]),
                title=clean(c["title"]),
                stars=c["stars"] or 1,
                prereqs=[
                    key("concept", i) for i in json.loads(c["prereqs"]) if i in links
                ],
                sources=links[c["id"]],
            )
        )
    questions, corrections = [], []
    examples = {}
    for q in db.execute(
        """SELECT q.id,q.concept_id,q.page_id,q.stem,q.options,q.answer,q.analysis,e.version_notes
           FROM active_questions q LEFT JOIN package_errata e
           ON e.question_id=q.id AND e.course=q.course
           WHERE q.course=? AND q.parent IS NULL AND q.label='' AND trim(q.stem)!='' ORDER BY q.id""",
        (course,),
    ):
        pid = shared["page"].get(q["page_id"])
        if not pid:
            continue
        qid = key("question", q["id"])
        cid = q["concept_id"]
        answer = clean(q["answer"])
        if answer == "[已隐藏]":
            answer = ""
        linked = owners[q["page_id"]]
        concept = shared["concept"].get(cid) if cid in linked else None
        if answer:
            for owner in [cid] if concept else linked:
                examples.setdefault(shared["concept"][owner], q["stem"])
        questions.append(
            dict(
                key=qid,
                source=pid,
                concept=concept,
                stem=clean(q["stem"]),
                options=clean(q["options"]),
                kind="choice"
                if q["options"]
                else "arithmetic"
                if engine.arithmetic(q["stem"])
                else "short",
            )
        )
        erratum = clean(q["version_notes"]) if answer else ""
        corrections.append(
            dict(
                question=qid,
                source=pid,
                answer=answer,
                analysis=clean(q["analysis"]),
                status="corrected"
                if erratum
                else "reference"
                if answer
                else "unverified",
                version_notes=erratum,
            )
        )
    for c in concepts:
        c["knowledge_type"] = knowledge_type(c["title"], examples.get(c["key"], ""))
    return {
        "structure.json": dict(concepts=concepts, questions=questions),
        "verification.json": dict(
            sources=sources, corrections=corrections, version_notes=notes
        ),
    }, shared


def _private(db, course, shared, clean):
    concepts, questions = shared["concept"], shared["question"]
    progress, attempts, cards, reviews = [], [], [], []
    for c in db.execute(
        """SELECT id,assessment,assessed,mastery,mastery_level,lesson_passed,evergreen
           FROM concepts WHERE course=? ORDER BY id""",
        (course,),
    ):
        if c["id"] in concepts:
            item = dict(c)
            item["concept"] = concepts[item.pop("id")]
            progress.append(item)
    attempt_ids = set()
    for a in db.execute(
        """SELECT id,qid,response,score,mistake_tag,feedback,uncertain,assisted
           FROM attempts WHERE course=? ORDER BY id""",
        (course,),
    ):
        if a["qid"] in questions:
            item = dict(a)
            item["question"] = questions[item.pop("qid")]
            item["response"] = clean(item["response"])
            item["feedback"] = clean(item["feedback"] or "[]")
            if item["feedback"] == "[已隐藏]":
                item["feedback"] = "[]"
            attempts.append(item)
            attempt_ids.add(a["id"])
    card_ids = set()
    for c in db.execute(
        """SELECT id,concept_id,question_id,card_type,front,back,source_ref,
                  fsrs_state_json,due_at,reps,lapses,created_at,evergreen
           FROM available_cards WHERE course=? ORDER BY id""",
        (course,),
    ):
        if (
            c["card_type"] not in CARD_KINDS
            or (c["concept_id"] is not None and c["concept_id"] not in concepts)
            or (c["question_id"] is not None and c["question_id"] not in questions)
        ):
            continue
        item = dict(c)
        item["question"] = questions.get(item.pop("question_id"))
        item["concept"] = concepts.get(item.pop("concept_id"))
        for field in ("front", "back", "source_ref"):
            item[field] = clean(item[field])
        cards.append(item)
        card_ids.add(c["id"])
    for r in db.execute(
        """SELECT r.id,r.card_id,r.rating,r.state,r.review_time_ms,r.duration_ms,r.timezone,
                  r.day_start,r.mastery_level,r.mistake_tag,r.note,r.flagged,r.attempt_id,
                  r.confidence,r.calibration_gap
           FROM review_logs r JOIN srs_cards c ON c.id=r.card_id WHERE c.course=? ORDER BY r.id""",
        (course,),
    ):
        if r["card_id"] in card_ids:
            item = dict(r, note=clean(r["note"]))
            if item["attempt_id"] not in attempt_ids:
                item["attempt_id"] = None
            reviews.append(item)
    # Restore learner-owned evidence only on a new library. Never export a
    # live trial token or make an already issued question new on another PC.
    from . import learning_evidence

    current = learning_evidence.states(db, course)
    trials = {cid: aid for cid, aid in db.execute(
        """SELECT concept_id,attempt_id FROM verification_trials
           WHERE course=? AND outcome='passed' AND NOT blind ORDER BY rowid""", (course,)
    )}
    states = [
        dict(
            concept=concepts[cid],
            proof=trials.get(cid) if current[cid]["verified_mastery"] and trials.get(cid) in attempt_ids else None,
            verified_at=when,
            verified_via=via,
            reason=reason,
            due_at=due,
            failures=failures,
        )
        for cid, when, via, reason, due, failures in db.execute(
            """SELECT concept_id,verified_at,verified_via,reason,due_at,failures
               FROM learning_state WHERE course=? ORDER BY concept_id""",
            (course,),
        )
        if cid in concepts and (when or reason)
    ]
    review_ids = {r["id"] for r in reviews}
    causes = [
        dict(
            concept=concepts[cid],
            tag=tag,
            origin=origin,
            corrected=corrected,
            occurred_at=when,
            attempt_id=aid if aid in attempt_ids else None,
            review_log_id=rid if rid in review_ids else None,
        )
        for cid, tag, origin, corrected, when, aid, rid in db.execute(
            """SELECT concept_id,tag,origin,corrected,occurred_at,attempt_id,review_log_id
               FROM error_causes WHERE course=? AND tag!='' ORDER BY id""",
            (course,),
        )
        if cid in concepts
    ]
    seen = [
        r[0]
        for r in db.execute(
            """SELECT fingerprint FROM question_views WHERE course=?
           UNION SELECT fingerprint FROM verification_trials WHERE course=?""",
            (course, course),
        )
    ]
    return dict(
        progress=progress,
        attempts=attempts,
        cards=cards,
        reviews=reviews,
        states=states,
        causes=causes,
        seen=seen,
    )


def _revision(layers):
    return sha256(_json({k: layers[k] for k in PUBLIC})).hexdigest()


def _save_source(db, course, package_id, revision, notes):
    db.execute(
        """INSERT INTO package_sources VALUES(?,?,?,?)
           ON CONFLICT(course) DO UPDATE SET revision=excluded.revision,
               version_notes=excluded.version_notes""",
        (course, package_id, revision, notes),
    )


def export_course(data, course, *, include_private=False, version_notes=""):
    """The default archive never reads personal study tables."""
    course_lifecycle.validate_name(course)
    if type(include_private) is not bool:
        raise ValueError("Expected include_private boolean")
    clean = _redactor(data)
    notes = clean(_text(version_notes, 2000))
    with closing(storage.connect(data)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        sprint.guard(db, course, "snapshot", {})
        settings = db.execute(
            "SELECT template,status FROM courses WHERE name=?", (course,)
        ).fetchone()
        if not settings:
            raise LookupError("Unknown course")
        # Some older imports create the outline lazily on the first catalog read.
        if settings["status"] == "active":
            outline.index(db, course)
        previous = db.execute(
            "SELECT * FROM package_sources WHERE course=?", (course,)
        ).fetchone()
        package_id = (
            _token(previous["package_id"]) if previous else secrets.token_hex(16)
        )
        if previous and not notes:
            notes = clean(previous["version_notes"])
        layers, shared = _project(db, course, clean, notes, package_id)
        layers["structure.json"]["template"] = settings["template"]
        _public_fields(layers)
        if include_private:
            layers["private.json"] = _private(db, course, shared, clean)
        payload = {name: _json(layer) for name, layer in layers.items()}
        digests = {name: sha256(raw).hexdigest() for name, raw in payload.items()}
        revision = _revision(digests)
        payload["manifest.json"] = _json(
            dict(
                format=FORMAT,
                version=VERSION,
                package_id=package_id,
                course=clean(course),
                revision=revision,
                layers=digests,
            )
        )
        if sum(map(len, payload.values())) > MAX_BYTES:
            raise ValueError("Course package too large")
        _save_source(db, course, package_id, revision, notes)
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED, compresslevel=3) as archive:
        for name, raw in payload.items():
            archive.writestr(name, raw)
    if output.tell() > MAX_BYTES:
        raise ValueError("Course package too large")
    return output.getvalue()


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate package field")
    return obj


def _unpack(raw):
    # Strict member names and bounded expansion. No archive-provided paths,
    # SQLite databases, plugin code or bindings ever reach the filesystem.
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_BYTES:
        raise ValueError("Invalid course package size")
    with ZipFile(BytesIO(raw)) as archive:
        names = set(archive.namelist())
        if (
            len(archive.infolist()) != len(names)
            or names - {"manifest.json", "private.json"} != PUBLIC
            or archive.getinfo("manifest.json").file_size > 65536
            or sum(m.file_size for m in archive.infolist()) > MAX_BYTES
            or any(
                m.orig_filename != m.filename
                or stat.S_ISLNK(m.external_attr >> 16)
                or m.compress_type not in (ZIP_DEFLATED, ZIP_STORED)
                or m.flag_bits & 1
                for m in archive.infolist()
            )
        ):
            raise ValueError("Invalid course package members")
        manifest = json.loads(archive.read("manifest.json"), object_pairs_hook=_unique)
        layers = manifest["layers"]
        if (
            manifest["format"] != FORMAT
            or _number(manifest["version"]) != VERSION
            or not isinstance(layers, dict)
            or set(layers) != names - {"manifest.json"}
            or manifest["revision"] != _revision(layers)
        ):
            raise ValueError("Unknown course package or revision")
        _token(manifest["package_id"])
        course_lifecycle.validate_name(manifest["course"])
        values = {}
        for name, digest in layers.items():
            data = archive.read(name)
            if sha256(data).hexdigest() != digest:
                raise ValueError("Course package checksum mismatch")
            values[name] = json.loads(data, object_pairs_hook=_unique)
        return manifest, values


def _by_key(records, field="key"):
    rows = {}
    for row in _records(records):
        key = _token(row[field])
        if key in rows:
            raise ValueError("Duplicate package identity")
        rows[key] = row
    return rows


def _public_fields(values):
    from .verification import STRATEGIES

    structure = values["structure.json"]
    if structure["template"] not in ("domain_anchor", "stem_formula", "cybersec_ops"):
        raise ValueError("Unknown curriculum template")
    verification = values["verification.json"]
    sources = _by_key(verification["sources"])
    concepts = _by_key(structure["concepts"])
    questions = _by_key(structure["questions"])
    corrections = _by_key(verification["corrections"], "question")
    notes = _text(verification["version_notes"], 2000)
    if questions.keys() != corrections.keys():
        raise ValueError("Missing question reference")
    files = {}
    for p in sources.values():
        name = _text(p["filename"], 1024, empty=False)
        file = _token(p["file"])
        info = (name, p["tier"])
        if (
            name in (".", "..")
            or re.search(r"[\\/:]", name)
            or not name.isprintable()
            or type(p["sealed"]) is not bool
            or p["tier"] not in material_tier.TIERS
            or files.setdefault(file, info) != info
        ):
            raise ValueError("Invalid course source")
        _number(p["page"], 1)
        _text(p["title"])
        _text(p["anchor"])
    graph, coverage = {}, {}
    for key, c in concepts.items():
        for field in ("chapter", "title", "section", "knowledge_type"):
            _text(c[field], empty=field == "section")
        if c["knowledge_type"] not in STRATEGIES:
            raise ValueError("Invalid knowledge type")
        _number(c["stars"], 1, 3)
        for name, allowed in (("prereqs", concepts), ("sources", sources)):
            refs = c[name]
            if (
                not isinstance(refs, list)
                or (name == "sources" and not refs)
                or len(set(refs)) != len(refs)
                or not all(i in allowed for i in refs)
            ):
                raise ValueError("Invalid concept reference")
        graph[key] = c["prereqs"]
        coverage[key] = set(c["sources"])
    TopologicalSorter(graph).prepare()
    for token, q in questions.items():
        ref = corrections[token]
        erratum = _text(ref["version_notes"], 2000)
        if (
            q["source"] not in sources
            or ref["source"] != q["source"]
            or (q["concept"] is not None and q["source"] not in coverage[q["concept"]])
            or q["kind"] not in ("choice", "arithmetic", "short")
            or erratum
            and not ref["answer"]
            or ref["status"]
            != (
                "corrected"
                if erratum
                else "reference"
                if ref["answer"]
                else "unverified"
            )
        ):
            raise ValueError("Invalid question reference")
        _text(q["stem"], empty=False)
        _text(q["options"])
        _text(ref["answer"])
        _text(ref["analysis"])
    return files, sources, concepts, questions, corrections, notes


def _adopt_originals(db, course, package_id, fields):
    """Link an independently ingested copy before creating virtual pages.

    Match the content and parsed structure. A different extraction, duplicate
    folio or sealed page boundary must never steal a learner's existing links.
    """
    files, sources, _, questions, _, _ = fields
    pages, exercises = defaultdict(list), defaultdict(list)
    for key, p in sources.items():
        pages[p["file"]].append(key)
    for key, q in questions.items():
        exercises[q["source"]].append(key)
    for fid, digest in db.execute(
        """SELECT id,hash FROM files f WHERE course=? AND NOT EXISTS
           (SELECT 1 FROM retired_files r WHERE r.id=f.id)""",
        (course,),
    ):
        token = _file_key(package_id, digest)
        if token not in files:
            continue
        links = [("file", token, fid)]
        positions = {}
        for pid, num, sealed in db.execute(
            """SELECT p.id,p.num,s.page_id IS NOT NULL FROM pages p
               LEFT JOIN paper_sealed s ON s.page_id=p.id
               WHERE p.course=? AND p.file_id=? AND coalesce(s.hidden,0)=0""",
            (course, fid),
        ):
            pair = (num, bool(sealed))
            positions[pair] = pid if pair not in positions else None
        for key in pages[token]:
            p = sources[key]
            pid = positions.pop((p["page"], p["sealed"]), None)
            if not pid:
                break
            links.append(("page", key, pid))
            local = db.execute(
                """SELECT id,stem,options FROM questions WHERE course=? AND page_id=?
                   AND parent IS NULL AND label='' ORDER BY id""",
                (course, pid),
            ).fetchall()
            remote = exercises[key]
            if [(r["stem"], r["options"]) for r in local] != [
                (questions[k]["stem"], questions[k]["options"]) for k in remote
            ]:
                break
            links.extend(("question", k, r["id"]) for k, r in zip(remote, local))
        else:
            for kind, key, rid in links:
                _bind(db, course, kind, key, rid)


def _merge(db, course, package_id, fields):
    files, sources, concepts, questions, corrections, _ = fields
    refs = {
        kind: {key: rid for rid, key in items.items()}
        for kind, items in _bindings(db, course).items()
    }

    def bind(kind, key, rid):
        _bind(db, course, kind, key, rid)
        refs[kind][key] = rid

    for key, (name, tier) in files.items():
        if key in refs["file"]:
            continue
        fid = db.execute(
            "INSERT INTO files(course,root,path,hash) VALUES(?,'',?,?)",
            (course, name, f"naiwa:{package_id}:{key}"),
        ).lastrowid
        db.execute("INSERT INTO text_only VALUES(?)", (fid,))
        db.execute(
            """INSERT INTO file_tiers(file_id,course,tier,source,reason)
               VALUES(?,?,?,'package','课程包来源')""",
            (fid, course, tier),
        )
        bind("file", key, fid)
    for key, p in sources.items():
        if key in refs["page"]:
            continue
        # Source pages are immutable. A revision cannot invalidate a local
        # excerpt or attach an old answer to replacement media.
        title, anchor = p["title"], p["anchor"]
        body = "" if p["sealed"] else anchor or title
        pid = db.execute(
            """INSERT INTO pages(course,file_id,filename,num,title,anchor,body,ocr)
               VALUES(?,?,?,?,?,?,?,0)""",
            (
                course,
                refs["file"][p["file"]],
                p["filename"],
                p["page"],
                title,
                anchor,
                body,
            ),
        ).lastrowid
        if p["sealed"]:
            db.execute("INSERT INTO paper_sealed VALUES(?,0)", (pid,))
        db.execute(
            "INSERT INTO idx(rowid,title,anchor,body) VALUES(?,?,?,?)",
            (pid, title, anchor, body),
        )
        bind("page", key, pid)
    # A course can have pre-existing local concepts. Reuse an unambiguous
    # same-name concept once, and never replace local or locked graph edges.
    local = {
        (r["chapter"], r["title"]): r["id"]
        for r in db.execute(
            """SELECT c.id,c.chapter,c.title FROM concepts c WHERE c.course=? AND c.active
               AND NOT EXISTS (SELECT 1 FROM package_links l WHERE l.concept_id=c.id)
               GROUP BY c.chapter,c.title HAVING count(*)=1""",
            (course,),
        )
    }
    for key, c in concepts.items():
        if key not in refs["concept"]:
            cid = local.pop((c["chapter"], c["title"]), None)
            if cid is None:
                cid = db.execute(
                    """INSERT INTO concepts(course,chapter,section,title,stars,origin)
                       VALUES(?,?,?,?,?,'package')""",
                    (course, c["chapter"], c["section"], c["title"], c["stars"]),
                ).lastrowid
            bind("concept", key, cid)
    for key, c in concepts.items():
        cid = refs["concept"][key]
        deps = json.dumps([refs["concept"][i] for i in c["prereqs"]])
        db.execute(
            """UPDATE concepts SET chapter=?,section=?,title=?,stars=?,prereqs=?
               WHERE course=? AND id=? AND active AND origin='package' AND NOT locked""",
            (c["chapter"], c["section"], c["title"], c["stars"], deps, course, cid),
        )
        db.executemany(
            "INSERT OR IGNORE INTO concept_pages(concept_id,page_id,position) VALUES(?,?,?)",
            ((cid, refs["page"][pid], i) for i, pid in enumerate(c["sources"])),
        )
    # Check the graph *after* merging with locked local dependencies.
    graph = {
        cid: json.loads(raw)
        for cid, raw in db.execute(
            "SELECT id, prereqs FROM concepts WHERE course=? AND active", (course,)
        )
    }
    if any(dep not in graph for deps in graph.values() for dep in deps):
        raise ValueError("Inactive package prerequisite")
    TopologicalSorter(graph).prepare()
    for key, q in questions.items():
        ref = corrections[key]
        pid = refs["page"][q["source"]]
        cid = refs["concept"].get(q["concept"])
        if key in refs["question"]:
            # A correction has to apply to the very same exercise. Do not move
            # a recipient's attempts to an unrelated replacement question.
            qid = refs["question"][key]
            previous = db.execute(
                """SELECT e.local_override FROM questions q LEFT JOIN package_errata e
                   ON e.question_id=q.id WHERE q.course=? AND q.id=? AND q.page_id=?
                   AND q.stem=? AND coalesce(q.options,'')=?""",
                (course, qid, pid, q["stem"], q["options"]),
            ).fetchone()
            if previous is None:
                raise ValueError("Question identity changed")
            if previous[0] or (
                previous[0] is not None and ref["status"] != "corrected"
            ):
                continue
            db.execute(
                "UPDATE questions SET answer=?,analysis=? WHERE course=? AND id=?",
                (ref["answer"], ref["analysis"], course, qid),
            )
        else:
            qid = db.execute(
                """INSERT INTO questions(course,page_id,concept_id,stem,options,answer,analysis)
                   VALUES(?,?,?,?,?,?,?)""",
                (
                    course,
                    pid,
                    cid,
                    q["stem"],
                    q["options"],
                    ref["answer"],
                    ref["analysis"],
                ),
            ).lastrowid
            bind("question", key, qid)
        if ref["status"] == "corrected":
            db.execute(
                """INSERT INTO package_errata(question_id,course,version_notes,local_override)
                   VALUES(?,?,?,0) ON CONFLICT(question_id) DO UPDATE SET
                   version_notes=excluded.version_notes WHERE NOT local_override""",
                (qid, course, ref["version_notes"]),
            )
    ingest.refresh_frequency(db, course)
    return refs


def _date(raw):
    if not datetime.fromisoformat(_text(raw, 64)).tzinfo:
        raise ValueError("Expected an aware datetime")
    return raw


def _nullable(value, validator, *args):
    return None if value is None else validator(value, *args)


def _restore_private(db, course, refs, layer):
    """Only called for an explicitly opted-in, newly created course."""
    from .learning_evidence import TAGS

    concepts, questions = refs["concept"], refs["question"]
    attempts, cards, reviews = {}, {}, {}
    for row in _records(layer["progress"]):
        db.execute(
            """UPDATE concepts SET assessment=?,assessed=?,mastery=?,mastery_level=?,
               lesson_passed=?,evergreen=? WHERE course=? AND id=?""",
            (
                _number(row["assessment"], 0, 2),
                _number(row["assessed"], 0, 1),
                _number(row["mastery"], 0, 3),
                _nullable(row["mastery_level"], _number, 0, 5),
                _number(row["lesson_passed"], 0, 1),
                _number(row["evergreen"], 0, 1),
                course,
                concepts[row["concept"]],
            ),
        )
    for row in _records(layer["attempts"]):
        old = _number(row["id"], 1)
        if old in attempts or not isinstance(json.loads(_text(row["feedback"])), list):
            raise ValueError("Invalid attempt")
        attempts[old] = db.execute(
            """INSERT INTO attempts(course,qid,response,score,mistake_tag,feedback,uncertain,assisted)
               VALUES(?,?,?,?,?,?,?,?)""",
            (
                course,
                questions[row["question"]],
                _text(row["response"]),
                _nullable(row["score"], _number, 0, 100),
                _nullable(row["mistake_tag"], _text),
                row["feedback"],
                _number(row["uncertain"], 0, 1),
                _number(row["assisted"], 0, 1),
            ),
        ).lastrowid
    for row in _records(layer["cards"]):
        old = _number(row["id"], 1)
        state = srs._stored_card(_text(row["fsrs_state_json"], 4096), old)
        if old in cards or state is None or row["card_type"] not in CARD_KINDS:
            raise ValueError("Invalid FSRS card")
        cid = None if row["concept"] is None else concepts[row["concept"]]
        qid = None if row["question"] is None else questions[row["question"]]
        if cid is None and qid is None:
            raise ValueError("Missing card target")
        cards[old] = db.execute(
            """INSERT INTO srs_cards(course,concept_id,question_id,card_type,front,back,source_ref,
                  fsrs_state_json,due_at,stability,difficulty,reps,lapses,created_at,evergreen)
               VALUES(?,?,?,?,?,?,?,'{}',?,?,?,?,?,?,?)""",
            (
                course,
                cid,
                qid,
                row["card_type"],
                _text(row["front"]),
                _text(row["back"]),
                _text(row["source_ref"]),
                _date(row["due_at"]),
                state.stability,
                state.difficulty,
                _number(row["reps"]),
                _number(row["lapses"]),
                _date(row["created_at"]),
                _number(row["evergreen"], 0, 1),
            ),
        ).lastrowid
        state.card_id = cards[old]
        db.execute(
            "UPDATE srs_cards SET fsrs_state_json=? WHERE id=?",
            (state.to_json(), cards[old]),
        )
    for row in _records(layer["reviews"]):
        for field, minimum in (("confidence", 0), ("calibration_gap", -1)):
            value = row[field]
            if value is not None and (
                type(value) not in (float, int) or not minimum <= value <= 1
            ):
                raise ValueError("Invalid review metric")
        attempt_id = (
            None
            if row["attempt_id"] is None
            else attempts[_number(row["attempt_id"], 1)]
        )
        if srs.review_instant(row["review_time_ms"]) is None:
            raise ValueError("Invalid review time")
        review = db.execute(
            """INSERT INTO review_logs(card_id,rating,state,review_time_ms,duration_ms,timezone,
                  day_start,mastery_level,mistake_tag,note,flagged,attempt_id,confidence,calibration_gap)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                cards[_number(row["card_id"], 1)],
                _number(row["rating"], 1, 4),
                _number(row["state"], 0, 3),
                row["review_time_ms"],
                _number(row["duration_ms"]),
                mastery.user_zone(_text(row["timezone"])).key,
                _number(row["day_start"], 0, 23),
                _number(row["mastery_level"], 0, 5),
                _nullable(row["mistake_tag"], _text),
                _text(row["note"], 2000),
                _number(row["flagged"], 0, 1),
                attempt_id,
                row["confidence"],
                row["calibration_gap"],
            ),
        )
        if "id" in row:
            old = _number(row["id"], 1)
            if old in reviews:
                raise ValueError("Duplicate review")
            reviews[old] = review.lastrowid
    for row in _records(layer.get("states", [])):
        reason, via = row["reason"], row["verified_via"]
        if via in ("holdout", "verified_variant") and reason is None:
            when, due, failures = _date(row["verified_at"]), None, 0
        elif via is None and reason in (
            "miss",
            "assisted",
            "uncertain",
            "skipped",
            "start_unverified",
            "pending_verification",
            "self_report",
        ):
            when, due, failures = (
                None,
                _date(row["due_at"]),
                _number(row["failures"], 1),
            )
        else:
            raise ValueError("Invalid learning state")
        db.execute(
            """INSERT INTO learning_state(course,concept_id,verified_at,verified_via,reason,due_at,failures)
               VALUES(?,?,?,?,?,?,?)""",
            (course, concepts[row["concept"]], when, via, reason, due, failures),
        )
        if when and row.get("proof") in attempts:
            from . import engine
            proof = db.execute(
                """SELECT q.*,p.anchor,p.filename,p.num,a.response FROM attempts a JOIN questions q ON q.id=a.qid
                   JOIN pages p ON p.id=q.page_id
                   JOIN concept_pages cp ON cp.page_id=q.page_id
                   WHERE a.id=? AND a.course=? AND q.course=? AND cp.concept_id=?
                   AND a.score=100 AND NOT a.assisted AND NOT a.uncertain""",
                (attempts[row["proof"]], course, course, concepts[row["concept"]]),
            ).fetchone()
            if proof:
                result = engine.mark_lines(dict(proof), proof["response"])
                if result["passed"] and result["score"] == 100 and not result.get("pending_verification"):
                    db.execute(
                        """INSERT INTO learning_events(course,concept_id,occurred_at,kind,via,attempt_id)
                           VALUES(?,?,?,'import',?,?)""",
                        (course, concepts[row["concept"]], when, via, attempts[row["proof"]]),
                    )
    for row in _records(layer.get("causes", [])):
        if row["tag"] not in TAGS or row["origin"] not in ("automatic", "student"):
            raise ValueError("Invalid error cause")
        db.execute(
            """INSERT INTO error_causes(course,concept_id,attempt_id,review_log_id,tag,origin,corrected,occurred_at)
               VALUES(?,?,?,?,?,?,?,?)""",
            (
                course,
                concepts[row["concept"]],
                _nullable(row["attempt_id"], attempts.__getitem__),
                _nullable(row["review_log_id"], reviews.__getitem__),
                row["tag"],
                row["origin"],
                _number(row["corrected"], 0, 1),
                _date(row["occurred_at"]),
            ),
        )
    for key in layer.get("seen", []):
        if not re.fullmatch("[a-f0-9]{64}", _text(key, 64)):
            raise ValueError("Invalid exposure")
        db.execute(
            "INSERT INTO question_views(course,fingerprint) VALUES(?,?)", (course, key)
        )


def import_course(data, raw, course, *, include_private=False):
    course_lifecycle.validate_name(course)
    if type(include_private) is not bool:
        raise ValueError("Expected include_private boolean")
    try:
        manifest, values = _unpack(raw)
        fields = _public_fields(values)
        package_id = manifest["package_id"]
        revision = manifest["revision"]
        _, sources, concepts, questions, _, notes = fields
        with closing(storage.connect(data)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            sprint.guard(db, course, "snapshot", {})
            current = db.execute(
                "SELECT package_id FROM package_sources WHERE course=?", (course,)
            ).fetchone()
            if current and current[0] != package_id:
                raise ValueError("Different package identity. Use a new course name")
            created = bool(
                db.execute(
                    "INSERT OR IGNORE INTO courses(name,template,coach_mode) VALUES(?,?,'free')",
                    (course, values["structure.json"]["template"]),
                ).rowcount
            )
            # A course with imported material is no longer a removable demo.
            if db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='local_demos' AND type='table'"
            ).fetchone():
                db.execute("DELETE FROM local_demos WHERE course=?", (course,))
            if not created and not current:
                _adopt_originals(db, course, package_id, fields)
            refs = _merge(db, course, package_id, fields)
            has_private = "private.json" in values
            restore = created and include_private and has_private
            if restore:
                _restore_private(db, course, refs, values["private.json"])
            _save_source(db, course, package_id, revision, notes)
            return dict(
                ok=True,
                course=course,
                package_id=package_id,
                revision=revision,
                version_notes=notes,
                created=created,
                private_imported=restore,
                private_ignored=has_private and not restore,
                concepts=len(concepts),
                questions=len(questions),
                sources=len(sources),
            )
    except (
        AttributeError,
        BadZipFile,
        EOFError,
        KeyError,
        OverflowError,
        RuntimeError,
        sqlite3.IntegrityError,
        TypeError,
        zlib.error,
    ) as exc:
        raise ValueError("Invalid course package") from exc
