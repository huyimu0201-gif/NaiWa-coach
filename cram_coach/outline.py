"""Course-local concept graph, offline indexing and time allocation."""

import heapq
import json
import re
from collections import defaultdict
from pathlib import PurePosixPath

from . import course_cache, material_tier, priority


def ensure_schema(db):
    # Local readability (page_maps.applied) and publication have different
    # lifetimes. Page identities survive moves, duplicate imports and restore.
    db.execute("CREATE TABLE IF NOT EXISTS outline_sources(page_id INTEGER PRIMARY KEY)")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_outline_source AFTER DELETE ON pages
        BEGIN DELETE FROM outline_sources WHERE page_id=old.id; END""")
    db.execute("""CREATE TABLE IF NOT EXISTS concept_lineage(
        course TEXT NOT NULL, concept_id INTEGER NOT NULL, source_concept_id INTEGER NOT NULL,
        kind TEXT NOT NULL, PRIMARY KEY(course,concept_id,source_concept_id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS outline_undo(
        id INTEGER PRIMARY KEY AUTOINCREMENT, course TEXT UNIQUE NOT NULL,
        token BLOB NOT NULL, payload TEXT NOT NULL)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_outline_undo AFTER DELETE ON courses
        BEGIN DELETE FROM outline_undo WHERE course=old.name; END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS expire_outline_undo AFTER UPDATE OF name ON courses
        WHEN old.name != new.name BEGIN DELETE FROM outline_undo WHERE course=old.name; END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_lineage AFTER DELETE ON concepts
        BEGIN DELETE FROM concept_lineage WHERE course=old.course
            AND (concept_id=old.id OR source_concept_id=old.id); END""")
    # Older cache schemas do not include concept_messages in their revision.
    for action, row in (("insert", "new"), ("update", "new"), ("delete", "old")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS expire_message_undo_{action}
            AFTER {action} ON concept_messages BEGIN DELETE FROM outline_undo
            WHERE course=(SELECT course FROM concepts WHERE id={row}.concept_id); END""")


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


STUDY_STAGES = {
    "foundation": "基础概念",
    "core": "核心考点",
    "synthesis": "综合应用",
    "unclassified": "待核对",
}
_STAGE_RANK = {key: i for i, key in enumerate(STUDY_STAGES)}
_FOUNDATION = re.compile(
    r"绪论|导论|导读|入门|基础|基本概念|概述|概论|定义|前置|初识|"
    r"\b(?:intro(?:duction)?|foundations?|basics?|overview|definitions?)\b", re.I
)
_SYNTHESIS = re.compile(
    r"案例|综合|应用|实战|实例|实务|真题解析|论述|拓展|"
    r"\b(?:cases?|applications?|synthesis|projects?|examples?)\b", re.I
)


def study_stage(title, chapter, *, prerequisite=False):
    """A navigation hint only. Never manufacture an edge or a mastery signal."""
    if chapter == "待核对" or title == "待核对的原页":
        return "unclassified"
    for text in (title, chapter):
        if _SYNTHESIS.search(text):
            return "synthesis"
        if _FOUNDATION.search(text):
            return "foundation"
    return "foundation" if prerequisite else "core"


def _importance(node, pages, focus_pages):
    hints = []
    if pages:
        hints.append(f"关联 {pages} 页")
    if focus_pages:
        hints.append(f"重点资料 {focus_pages} 页")
    if node["exam_count"]:
        hints.append(f"原题 {node['exam_count']} 道")
        if (node["exam_frequency"] or 0) > 1:
            hints.append(f"最高频次 {node['exam_frequency']}")
    if node["exam_points"]:
        hints.append(f"最高 {node['exam_points']:g} 分")
    if node["study_stage"] == "unclassified":
        hints.append("需核对原页")
    else:
        source = "AI 建议" if node["origin"] == "model" else "本机评估"
        hints.append(f"{source} {node['stars'] or 1} 星")
    return " · ".join(hints)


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
                _STAGE_RANK.get(n.get("study_stage"), 1),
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
    parents = {p for n in nodes for p in n["prereqs"]}
    generated = [n for n in nodes if n["origin"] in ("model", "auto") and not n["locked"]]
    if generated:
        # Report the evidence behind a recommendation without reading bodies,
        # exposing sealed material, or counting a page once per question.
        coverage = {
            cid: (pages, focus)
            for cid, pages, focus in db.execute(
                """SELECT cp.concept_id, count(*), count(t.file_id)
                   FROM json_each(?) j CROSS JOIN concept_pages cp ON cp.concept_id=j.value
                   CROSS JOIN active_pages p ON p.id=cp.page_id AND p.course=?
                   LEFT JOIN file_tiers t ON t.file_id=p.file_id AND t.course=p.course AND t.tier='T0'
                   GROUP BY cp.concept_id""",
                (json.dumps([n["id"] for n in generated]), course),
            )
        }
        for node in generated:
            node["study_stage"] = study_stage(
                node["title"], node["chapter"],
                prerequisite=node["id"] in parents and not node["prereqs"],
            )
            node["importance_hint"] = _importance(node, *coverage.get(node["id"], (0, 0)))
    return nodes


def navigation(db, course, emergency, mode):
    from .classroom import ordered

    return course_cache.snapshot(
        db, course, "navigation", (emergency, mode),
        lambda: ordered(db, course, schedule(_nodes(db, course), emergency, mode)),
    )


def metadata(db, course, cid):
    """Compute depth and placement against the same population as the outline.
    Only this topic needs a question classification or a page sample.
    """
    from . import learning_evidence, learning_path, verification

    exam, hours, mode = db.execute(
        "SELECT exam,daily_hours,study_mode FROM courses WHERE name=?", (course,)
    ).fetchone()
    days = priority.exam_days(exam)
    emergency = days is not None and 0 <= days <= 3
    nodes = navigation(db, course, emergency, mode)
    node = next((n for n in nodes if n["id"] == cid), None)
    if node is None:
        return None
    states = learning_evidence.states(db, course)
    for item in nodes:
        item.update(states.get(item["id"], learning_evidence.EMPTY_STATE))
    verification.enrich(db, course, [node], verification.teaching_pool(db, course), states=states)
    node["sample"] = cid in learning_path._samples(nodes)
    learning_path.enrich(db, course, dict(concepts=nodes, days=days, daily_hours=hours, emergency=emergency),
                         target=cid)
    return node


def overview(db, course, plan=False, offset=0, *, args=None, validate=None):
    options = dict(args or {}, offset=offset)
    settings = db.execute(
        "SELECT exam,daily_hours,study_mode FROM courses WHERE name=?", (course,)
    ).fetchone()
    days = priority.exam_days(settings["exam"], options.get("timezone"))
    if plan:
        return _overview(db, course, settings, days, options, plan=True)
    return course_cache.snapshot(
        db, course, "outline", (days,),
        lambda: _overview(db, course, settings, days, options, plan=False), validate=validate,
    )


def _overview(db, course, settings, days, options, *, plan):
    from .classroom import ordered
    emergency = days is not None and 0 <= days <= 3
    nodes = _nodes(db, course) if plan else navigation(db, course, emergency, settings["study_mode"])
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
            concepts=ordered(db, course, schedule(nodes, emergency, settings["study_mode"])) if plan else nodes,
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

    result["coverage"] = course_cache.snapshot(
        db, course, "coverage", (), lambda: material_tier.coverage(db, course, result["concepts"])
    )
    # Chapter order follows the requested plan, even on a cache hit.
    order = dict.fromkeys(n["chapter"] for n in result["concepts"])
    by_chapter = {c["chapter"]: c for c in result["coverage"]}
    result["coverage"] = [by_chapter[name] for name in order]
    pool = verification.enrich(db, course, result["concepts"], verification.teaching_pool(db, course))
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


def _move_evidence(db, course, renamed):
    """A bijective rename preserves authority and replay IDs in both directions."""
    if not renamed:
        return
    changes = [(new, course, old) for old, new in renamed.items()]
    for table in (
        "srs_cards", "learning_state", "learning_events", "error_causes",
        "verification_trials", "study_feedback", "lens_probes", "little_threads",
        "memories", "vision_solutions", "package_links", "outline_positions",
    ):
        db.executemany(
            f"UPDATE {table} SET concept_id=? WHERE course=? AND concept_id=?", changes
        )
    db.executemany(
        """UPDATE mock_items SET concept_id=? WHERE exam_id IN
           (SELECT id FROM mock_exams WHERE course=?) AND concept_id=?""",
        changes,
    )


def _move_sessions(db, course, renames):
    """Rebind only bijective renames, after the final question owners are known."""
    from . import legal_freshness, live_tutor, source_refs, verification

    pool = None
    for old, new in renames:
        rows = db.execute(
            """SELECT s.id,s.lesson_json,src.title,dst.title FROM tutor_sessions s
               JOIN concepts src ON src.id=s.concept_id AND src.course=s.course
               JOIN concepts dst ON dst.id=? AND dst.course=s.course
               WHERE s.course=? AND s.concept_id=?""", (new, course, old)
        ).fetchall()
        for sid, encoded, old_title, new_title in rows:
            lesson = json.loads(encoded)
            if lesson.get("flow") == "live":
                # The source digest includes the title. Never bless a changed
                # page or question just because the outline was republished.
                # Unusable sessions remain readable via the original lineage.
                if (
                    not lesson.get("source_digest")
                    or lesson["source_digest"] != live_tutor._source_digest(db, course, {"title": old_title}, lesson)
                    or lesson.get("legal_version", "") != legal_freshness.fingerprint(db, course, new)
                ):
                    continue
                try:
                    for check in lesson["checks"]:
                        live_tutor._reference(db, course, new, check)
                    for source in lesson["sources"]:
                        for ref in source.get("references") or [source]:
                            if ref.get("verified"):
                                pool = pool or verification.teaching_pool(db, course)
                                source_refs.resolve(db, course, ref, pool=pool)
                except (LookupError, ValueError):
                    continue
                for check in lesson["checks"]:
                    check["concept_id"] = new
                lesson["source_digest"] = live_tutor._source_digest(db, course, {"title": new_title}, lesson)
                encoded = json.dumps(lesson, ensure_ascii=False)
            db.execute(
                "UPDATE tutor_sessions SET concept_id=?,lesson_json=? WHERE id=? AND course=?",
                (new, encoded, sid, course),
            )


def _relink(db, course, previous, backup):
    """Only exact one-to-one mappings may carry a certificate into a new topic."""
    from . import learning_evidence

    current = _sources(db, course)
    by_page, origins = defaultdict(list), defaultdict(list)
    for cid, pages in current.items():
        for pid in pages:
            by_page[pid].append(cid)
    mapping = {}
    for old, pages in previous.items():
        targets = [old] if old in current else sorted({cid for pid in pages for cid in by_page[pid]})
        mapping[str(old)] = targets
        for target in targets:
            origins[target].append(old)
    renamed = {}
    pending = []
    for target, parents in origins.items():
        if target in previous:
            continue
        source = parents[0]
        exact = (
            len(parents) == 1 and len(mapping[str(source)]) == 1
            and previous[source] == current[target]
        )
        kind = "rename" if exact else "merge" if len(parents) > 1 else "split"
        db.executemany(
            """INSERT INTO concept_lineage(course,concept_id,source_concept_id,kind)
               VALUES(?,?,?,?)""",
            ((course, target, old, kind) for old in parents),
        )
        if exact:
            renamed[source] = target
        elif db.execute(
            """SELECT 1 FROM json_each(?) j JOIN concepts c ON c.id=j.value
               WHERE c.course=? AND (c.mastery OR c.assessed OR c.lesson_passed
               OR c.mastery_level IS NOT NULL OR EXISTS (
                   SELECT 1 FROM learning_state WHERE concept_id=c.id)
               OR EXISTS (SELECT 1 FROM learning_events WHERE concept_id=c.id AND course=c.course)
               OR EXISTS (SELECT 1 FROM concept_notes WHERE concept_id=c.id)
               OR EXISTS (SELECT 1 FROM concept_messages WHERE concept_id=c.id)
               OR EXISTS (SELECT 1 FROM srs_cards WHERE concept_id=c.id AND course=c.course))""",
            (json.dumps(parents), course),
        ).fetchone():
            # Retain source evidence under its historical meaning. A split
            # must not create multiple verified passes from one old result.
            learning_evidence.record(db, course, target, "pending_verification")
            # NULL means inherited, whereas an explicit empty note means
            # cleared. Card/digest upserts otherwise insert the empty default.
            db.execute(
                """INSERT INTO concept_notes(concept_id,note)
                   SELECT ?,NULL WHERE EXISTS (
                       SELECT 1 FROM json_each(?) j JOIN concept_notes n
                       ON n.concept_id=j.value WHERE n.note IS NULL OR n.note!='')""",
                (target, json.dumps(parents)),
            )
            pending.append(target)
    db.executemany(
        """UPDATE concepts SET (assessment, mastery, mastery_level, assessed, lesson_passed, evergreen) =
        (SELECT assessment, mastery, mastery_level, assessed, lesson_passed, evergreen
         FROM concepts WHERE id=?) WHERE id=?""",
        renamed.items(),
    )
    # Keep archived notes editable only through their new copy. Messages are
    # projected by immutable IDs through lineage, rather than duplicated.
    db.executemany(
        """INSERT INTO concept_notes(concept_id,card,note,digest,lens_summaries)
           SELECT ?,card,note,digest,lens_summaries FROM concept_notes WHERE concept_id=?""",
        [(new, old) for old, new in renamed.items()],
    )
    _move_evidence(db, course, renamed)
    backup["renames"] = list(renamed.items())
    backup["inverse"] = origins
    # Keep the exact question order and step even after a split. In that case
    # each item is attributed independently, only if its page identifies a topic.
    batch = db.execute(
        "SELECT practice_concept FROM courses WHERE name=?", (course,)
    ).fetchone()[0]
    backup["practice"] = batch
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
        if dest is not None or str(owner) in mapping:
            changed.append((dest, qid))
            backup["questions"][qid] = owner
    db.executemany("UPDATE questions SET concept_id=? WHERE id=?", changed)
    return mapping, pending


def _relink_cards(db, course, backup):
    # A question with a uniquely assigned owner can keep its own review
    # schedule after a split. Do not merge two cards with a conflicting key.
    changes = []
    for card, source, target in db.execute(
        """SELECT s.id,s.concept_id,q.concept_id FROM srs_cards s
           JOIN questions q ON q.id=s.question_id AND s.course=q.course
           JOIN concepts old ON old.id=s.concept_id AND NOT old.active
           JOIN concepts new ON new.id=q.concept_id AND new.active AND new.course=q.course
           JOIN concept_lineage l ON l.course=s.course AND l.source_concept_id=s.concept_id
               AND l.concept_id=q.concept_id WHERE s.course=?""", (course,)
    ).fetchall():
        if db.execute(
            "UPDATE OR IGNORE srs_cards SET concept_id=? WHERE course=? AND id=?",
            (target, course, card),
        ).rowcount:
            changes.append((source, card))
    backup["cards"] = changes


def undo(db, course, undo_id):
    """Revert one unchanged publication only. Never overwrite subsequent edits."""
    if type(undo_id) is not int or not 0 < undo_id < 2**63:
        raise ValueError("Invalid publication")
    row = db.execute(
        """SELECT u.payload FROM outline_undo u JOIN course_revisions r
           ON r.course=u.course AND r.token=u.token WHERE u.course=? AND u.id=?""",
        (course, undo_id),
    ).fetchone()
    if not row:
        raise ValueError("Outline changed after publication")
    backup = json.loads(row[0])
    db.executemany("DELETE FROM outline_sources WHERE page_id=?",
                   ((pid,) for pid in backup.get("covered", [])))
    if backup.get("incremental"):
        db.executemany("DELETE FROM concept_pages WHERE concept_id=? AND page_id=?",
                       backup["links"])
        db.executemany("INSERT INTO concept_pages VALUES(?,?,?)", backup.get("detached", []))
        db.executemany("UPDATE concepts SET active=0 WHERE id=? AND course=?",
                       ((cid, course) for cid in backup["created"]))
        db.executemany("UPDATE concepts SET active=1 WHERE id=? AND course=?",
                       ((cid, course) for cid in backup["retired"]))
        db.executemany("UPDATE questions SET concept_id=? WHERE id=? AND course=?",
                       ((owner, int(qid), course) for qid, owner in backup["questions"].items()))
        db.execute("DELETE FROM outline_undo WHERE course=?", (course,))
        return overview(db, course) | dict(id_map=backup["inverse"], undo_id=None)
    db.execute("UPDATE concepts SET active=0 WHERE course=? AND active", (course,))
    db.executemany(
        """UPDATE concepts SET active=1,stars=?,origin=?,section=?,prereqs=?
           WHERE id=? AND course=?""",
        [(*values, course) for values in backup["topics"]],
    )
    db.executemany(
        "UPDATE concepts SET chapter=? WHERE id=? AND course=?",
        [(name, int(cid), course) for cid, name in backup.get("directories", {}).items()],
    )
    for cid, previous in backup["positions"].items():
        db.executemany(
            "UPDATE concept_pages SET position=? WHERE page_id=? AND concept_id=?",
            [(position, pid, int(cid)) for pid, position in previous],
        )
    db.executemany(
        "UPDATE srs_cards SET concept_id=? WHERE id=? AND course=?",
        [(owner, card, course) for owner, card in backup["cards"]],
    )
    reverse = {new: old for old, new in backup["renames"]}
    _move_evidence(db, course, reverse)
    db.executemany(
        "UPDATE questions SET concept_id=? WHERE id=? AND course=?",
        [(owner, int(qid), course) for qid, owner in backup["questions"].items()],
    )
    _move_sessions(db, course, reverse.items())
    db.execute("UPDATE courses SET practice_concept=? WHERE name=?", (backup["practice"], course))
    # Passive handout creation may have changed this navigation pointer;
    # restore only the pointer, never remove a session or its exposures.
    if backup.get("resume"):
        db.execute(
            """INSERT INTO study_resume(course,kind,target_id,updated_at) VALUES(?,?,?,?)
               ON CONFLICT(course) DO UPDATE SET kind=excluded.kind,
               target_id=excluded.target_id,updated_at=excluded.updated_at""",
            (course, *backup["resume"]),
        )
    else:
        db.execute("DELETE FROM study_resume WHERE course=? AND kind='tutor'", (course,))
    db.execute("DELETE FROM outline_undo WHERE course=?", (course,))
    return overview(db, course) | dict(id_map=backup["inverse"], undo_id=None)


def _record_publication(db, course, backup, covered, *, undoable=True):
    """Coverage, the inverse edit and the operation receipt share one transaction."""
    if covered:
        backup["covered"] = [r[0] for r in db.execute(
            """INSERT OR IGNORE INTO outline_sources SELECT value FROM json_each(?)
               RETURNING page_id""", (json.dumps(sorted(covered)),)
        )]
    db.execute("DELETE FROM outline_undo WHERE course=?", (course,))
    if undoable:
        return db.execute(
            """INSERT INTO outline_undo(course,token,payload)
               SELECT course,token,? FROM course_revisions WHERE course=?""",
            (json.dumps(backup, separators=(",", ":")), course),
        ).lastrowid


# Both local sync and incremental publication may retire an automatic topic
# only after checking its sources AND the learner's history. A zero placement
# is an explicit answer, and skipping a lesson need not set a mastery level.
DISPOSABLE_TOPIC = """
    c.origin IN ('auto','source','directory')
    AND NOT (c.locked OR c.evergreen OR c.mastery OR c.assessed OR c.assessment OR c.lesson_passed)
    AND c.mastery_level IS NULL
    AND NOT EXISTS (SELECT 1 FROM concept_notes WHERE concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM concept_messages WHERE concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM concept_lineage WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM learning_state WHERE concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM learning_events WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM study_feedback WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM memories WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM srs_cards WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM tutor_sessions WHERE course=c.course AND concept_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM courses WHERE practice_concept=c.id)
    AND c.id NOT IN (SELECT j.value FROM concepts d,json_each(d.prereqs) j
                     WHERE d.active AND d.course=? AND j.value IS NOT NULL)"""


def merge_additions(db, course, nodes, allowed, question_topics, targets):
    """Append citations to stable IDs. Never replace a learned topic on an addition."""
    from . import ai_index, indexing

    if not db.in_transaction:
        raise RuntimeError("Missing publication transaction")
    backup = dict(incremental=True, links=[], detached=[], created=[], retired=[], questions={}, inverse={})
    # The local index gives new pages provisional topics before AI is requested.
    # Only retire a disposable placeholder with no older pages or learner state.
    provisional = defaultdict(set)
    for cid, pid in db.execute(
        f"""WITH added AS (SELECT value AS pid FROM json_each(?))
           SELECT c.id,m.page_id FROM added a CROSS JOIN concept_pages m ON m.page_id=a.pid
           CROSS JOIN concepts c ON c.id=m.concept_id
           WHERE c.course=? AND c.active
           AND NOT EXISTS (SELECT 1 FROM concept_pages x WHERE x.concept_id=c.id
                           AND x.page_id NOT IN (SELECT pid FROM added))
           AND {DISPOSABLE_TOPIC}""",
        (json.dumps(sorted(allowed)), course, course)
    ):
        provisional[cid].add(pid)

    by_title = defaultdict(list)
    for cid, (chapter, title) in targets.items():
        by_title[indexing._key(title)].append((chapter, cid))
    ids, new, owners = {}, [], defaultdict(set)
    for node in nodes:
        name, chapter = node["title"], node["chapter"]
        matches = by_title[indexing._key(name)]
        exact = [cid for label, cid in matches if chapter == label]
        cid = exact[0] if len(exact) == 1 else matches[0][1] if len(matches) == 1 else None
        if cid is None:
            cid = db.execute(
                """INSERT INTO concepts(course,chapter,title,stars,origin,section)
                   VALUES(?,?,?,?,'model',?)""",
                (course, chapter, name, node["stars"], node.get("section", chapter))
            ).lastrowid
            backup["created"].append(cid)
            new.append(node)
        ids[chapter, name] = cid
        offset = db.execute(
            "SELECT coalesce(max(position),-1)+1 FROM concept_pages WHERE concept_id=?", (cid,)
        ).fetchone()[0]
        for pos, pid in enumerate(node["pages"], offset):
            owners[pid].add(cid)
            if db.execute("INSERT OR IGNORE INTO concept_pages VALUES(?,?,?)", (cid, pid, pos)).rowcount:
                backup["links"].append((cid, pid))
    # A local title match can provisionally attach a new page to an older
    # topic. If AI assigns it elsewhere, move just that unlocked auto link.
    detached = set()
    for cid, pid, position in db.execute(
        """SELECT c.id,m.page_id,m.position FROM json_each(?) j
           CROSS JOIN concept_pages m ON m.page_id=j.value
           CROSS JOIN concepts c ON c.id=m.concept_id
           WHERE c.course=? AND c.active AND c.origin='auto' AND NOT c.locked""",
        (json.dumps(sorted(allowed)), course),
    ):
        if cid in targets and cid not in owners[pid]:
            detached.add((cid, pid))
            backup["detached"].append((cid, pid, position))
    db.executemany("DELETE FROM concept_pages WHERE concept_id=? AND page_id=?", detached)
    # Existing prerequisite chains remain immutable. Only new nodes can add edges.
    references = defaultdict(set)
    for (_, name), cid in ids.items():
        references[name].add(cid)
    for cid, (_, name) in targets.items():
        references[name].add(cid)
    # Dependencies in the wire format are names. Never guess between homonyms.
    unique = {name: next(iter(cids)) for name, cids in references.items() if len(cids) == 1}
    for node in new:
        node["prereqs"] = [name for name in node["prereqs"] if name in unique]
    ai_index.prune_edges(new + [dict(title=name, prereqs=[]) for _, name in targets.values()])
    for node in new:
        parents = list(dict.fromkeys(unique[p] for p in node["prereqs"]))
        db.execute("UPDATE concepts SET prereqs=? WHERE id=?",
                   (json.dumps(parents), ids[node["chapter"], node["title"]]))
    mapping = {}
    for cid, pages in provisional.items():
        destinations = sorted({owner for pid in pages for owner in owners[pid]})
        mapping[str(cid)] = destinations
        backup["retired"].append(cid)
        for dest in destinations:
            if dest in backup["created"]:
                backup["inverse"].setdefault(str(dest), []).append(cid)
        db.execute("UPDATE concepts SET active=0 WHERE id=?", (cid,))
    for qid, name in question_topics.items():
        row = db.execute(
            """SELECT concept_id,page_id FROM active_questions
               WHERE course=? AND id=? AND label='' AND parent IS NULL""", (course, qid)
        ).fetchone()
        if not row or ids[name] not in owners[row["page_id"]]:
            raise ValueError("Invalid question assignment")
        if (row["concept_id"] is None or row["concept_id"] in provisional
                or (row["concept_id"], row["page_id"]) in detached):
            backup["questions"][qid] = row["concept_id"]
            db.execute("UPDATE questions SET concept_id=? WHERE id=?", (ids[name], qid))
    undo_id = _record_publication(db, course, backup, allowed)
    count = db.execute("SELECT count(*) FROM concepts WHERE course=? AND active", (course,)).fetchone()[0]
    return dict(concepts=count, id_map=mapping, pending_ids=[], undo_id=undo_id)


def replace(db, course, nodes, allowed, *, question_topics=None, origin="model", unresolved=(),
            summary_only=False):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    db.execute("SAVEPOINT replace_outline")
    try:
        return _replace(db, course, nodes, allowed, question_topics, origin, unresolved, summary_only)
    except Exception:
        db.execute("ROLLBACK TO replace_outline")
        raise
    finally:
        db.execute("RELEASE replace_outline")


def _replace(db, course, nodes, allowed, question_topics, origin, unresolved, summary_only):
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
    backup = dict(topics=[], questions={}, positions={})
    resume = db.execute(
        "SELECT kind,target_id,updated_at FROM study_resume WHERE course=?", (course,)
    ).fetchone()
    backup["resume"] = tuple(resume) if resume else None
    old = {}
    directories = {}
    deps_by_id = {}
    for r in db.execute("SELECT * FROM concepts WHERE course=? AND active", (course,)):
        old[(r["chapter"], r["title"])] = r["id"]
        if origin == "auto" and r["origin"] == "directory" and not r["locked"]:
            directories[(r["title"], previous.get(r["id"]))] = (r["id"], r["chapter"])
        deps_by_id[r["id"]] = json.loads(r["prereqs"])
        backup["topics"].append([r[key] for key in ("stars", "origin", "section", "prereqs", "id")])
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
    # A retained name can hide a merge: the same page may have belonged to
    # more than one previous skill. Reuse an ID only if no new or retired
    # neighbour shares its pages. Protected teacher edits stay in place.
    retained = set(protected)
    changed_pages = set()
    for node in nodes:
        key = node["chapter"], node["title"]
        pages = set(node["pages"]) - reserved
        # Loading a directory for the first time historically kept the topic
        # ID when replacing just the physical folder with a subject chapter.
        directory = directories.get((node["title"], frozenset(pages)))
        if directory and key not in old:
            cid, label = directory
            old[key] = cid
            backup.setdefault("directories", {})[cid] = label
        prior_id = old.get(key)
        if pages and pages == previous.get(prior_id):
            retained.add(prior_id)
        else:
            changed_pages.update(pages)
    for removed in previous.keys() - retained:
        changed_pages.update(previous[removed])
    db.executemany(
        "UPDATE concepts SET active=0 WHERE id=?",
        [(cid,) for cid in deps_by_id.keys() - protected],
    )
    ids = {}
    for n in nodes:
        pages = [p for p in n["pages"] if p not in reserved]
        if not pages:
            continue
        key = n["chapter"], n["title"]
        cid = old.get(key)
        # Never silently move a saved card to different source material.
        if previous.get(cid) != set(pages) or not changed_pages.isdisjoint(pages):
            cid = None
        if cid is None:
            cid = db.execute(
                "INSERT INTO concepts(course,chapter,title,stars,origin,section) VALUES(?,?,?,?,?,?)",
                (course, *key, n["stars"], origin, n.get("section", n["chapter"])),
            ).lastrowid
        else:
            backup["positions"][cid] = [
                tuple(row) for row in db.execute(
                    "SELECT page_id,position FROM concept_pages WHERE concept_id=?", (cid,)
                )
            ]
            db.execute(
                "UPDATE concepts SET active=1,stars=?,origin=?,section=?,chapter=? WHERE id=?",
                (n["stars"], origin, n.get("section", n["chapter"]), n["chapter"], cid),
            )
            db.execute("DELETE FROM concept_pages WHERE concept_id=?", (cid,))
        ids[n["title"]] = cid
        db.executemany(
            "INSERT INTO concept_pages VALUES(?,?,?)",
            ((cid, p, i) for i, p in enumerate(dict.fromkeys(pages))),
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
    id_map, pending_ids = _relink(db, course, previous, backup)
    if question_topics:
        # Keep json_each outermost. With a free join SQLite can choose the
        # course index first and rescan the entire JSON array per question
        # while holding BEGIN IMMEDIATE.
        for qid, owner in db.execute(
            """SELECT q.id,q.concept_id FROM json_each(?) j CROSS JOIN questions q ON q.id=j.value
               WHERE q.course=?""", (json.dumps(list(question_topics)), course)
        ):
            backup["questions"].setdefault(qid, owner)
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
    _move_sessions(db, course, backup["renames"])
    _relink_cards(db, course, backup)
    if summary_only:
        # Index receipts only need the validated graph size. Leave the
        # student-specific projections to the reader after the atomic commit.
        graph = [dict(row, prereqs=json.loads(row["prereqs"])) for row in db.execute(
            """SELECT id,stars,assessment,mastery,prereqs FROM concepts
               WHERE course=? AND active""", (course,)
        )]
        result = dict(concepts=schedule(graph, False))
    else:
        result = overview(db, course)
    covered = set(allowed).difference(unresolved) if origin == "model" else None
    undo_id = _record_publication(db, course, backup, covered, undoable=bool(previous))
    return result | dict(id_map=id_map, pending_ids=pending_ids, undo_id=undo_id)
