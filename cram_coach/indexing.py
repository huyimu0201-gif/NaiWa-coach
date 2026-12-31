"""Local, bounded indexing and shared validation for opt-in semantic indexing."""

from collections import Counter, defaultdict
from contextlib import closing
import json
from pathlib import Path, PurePosixPath
import re
from threading import Event
import unicodedata

from . import cards, course_cache, learn, material_tier, outline, priority, providers
from .db import connect
from .ingest import OCR_LABEL

BATCH = 16
SIGNAL = re.compile(
    r"考点|重点|必考|定理|公式|定义|条件|注意|结论|推导|theorem|definition|exam|[=⇒→]",
    re.I,
)
DEPENDENCY = re.compile(
    r"(?:先修|前置(?:知识)?|prerequisites?)\s*[:：]\s*([^\n。；;]+)", re.I
)
HEADING = re.compile(r"^(?:#{1,6}\s+|第.{1,8}[章节]\s*)(.+)", re.M)
KEY = re.compile(
    r"^(?:考点|重点|核心概念|定义|定理|Key point|Definition)\s*[:：]\s*(.+)",
    re.M | re.I,
)
_FORMAT = re.compile(
    r"(?:[0-9一二三四五六七八九十第章节册上下全 _./\\()【】-]|"
    r"(?:主干|课程|辅助|复习|考试|期末|历年|学习|教学|课堂|重点)?"
    r"(?:课件|讲义|笔记|题库|真题|资料|教材|法规|法条|文档|教案|试题|试卷|习题|习题集|"
    r"练习|测试|考点|参考|复盘|进度|排期|对话|补充|杂项|其它|其他|评分复盘|冲刺排期)|"
    r"pptx?|docx?|pdf|md|txt|slides?|notes?|progress|lectures?|index|exams?|questions?|"
    r"banks?|papers?|quizzes|quiz|practices?|references?|materials?|files?|sources?)+",
    re.I,
)
_FILE = re.compile(
    r"\.(?:pdf|pptx?|docx?|md|txt|csv|json|png|jpe?g|webp|log|http|sql|sh|py|c)$",
    re.I,
)
_PREFIX = re.compile(
    r"^(?:#{1,6}\s+|(?:第\s*[零〇一二三四五六七八九十百\d.]+\s*(?:单元|[章节讲篇课])"
    r"|(?:chapter|lesson|lecture|unit|ch)\.?\s*\d+(?:\.\d+)*\b)[\s:：、._-]*"
    r"|[（(【\[]\s*(?:\d+|课件|讲义|复习资料|期末重点|重点|必考|精讲|pptx?|pdf|新版)\s*[）)】\]][\s._-]*"
    r"|(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+|课件|讲义|复习资料|pptx?|pdf)"
    r"[\s、_.:：-]+(?=[^\s、_.:：+*/=×÷-])"
    r"|(?:锚点|Anchor|期末考点|考点|重点|必考)\s*[:：]\s*)",
    re.I,
)
_SUFFIX = re.compile(
    r"(?:[（(【\[]\s*(?:副本|拷贝|最终版|修订版|最新版|copy|(?<![a-zA-Z][(（])\d+)\s*[）)】\]]"
    r"|[\s_-]+(?:副本|拷贝|最终版|修订版|最新版|copy|v\d+(?:\.\d+)*|课件|讲义|pptx?|pdf))$",
    re.I,
)


def subject_label(value):
    """Remove repeated file decorations without rewriting symbols in the subject."""
    value = " ".join(value.split()).strip()
    if (_FILE.search(value) or re.match(r"^[a-z]:[\\/]", value, re.I)
            or re.search(r"^(?:课件|讲义|资料|第\d+章|pptx?|notes?|slides?)[\\/]", value, re.I)):
        value = _FILE.sub("", re.split(r"[\\/]", value)[-1])
    if value.startswith("**") and value.endswith("**"):
        value = value[2:-2].strip()
    # Repeated numbers are common in merged course exports. A leading number in
    # a formula (e.g. 2 - 1 = 1) or decimal constant is part of the lesson.
    while match := _PREFIX.match(value):
        if value[0].isdigit() and ("=" in value or re.match(r"\d+[.-]\d", value)
                                   and not re.match(r"\d+(?:[.-]\d+)+[ _、-]", value)):
            break
        value = value[match.end():].strip()
    while match := _SUFFIX.search(value):
        value = value[:match.start()].rstrip(" _-")
    return value


