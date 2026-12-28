"""Course-local concept graph, offline indexing and time allocation."""

import heapq
import json
from collections import defaultdict
from pathlib import PurePosixPath

from . import course_cache, material_tier, priority


def subject_labels(db, nodes):
    """Project legacy source labels without rewriting notes, history or locks."""
    from . import indexing

    unsuitable = indexing.generic

    pending = {
        n["id"]: n
        for n in nodes
        if not n.get("locked")
        and n.get("origin") != "directory"
        and (
            unsuitable(n["chapter"]) or (n.get("section") and unsuitable(n["section"]))
        )
    }
    if not pending:
        return
    # One indexed lookup per affected topic. No scan of the text of every
    # page in a large merged chapter, and no unopened paper or retired file.
    evidence = {
        row[0]: tuple(row[1:])
        for row in db.execute(
            """SELECT j.value,p.title,p.filename,substr(p.body,1,360)
            FROM json_each(?) j JOIN active_pages p ON p.id=(
              SELECT cp.page_id FROM concept_pages cp JOIN active_pages a ON a.id=cp.page_id
              WHERE cp.concept_id=j.value ORDER BY cp.position LIMIT 1)""",
            (json.dumps(list(pending)),),
        )
    }
    for cid, node in pending.items():
        title, filename, body = evidence.get(cid, ("", "", ""))
        stem = PurePosixPath(filename or "").stem
        header = indexing.HEADING.search(body or "")
        options = [
            title if title != stem else "",
            header[1] if header else "",
            node.get("title", "") if node.get("title") != stem else "",
            stem,
        ]
        subject = next(
            (v.strip(" #")[:120] for v in options if v and not unsuitable(v)),
            "课程导读",
        )
        if unsuitable(node["chapter"]):
            node["chapter"] = subject
        if node.get("section") and unsuitable(node["section"]):
            node["section"] = node["chapter"]


def unassigned(db, course):
    rows = db.execute(
        """
        SELECT p.id,p.file_id, f.path, p.filename, p.title, p.anchor,
        (SELECT count(*) FROM questions q WHERE q.page_id=p.id AND q.label='') n
        FROM active_pages p LEFT JOIN files f ON f.id=p.file_id
        WHERE p.course=? AND NOT EXISTS (
          SELECT 1 FROM concept_pages m JOIN concepts c ON c.id=m.concept_id
          WHERE m.page_id=p.id AND c.active=1)
        ORDER BY p.id""",
        (course,),
    ).fetchall()
    if not rows:
        return []
    layers = material_tier.source_layers(db, course)
    return [p for p in rows if layers.get(p["file_id"]) != "ignore"]


def needs_index(db, course):
    """Cache only the presence of work, never the pages or their source paths."""
    return course_cache.snapshot(
        db, course, "needs_index", (), lambda: bool(unassigned(db, course))
    )


def index(db, course):
    """Index only unassigned pages, including additions after a model merge."""
    same_snapshot = db.in_transaction
    missing = unassigned(db, course)
    if not missing:
        return
    groups = {
        (r["chapter"], r["title"]): r["id"]
        for r in db.execute(
            "SELECT * FROM concepts WHERE course=? AND active=1 AND origin='source' AND NOT locked",
            (course,),
        )
    }
    for page in missing:
        key = (
            page["path"] or page["filename"],
            page["anchor"] or page["title"] or page["filename"],
        )
        if key not in groups:
            groups[key] = db.execute(
                "INSERT INTO concepts(course,chapter,title,stars) VALUES(?,?,?,1)",
                (course, *key),
            ).lastrowid
        cid = groups[key]
        db.execute(
            "INSERT INTO concept_pages VALUES(?,?,?)", (cid, page["id"], page["id"])
        )
        if page["n"]:
            db.execute("UPDATE concepts SET stars=3 WHERE id=?", (cid,))
    if not db.execute(
        "SELECT 1 FROM concepts WHERE course=? AND active AND stars=3", (course,)
    ).fetchone():
        db.execute(
            "UPDATE concepts SET stars=3 WHERE id=(SELECT min(id) FROM concepts WHERE course=? AND active AND NOT locked)",
            (course,),
        )
    # Publish the clean result against the post-index revision. This avoids
    # another anti-join on the first read after a successful lazy index.
    if same_snapshot:
        course_cache.snapshot(db, course, "needs_index", (), lambda: False)