def generic(value):
    """Directory names and file types do not describe a learning objective."""
    label = unicodedata.normalize("NFKC", value or "").strip(" #:：")
    return not label or bool(_FORMAT.fullmatch(label) or _FILE.search(label))


def _key(title):
    # Retain operators and numbers. In particular a+b and a*b are different topics.
    value = unicodedata.normalize("NFKC", title).translate(
        str.maketrans("×·÷−", "**/-")
    )
    if "=" not in value:
        value = re.sub(r"^(?:第.{1,6}[章节]|[\d.]+[、. ]+(?![\d+\-*/]))\s*", "", value)
    return re.sub(r"[\s#：:。]+", "", value if "=" in value else value.casefold())


def _terms(line):
    for word in re.findall(r"[a-zA-Z]{3,}|[\u3400-\u9fff]{2,}", line):
        if word.isascii():
            yield word.lower()
        else:
            for i in range(len(word) - 1):
                yield word[i : i + 2]


def _evidence(body):
    """Rank passages throughout the page and retain a cue from the closing section."""
    import heapq

    top = []
    last = ""
    for i, match in enumerate(re.finditer(r"[^。！？\n；;]{1,160}", body)):
        text = match[0].strip()
        if not text:
            continue
        last = text
        score = (
            4 * len(SIGNAL.findall(text))
            + 2 * bool(HEADING.match(text))
            + min(len(text), 80) / 80
        )
        if len(top) < 4:
            heapq.heappush(top, (score, -i, text))
        else:
            heapq.heappushpop(top, (score, -i, text))
    return list(dict.fromkeys([v[2] for v in sorted(top, reverse=True)[:3]] + [last]))


def map_page(row, directory=False):
    path = PurePosixPath(row["path"] or row["filename"])
    title = row["title"] or path.stem
    # Keep legacy OCR searchable without promoting it to a concept title,
    # summary, prerequisite or a model's source for a subsequent lesson.
    body = "" if directory else (row["body"] or "").partition(OCR_LABEL)[0]
    if row["quiz"]:
        body = material_tier.public_text(body)
    labels = title.split(" / ")
    headings = [m[1].strip() for m in HEADING.finditer(body)][:3]
    explicit = row["anchor"] if row["anchor"] != title else ""
    if row["quiz"] and explicit:
        explicit = material_tier.public_text(explicit)
    marked = KEY.search(body)
    excerpts = _evidence(body) if body else []
    topic = (
        explicit
        or (marked[1] if marked else "")
        or (headings[-1] if headings else labels[-1])
    )
    # A page with no title or anchor can still contain one distinctive equation.
    if not explicit and not marked and not headings and title == path.stem and excerpts:
        if SIGNAL.search(excerpts[0]):
            topic = excerpts[0]
    named = bool(explicit or marked or headings or len(labels) > 1)
    if directory:
        # The explicit legacy file browser retains its physical tree.
        folder = Path(row["root"] or "").name
        chapter = path.parts[0] if len(path.parts) > 1 else folder or path.stem
        section = path.parts[-2] if len(path.parts) > 2 else path.stem
    else:
        # Do not inherit a grouping from the filesystem. A heading inside a
        # handout, unlike its enclosing folder, is valid subject evidence.
        topic = subject_label(topic)
        headings = [subject_label(h) for h in headings]
        if generic(topic):
            options = [*reversed(headings), *(subject_label(line) for line in excerpts)]
            topic = next((line for line in options if not generic(line)), "待核对的原页")
            named = topic in headings
        labels = [subject_label(label) for label in labels]
        cues = ([labels[0]] if len(labels) > 1 else []) + headings + [topic]
        chapter = next((label for label in cues if not generic(label)), "课程导读")
        section = topic if not generic(topic) else chapter
    prereqs = [
        x.strip() for m in DEPENDENCY.finditer(body) for x in re.split("[,、，]", m[1])
    ][:8]
    if not directory:
        prereqs = [subject_label(p) for p in prereqs]
    terms = [t for t, _ in Counter(_terms(" ".join(excerpts))).most_common(12)]
    return dict(
        id=row["id"],
        filename=row["filename"],
        num=row["num"],
        chapter=chapter[:240],
        section=section[:240],
        title=topic.strip()[:180] or title[:180],
        prereqs=prereqs,
        stars=3
        if row["quiz"] or re.search("重点|必考|考点", body)
        else 2
        if SIGNAL.search(body)
        else 1,
        terms=terms,
        named=named,
        summary=excerpts,
    )


def subject_summary(item):
    """Keep the old small-document API free of directory and file-type hints."""
    row = {
        key: item[key] for key in ("id", "num", "terms", "summary", "prereqs", "stars")
    }
    if item.get("named") and not generic(item["title"]):
        row["title"] = item["title"]
    return row


def _rows(db, course, *, pending=False, directory=False, page_ids=None):
    body = "''" if directory else "p.body"
    condition = ""
    if pending:
        if directory:
            condition = """AND NOT EXISTS(SELECT 1 FROM concept_pages m JOIN concepts c
                ON c.id=m.concept_id WHERE c.active AND m.page_id=p.id)"""
        else:
            condition = "AND coalesce(x.applied,0)=0"
    params = [course]
    if page_ids is not None:
        condition += " AND p.id IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(list(page_ids)))
    return db.execute(
        f"""SELECT p.id,p.file_id,p.num,p.title,p.filename,p.anchor,{body} AS body,f.path,f.root,
        EXISTS(SELECT 1 FROM active_questions q WHERE q.page_id=p.id AND q.label=''
          AND q.parent IS NULL) quiz,x.summary
        FROM active_pages p LEFT JOIN files f ON f.id=p.file_id
        LEFT JOIN page_maps x ON x.page_id=p.id WHERE p.course=? {condition} ORDER BY p.id""",
        params,
    )


def _groups(db, course, items, progress):
    """Match exact anchors, then compare distinctive n-grams via an inverted index."""
    features = {}
    index = defaultdict(set)
    result = []

    def remember(key, vector):
        features[key] = vector
        for word in vector:
            index[word].add(key)

    # Reuse compact signatures of earlier imports without reading old bodies.
    if items:
        for title, terms in db.execute(
            """SELECT c.title,json_extract(x.summary,'$.terms')
            FROM concepts c JOIN concept_pages cp ON cp.concept_id=c.id
            JOIN page_maps x ON x.page_id=cp.page_id JOIN active_pages p ON p.id=cp.page_id
            WHERE c.course=? AND c.active AND NOT c.locked AND c.origin='auto'
              AND x.applied AND NOT json_extract(x.summary,'$.named') GROUP BY c.id""",
            (course,),
        ):
            remember(_key(title), set(json.loads(terms)))
    for i, item in enumerate(items):
        if i % BATCH == 0:
            progress("reduce", i, len(items), item["filename"])
        key = _key(item["title"])
        vector = set(item["terms"])
        common = Counter(k for t in vector if len(index[t]) <= 48 for k in index[t])
        # Different formulas must never merge solely on accompanying prose.
        if (
            not item["named"]
            and key not in features
            and len(vector) >= 5
            and "=" not in key
        ):
            for other, n in common.most_common(5):
                if "=" not in other and n / len(vector | features[other]) >= 0.8:
                    key = other
                    break
        if not item["named"] and key not in features:
            remember(key, vector)
        result.append((key, item))
    return result