def schedule(nodes, emergency, study_mode="cram"):
    by_id = {n["id"]: n for n in nodes}
    highest = max((n["stars"] or 1 for n in nodes), default=3)
    pending = [n["id"] for n in nodes if (n["stars"] or 1) == highest]
    core = set()
    while pending:
        key = pending.pop()
        if key not in core:
            core.add(key)
            pending.extend(by_id[key]["prereqs"])
    children, degree, ready = defaultdict(list), {}, []

    def push(n):
        weakness = (3 - n["mastery"]) * 2 + (2 - n["assessment"])
        # Only consider topics whose prerequisites have already been emitted.
        # Count repeated questions once by frequency. Choice items are faster
        # to rehearse than long responses when the point yield is comparable.
        weight = (n["stars"] or 1) * max(1, n.get("exam_points") or 1)
        original_count = n.get("exam_count", n.get("question_count", 0))
        quick_share = (n.get("quick_count") or 0) / max(1, original_count)
        frequency = max(1, n.get("exam_frequency") or 1, original_count)
        roi = weight * frequency * (1 + .5 * quick_share)
        heapq.heappush(
            ready,
            (
                emergency and not n["core"],
                -roi if study_mode == "cram" else 0,
                n.get("priority_rank", float("inf")),
                -((n["stars"] or 1) * 3 + weakness),
                n["id"],
            ),
        )

    for n in nodes:
        n["core"] = n["id"] in core
        degree[n["id"]] = len(n["prereqs"])
        for p in n["prereqs"]:
            children[p].append(n["id"])
        if not n["prereqs"]:
            push(n)
    ordered = []
    while ready:
        key = heapq.heappop(ready)[-1]
        ordered.append(by_id[key])
        for child in children[key]:
            degree[child] -= 1
            if not degree[child]:
                push(by_id[child])
    if len(ordered) != len(nodes):
        raise ValueError("Circular prerequisites")
    return ordered


def _nodes(db, course):
    # A LEFT JOIN against the expanded active_questions view can materialize
    # questions from *every* course. Probe the visibility view by primary key
    # after matching the course and page, including sealed paper exclusions.
    rows = db.execute(
        """
        SELECT c.*,count(q.id) question_count,
          count(*) FILTER(WHERE q.label='') exam_count,
          max(q.frequency) FILTER(WHERE q.label='') exam_frequency,
          count(*) FILTER(WHERE q.label='' AND q.options!='') quick_count,
          max(pi.points) exam_points,EXISTS(
          SELECT 1 FROM concept_notes WHERE concept_id=c.id AND card IS NOT NULL) has_card FROM concepts c
        JOIN concept_pages m ON m.concept_id=c.id
        LEFT JOIN questions q ON q.page_id=m.page_id AND q.course=c.course AND q.parent IS NULL
          AND (q.concept_id IS NULL OR q.concept_id=c.id)
          AND EXISTS(SELECT 1 FROM active_questions v WHERE v.id=q.id AND v.course=c.course)
        LEFT JOIN paper_items pi ON pi.question_id=q.id
        WHERE c.course=? AND c.active GROUP BY c.id""",
        (course,),
    )
    nodes = [{**r, "prereqs": json.loads(r["prereqs"])} for r in rows]
    subject_labels(db, nodes)
    return nodes