def _publish(db, course, groups, directory, revision):
    from . import index_scope, sprint

    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, "index", {})
    if index_scope._version(db, course) != revision:
        raise ValueError("Sources changed while indexing")
    existing = {}
    names = {}
    for r in db.execute(
        "SELECT * FROM concepts WHERE course=? AND active ORDER BY id", (course,)
    ):
        k = _key(r["title"])
        names[k] = r["id"]
        if r["origin"] == "auto" and not r["locked"]:
            existing[k] = r["id"]
        if directory and r["origin"] == "directory" and not r["locked"]:
            existing[(r["chapter"], r["section"], k)] = r["id"]
    new = {}
    for key, p in groups:
        pid = p["id"]
        if not db.execute(
            "SELECT 1 FROM active_pages WHERE course=? AND id=?", (course, pid)
        ).fetchone():
            continue
        if not directory:
            db.execute("UPDATE page_maps SET applied=1 WHERE page_id=?", (pid,))
        links = db.execute(
            """SELECT c.id,c.origin,c.locked FROM concept_pages m JOIN concepts c
                            ON c.id=m.concept_id WHERE c.active AND c.course=? AND m.page_id=?""",
            (course, pid),
        ).fetchall()
        if links:
            # A client may already have opened the fallback outline during indexing.
            for cid, origin, locked in links:
                if not locked and origin in ("directory", "source") and not directory:
                    db.execute(
                        """UPDATE concepts SET chapter=?,section=?,title=?,origin='auto'
                               WHERE id=?""",
                        (p["chapter"], p["section"], p["title"], cid),
                    )
                    existing.setdefault(key, cid)
                    names[key] = cid
                    new[cid] = p
            continue
        group = (p["chapter"], p["section"], key) if directory else key
        if group not in existing:
            cid = db.execute(
                """INSERT INTO concepts(course,chapter,section,title,stars,origin)
                VALUES(?,?,?,?,?,?)""",
                (
                    course,
                    p["chapter"],
                    p["section"],
                    p["title"],
                    p["stars"],
                    "directory" if directory else "auto",
                ),
            ).lastrowid
            existing[group] = cid
            names[key] = cid
            new[cid] = p
        else:
            cid = existing[group]
            db.execute(
                "UPDATE concepts SET stars=max(stars,?,2) WHERE id=? AND NOT locked",
                (p["stars"], cid),
            )
        db.execute("INSERT OR IGNORE INTO concept_pages VALUES(?,?,?)", (cid, pid, pid))
    for cid, p in new.items():
        parents = []
        for word in p["prereqs"]:
            parent = names.get(_key(word))
            if not parent or parent == cid or parent in parents:
                continue
            # Skip cycles introduced by conflicting handout annotations.
            if not db.execute(
                """WITH RECURSIVE deps(id) AS (SELECT ? UNION
                 SELECT j.value FROM deps d JOIN concepts c ON c.id=d.id,json_each(c.prereqs) j)
                 SELECT 1 FROM deps WHERE id=?""",
                (parent, cid),
            ).fetchone():
                parents.append(parent)
        db.execute(
            "UPDATE concepts SET prereqs=? WHERE id=?", (json.dumps(parents), cid)
        )
    # Retire empty, untouched auto-generated topics. A student's edits and
    # learning history outlive the source file, as do prerequisites in use.
    if groups:
        db.execute(
            """UPDATE concepts AS c SET active=0
          WHERE c.course=? AND c.active AND NOT c.locked AND NOT c.evergreen
          AND c.origin IN ('auto','directory','source') AND c.assessment=0
          AND c.mastery=0 AND c.mastery_level IS NULL
          AND NOT EXISTS (SELECT 1 FROM concept_pages cp JOIN active_pages p ON p.id=cp.page_id
                          WHERE cp.concept_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM concept_notes n WHERE n.concept_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM concept_messages m WHERE m.concept_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM srs_cards s WHERE s.course=c.course AND s.concept_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM tutor_sessions t WHERE t.course=c.course AND t.concept_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM courses h WHERE h.name=c.course AND h.practice_concept=c.id)
          AND c.id NOT IN (SELECT j.value FROM concepts d,json_each(d.prereqs) j
                           WHERE d.active AND d.course=?)""",
            (course, course),
        )
    if (
        new
        and not db.execute(
            "SELECT 1 FROM concepts WHERE course=? AND active AND stars=3", (course,)
        ).fetchone()
    ):
        db.execute(
            "UPDATE concepts SET stars=3 WHERE id=?",
            (max(new, key=lambda c: new[c]["stars"]),),
        )
    total = db.execute(
        "SELECT count(*) FROM concepts WHERE course=? AND active", (course,)
    ).fetchone()[0]
    return total


def build(
    db, course, mode="auto", progress=None, *, reoutline=False, cancel=None, appended_files=None
):
    if mode not in ("directory", "auto"):
        raise ValueError("Unknown indexing mode")
    progress = progress or (lambda *a: None)
    directory = mode == "directory"
    if reoutline and not directory:
        # Explicit local re-outlining must reconsider even applied pages. This
        # uses the same atomic lineage/undo publication as the online compiler.
        from .course_compiler import compile_course

        return compile_course(db, None, course, {}, progress, cancel or Event(), local=True)
    from . import index_scope

    revision = index_scope._version(db, course)
    progress("map", 0, 0, "")
    # Only page ids and compact map output survive the batch boundary.
    items = []
    batches = 0
    # Directory outlines and earlier AI publications may have concept links
    # without page_maps. An append must leave those pages and labels alone.
    page_ids = None
    if appended_files is not None:
        # Revised files can have links already (e.g. a locked concept was
        # relinked to its new source). Still map those new pages once.
        page_ids = [row[0] for row in db.execute(
            """SELECT p.id FROM json_each(?) files CROSS JOIN active_pages p
               ON p.file_id=files.value WHERE p.course=?""", (json.dumps(appended_files), course)
        )]
    elif not directory and db.execute(
        "SELECT 1 FROM concepts WHERE course=? AND active LIMIT 1", (course,)
    ).fetchone():
        page_ids = [row["id"] for row in outline.unassigned(db, course)]
    total = len(page_ids) if page_ids is not None else db.execute(
        """SELECT count(*) FROM active_pages p LEFT JOIN page_maps x ON x.page_id=p.id
                        WHERE p.course=? AND coalesce(x.applied,0)=0""",
        (course,),
    ).fetchone()[0]
    # Bound the initial local outline too. Subsequent incremental imports keep
    # the existing graph, notes, sessions and teacher-approved labels intact.
    if not directory and total > 128 and page_ids is None:
        from .course_compiler import compile_course

        return compile_course(db, None, course, {}, progress, cancel or Event(), local=True)
    rows = _rows(
        db, course, pending=directory or page_ids is None, directory=directory, page_ids=page_ids
    )
    layers = material_tier.source_layers(db, course)
    while batch := rows.fetchmany(BATCH):
        batches += 1
        for row in batch:
            if layers.get(row["file_id"]) == "ignore":
                continue
            progress("map", len(items), total, row["filename"])
            item = (
                json.loads(row["summary"])
                if row["summary"] and not directory
                else map_page(row, directory)
            )
            if not directory and generic(item["chapter"]):
                item["chapter"] = (
                    item["title"] if not generic(item["title"]) else "课程导读"
                )
            items.append(item)
    if not directory:
        for start in range(0, len(items), BATCH):
            batch = items[start : start + BATCH]
            progress("map", len(items), total, batch[-1]["filename"])
            db.executemany(
                "INSERT OR IGNORE INTO page_maps(page_id,summary) VALUES(?,?)",
                [(p["id"], json.dumps(p, ensure_ascii=False)) for p in batch],
            )
            db.commit()
    groups = (
        [(_key(p["title"]), p) for p in items]
        if directory
        else _groups(db, course, items, progress)
    )
    progress("reduce", len(items), len(items), "")
    progress("publish", 0, 1, "")
    n = _publish(db, course, groups, directory, revision)
    result = dict(
        mode=mode,
        pages=len(items),
        batches=batches,
        concepts=n,
        trace=[dict(kind="page", page_id=p["id"], num=p["num"]) for p in items[:8]]
        or [dict(kind="local")],
    )
    from .operations import publish_index
    publish_index(db, course, result)
    progress("publish", 1, 1, "")
    return result