def overview(db, course, plan=False, offset=0, *, args=None):
    options = dict(args or {}, offset=offset)
    settings = db.execute(
        "SELECT exam,daily_hours,study_mode FROM courses WHERE name=?", (course,)
    ).fetchone()
    days = priority.exam_days(settings["exam"], options.get("timezone"))
    if plan:
        return _overview(db, course, settings, days, options, plan=True)
    return course_cache.snapshot(
        db, course, "outline", (days,),
        lambda: _overview(db, course, settings, days, options, plan=False),
    )


def _overview(db, course, settings, days, options, *, plan):
    emergency = days is not None and 0 <= days <= 3
    nodes = _nodes(db, course)
    allocation = priority.build(db, course, options, calendar=True) if plan else {}
    if plan:
        ranks = {}
        for i, item in enumerate(allocation["queue"] + allocation["postponed"], 1):
            ranks.setdefault(item["concept_id"], i)
        for node in nodes:
            if node["id"] in ranks:
                node["priority_rank"] = ranks[node["id"]]
    result = (
        dict(
            concepts=schedule(nodes, emergency, settings["study_mode"]),
            study_mode=settings["study_mode"],
            daily_hours=settings["daily_hours"],
            days=days,
            emergency=emergency,
            plan=[],
            plan_more=False,
        )
        | allocation
    )
    from . import learning_path, verification

    result["coverage"] = material_tier.coverage(db, course, result["concepts"])
    pool = verification.enrich(db, course, result["concepts"])
    course_cache.excluded_questions(db, course, pool)
    result["new_concept_ids"] = [
        n["id"] for n in result["concepts"] if n["study_state"] == "unseen"
    ]
    learning_path.enrich(db, course, result)
    return result


def _sources(db, course):
    pages = defaultdict(set)
    for cid, pid in db.execute(
        """SELECT c.id,m.page_id FROM concepts c JOIN concept_pages m ON m.concept_id=c.id
        WHERE c.course=? AND c.active""",
        (course,),
    ):
        pages[cid].add(pid)
    return {cid: frozenset(ids) for cid, ids in pages.items()}


def _relink(db, course, previous):
    """Carry progress across renames only when the entire page set matches uniquely."""
    current = _sources(db, course)
    before, after, by_page = defaultdict(list), defaultdict(list), defaultdict(list)
    for cid, pages in previous.items():
        before[pages].append(cid)
    for cid, pages in current.items():
        after[pages].append(cid)
        for pid in pages:
            by_page[pid].append(cid)
    renamed = {}
    for pages, old in before.items():
        new = after.get(pages, [])
        if len(old) == len(new) == 1 and old != new:
            renamed[old[0]] = new[0]
    db.executemany(
        """UPDATE concepts SET (assessment, mastery, mastery_level, assessed, lesson_passed) =
        (SELECT assessment, mastery, mastery_level, assessed, lesson_passed
         FROM concepts WHERE id=?) WHERE id=?""",
        renamed.items(),
    )
    for table in ("srs_cards", "tutor_sessions", "learning_state", "error_causes", "verification_trials"):
        db.executemany(
            f"UPDATE {table} SET concept_id=? WHERE course=? AND concept_id=?",
            [(new, course, old) for old, new in renamed.items()],
        )
    # Keep the exact question order and step even after a split. In that case
    # each item is attributed independently, only if its page identifies a topic.
    batch = db.execute(
        "SELECT practice_concept FROM courses WHERE name=?", (course,)
    ).fetchone()[0]
    if batch is not None and batch not in current:
        db.execute(
            "UPDATE courses SET practice_concept=? WHERE name=?",
            (renamed.get(batch), course),
        )
    changed = []
    for qid, pid, owner in db.execute(
        "SELECT id,page_id,concept_id FROM questions WHERE course=? AND concept_id IS NOT NULL",
        (course,),
    ):
        if owner in current:
            continue
        dest = renamed.get(owner)
        if dest is None and len(by_page[pid]) == 1:
            dest = by_page[pid][0]
        if dest is not None:
            changed.append((dest, qid))
    db.executemany("UPDATE questions SET concept_id=? WHERE id=?", changed)