def tree(db, course, *, validate=None):
    exam, mode = db.execute(
        "SELECT exam,study_mode FROM courses WHERE name=?", (course,)
    ).fetchone()
    days = priority.exam_days(exam)
    emergency = days is not None and 0 <= days <= 3
    return course_cache.snapshot(
        db, course, "tree", (emergency,), lambda: _tree(db, course, emergency, mode), validate=validate
    )


def progression(db, course):
    """Flatten the chapter/section order without ever materializing page lists."""
    exam, mode = db.execute("SELECT exam,study_mode FROM courses WHERE name=?", (course,)).fetchone()
    days = priority.exam_days(exam)
    emergency = days is not None and 0 <= days <= 3

    def compute():
        from .classroom import ordered
        chapters = {}
        for node in outline.navigation(db, course, emergency, mode):
            sections = chapters.setdefault(node["chapter"], {})
            sections.setdefault(node["section"] or node["chapter"], []).append(node)
        flat = [n for chapter in chapters.values() for section in chapter.values() for n in section]
        return [n["id"] for n in ordered(db, course, flat)]

    return course_cache.snapshot(db, course, "progression", (emergency, mode), compute)


def _tree(db, course, emergency, mode):
    # Navigation needs ordered IDs and headings, not placement, quiz
    # reservations, verification state or chapter coverage.
    chapters = {}
    mapped = defaultdict(list)
    for cid, pid in db.execute(
        """SELECT m.concept_id,m.page_id FROM concepts c
           JOIN concept_pages m ON m.concept_id=c.id
           JOIN active_pages p ON p.id=m.page_id AND p.course=c.course
           WHERE c.course=? AND c.active ORDER BY c.id,m.position,m.page_id""",
        (course,),
    ):
        mapped[cid].append(pid)
    for node in outline.navigation(db, course, emergency, mode):
        sections = chapters.setdefault(node["chapter"], {})
        concepts = sections.setdefault(node["section"] or node["chapter"], [])
        concepts.append(
            {k: node[k] for k in ("id", "title", "stars", "prereqs", "study_stage",
                                  "importance_hint") if k in node}
            | dict(pages=mapped[node["id"]])
        )
    return dict(
        chapters=[
            dict(title=c, sections=[dict(title=s, concepts=q) for s, q in rows.items()])
            for c, rows in chapters.items()
        ]
    )


def edit(db, course, args):
    cid = args["id"]
    if type(cid) is not int:
        raise ValueError("Integer id required")
    learn.topic(db, course, cid)
    changes = {}
    for k in ("chapter", "section", "title", "stars", "prereqs"):
        if k not in args:
            continue
        v = args[k]
        if k == "prereqs":
            if not isinstance(v, list) or any(type(x) is not int for x in v):
                raise ValueError("Expected prerequisite ids")
            for x in v:
                learn.topic(db, course, x)
            v = json.dumps(list(dict.fromkeys(v)))
        elif k == "stars":
            if type(v) is not int or v not in (1, 2, 3):
                raise ValueError("Invalid stars")
        elif not isinstance(v, str) or not 0 < len(v.strip()) <= 240:
            raise ValueError("Invalid label")
        changes[k] = v
    if not changes:
        raise ValueError("No changes")
    db.execute(
        "UPDATE concepts SET locked=1,"
        + ",".join(k + "=?" for k in changes)
        + " WHERE id=?",
        (*changes.values(), cid),
    )
    outline.overview(db, course)
    return learn.topic(db, course, cid)


def _combine(mapped, nodes, allowed):
    if not isinstance(nodes, list) or not nodes:
        raise ValueError("Expected concepts")
    seen = set()
    for node in nodes:
        if not isinstance(node, dict) or not all(
            isinstance(node.get(k), str) and 0 < len(node[k].strip()) <= 240
            for k in ("title", "chapter")
        ):
            raise ValueError("Invalid labels")
        name = node["title"]
        section = node.get("section", node["chapter"])
        if (
            name in seen
            or not isinstance(section, str)
            or not 0 < len(section.strip()) <= 240
            or type(node.get("stars")) is not int
            or not 1 <= node["stars"] <= 3
            or not isinstance(node.get("pages"), list)
            or not node["pages"]
            or any(type(p) is not int or p not in allowed for p in node["pages"])
            or not isinstance(node.get("prereqs"), list)
            or any(not isinstance(x, str) for x in node["prereqs"])
        ):
            raise ValueError("Invalid concept")
        seen.add(name)
        if name not in mapped:
            mapped[name] = node
        else:
            old = mapped[name]
            old["pages"].extend(node["pages"])
            old["stars"] = max(old["stars"], node["stars"])
            old["prereqs"] = list(dict.fromkeys(old["prereqs"] + node["prereqs"]))


def merge(data, course, cancel, args):
    """Keep the v3 prompt-export contract. Large online requests use one plan."""
    result = {}
    try:
        mapped = {}
        ids = set()
        with closing(connect(data)) as db:
            from . import ai_index, index_scope, structured

            if type(args.get("force_recompute", False)) is not bool:
                raise ValueError("Invalid force_recompute")
            size = db.execute(
                "SELECT count(*) FROM active_pages WHERE course=?", (course,)
            ).fetchone()[0]
            if not args.get("offline") and (
                size > 48 or "preview_token" in args
                or (not args.get("force_recompute") and index_scope.select_pages(db, course, False)[1] is not None)
            ):
                report = ai_index.build(db, data, course, args, cancel=cancel)
                route, _ = providers.route_for(providers.settings(data), "index")
                return dict(
                    provider=route if report["mode"] == "ai" else "offline",
                    warning=report["warning"],
                    trace=report["trace"],
                    index=report,
                    data=outline.overview(db, course),
                )
            summaries = ai_index._summaries(db, course)
            vocabulary = [s["title"][:40] for s in summaries if "title" in s][:48]
            for start in range(0, len(summaries), BATCH):
                pages = summaries[start : start + BATCH]
                result = providers.run(
                    data,
                    "merge",
                    dict(
                        pages=pages,
                        vocabulary=vocabulary,
                        catalog=[(n["chapter"], n["title"]) for n in mapped.values()][
                            :64
                        ],
                    ),
                    cancel,
                    instruction=cards.INSTRUCTIONS["merge"]
                    + "根据全课 vocabulary 及已编 catalog 统一命名。禁用资料类型、文件名和目录名作章节。",
                    offline=bool(args.get("offline")),
                )
                if result["provider"] == "offline" or result.get("partial") or cancel.is_set():
                    return result
                allowed = {p["id"] for p in pages}
                nodes = structured.parse(result["text"], list_key="concepts").get("concepts")
                _combine(mapped, nodes, allowed)
                if any(generic(n["chapter"]) or providers.suspicious(n) for n in nodes):
                    raise ValueError("Invalid subject label")
                ids.update(allowed)
        if not ids:
            raise LookupError("Empty course")
        with closing(connect(data)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if summaries != ai_index._summaries(db, course):
                raise ValueError("Course changed during merge")
            if cancel.is_set():
                return dict(error="Cancelled")
            nodes = list(mapped.values())
            edges = [n["prereqs"][:] for n in nodes]
            ai_index.prune_edges(nodes)
            if edges != [n["prereqs"] for n in nodes]:
                result.update(
                    warning="已略过循环或缺少对应考点的先修关系，请核对原文。",
                    raw_output=providers.safe_output(result.get("text")),
                    repaired=True,
                )
            result["data"] = outline.replace(db, course, nodes, ids)
            if cancel.is_set():
                db.rollback()
                return dict(error="Cancelled")
            from .operations import begin_commit
            begin_commit()
    except (ValueError, TypeError, KeyError, AttributeError):
        result.update(error_code="schema_parse", raw_output=providers.safe_output(result.get("text")))
        result["error"] = "章节结构无效、引用不匹配或资料已变化，原目录已保留。"
    return result