def replace(db, course, nodes, allowed, *, question_topics=None, origin="model"):
    if (
        not isinstance(nodes, list)
        or not nodes
        or not all(isinstance(n, dict) for n in nodes)
    ):
        raise ValueError("Expected concepts")
    names = set()
    for n in nodes:
        if not all(
            isinstance(n.get(k), str) and 0 < len(n[k].strip()) <= 240
            for k in ("chapter", "title")
        ):
            raise ValueError("Expected chapter and title")
        pages = n.get("pages")
        if (
            n["title"] in names
            or type(n.get("stars")) is not int
            or not 1 <= n["stars"] <= 3
            or not isinstance(pages, list)
            or not pages
            or any(type(p) is not int or p not in allowed for p in pages)
            or not isinstance(n.get("prereqs"), list)
        ):
            raise ValueError("Invalid topic or page")
        names.add(n["title"])
    previous = _sources(db, course)
    old = {}
    deps_by_id = {}
    for r in db.execute("SELECT * FROM concepts WHERE course=? AND active", (course,)):
        old[(r["chapter"], r["title"])] = r["id"]
        deps_by_id[r["id"]] = json.loads(r["prereqs"])
    protected = {
        r[0]
        for r in db.execute(
            "SELECT id FROM concepts WHERE course=? AND active AND locked", (course,)
        )
    }
    # The complete dependency chain of a hand-edited topic must stay usable.
    pending = list(protected)
    while pending:
        for parent in deps_by_id[pending.pop()]:
            if parent not in protected:
                protected.add(parent)
                pending.append(parent)
    reserved = {pid for cid in protected for pid in previous.get(cid, ())}
    db.executemany(
        "UPDATE concepts SET active=0 WHERE id=?",
        [(cid,) for cid in deps_by_id.keys() - protected],
    )
    ids = {}
    for n in nodes:
        if reserved:
            n["pages"] = [p for p in n["pages"] if p not in reserved]
            if not n["pages"]:
                continue
        key = n["chapter"], n["title"]
        cid = old.get(key)
        # Never silently move a saved card to different source material.
        if previous.get(cid) != set(n["pages"]):
            cid = None
        if cid is None:
            cid = db.execute(
                "INSERT INTO concepts(course,chapter,title,stars,origin,section) VALUES(?,?,?,?,?,?)",
                (course, *key, n["stars"], origin, n.get("section", n["chapter"])),
            ).lastrowid
        else:
            db.execute(
                "UPDATE concepts SET active=1,stars=?,origin=?,section=? WHERE id=?",
                (n["stars"], origin, n.get("section", n["chapter"]), cid),
            )
            db.execute("DELETE FROM concept_pages WHERE concept_id=?", (cid,))
        ids[n["title"]] = cid
        db.executemany(
            "INSERT INTO concept_pages VALUES(?,?,?)",
            ((cid, p, i) for i, p in enumerate(dict.fromkeys(n["pages"]))),
        )
    for n in nodes:
        if n["title"] not in ids:
            continue
        if any(not isinstance(k, str) or k not in names for k in n["prereqs"]):
            raise ValueError("Missing prerequisite")
        deps = list(dict.fromkeys(ids[k] for k in n["prereqs"] if k in ids))
        db.execute(
            "UPDATE concepts SET prereqs=? WHERE id=?",
            (json.dumps(deps), ids[n["title"]]),
        )
    index(db, course)
    _relink(db, course, previous)
    if question_topics:
        # One bank page may contain exercises on several unrelated concepts.
        # Only bind originals whose page actually belongs to the final topic.
        db.executemany(
            """UPDATE questions SET concept_id=? WHERE course=? AND id=?
            AND label='' AND parent IS NULL AND EXISTS(
                SELECT 1 FROM concept_pages cp WHERE cp.concept_id=?
                AND cp.page_id=questions.page_id)""",
            (
                (ids[name], course, qid, ids[name])
                for qid, name in question_topics.items()
                if name in ids
            ),
        )
    return overview(db, course)
