"""Exam priorities and conceptual links over the live, course-scoped graph."""

from collections import defaultdict
from datetime import UTC, datetime
from html import unescape
import json
import re
import unicodedata

from . import content_hygiene as hygiene, course_cache, material_tier, operations, outline
from . import providers, public_text, source_refs, sprint, structured, verification
from .lexical import EXAM_FOCUS as _FOCUS
from .graph import graph
from .graph_trace import _STOP
from .providers.response_cache import digest


TASK = "logic_canvas_generate"
WEIGHTS = ("core", "key", "context")
RELATIONS = ("prereq", "contrast", "cause", "system", "apply")
_SOLUTION = re.compile(
    r"答案|演讲者备注|讲者备注|(?:题解|解析|解答|正确选项)\s*[:=|‐‑–—为是-]|"
    r"\b(?:speaker\s*notes?|answer\s*keys?)\b|"
    r"\b(?:answers?|solutions?|explanation|analysis)\s*(?:[:=|‐‑–—-]|(?:is|are)\b)",
    re.I,
)
INSTRUCTION = """根据提供的课程概念和公开原文，分析考试轻重和跨章逻辑。只返回 JSON。
优先参考明确的考试重点，否则依据课程星级、原题数、先修关系推断，不能声称一定会考。
只用所给整数 id。每个概念解释判断依据和理解思路。只连接有明确依据的概念，优先跨章。
关系按先修到后续、对照、原因到结果、体系、原理到应用分别标记。不要返回答案、链接或引文。
{"nodes":[{"id":1,"exam_weight":"core|key|context","weight_reason":"依据","logic_summary":"理解思路"}],
"edges":[{"source":1,"target":2,"relation":"prereq|contrast|cause|system|apply","label":"短标签","rationale":"联系依据"}]}"""


def route(data, args):
    """Check admission and again in the worker. The transport pins this same route."""
    if any(type(args.get(k, False)) is not bool for k in ("offline", "local_only", "force")):
        raise ValueError("Invalid canvas options")
    if args.get("offline") or args.get("local_only"):
        return None
    target = providers._model_route(data, TASK)
    if target["provider"] == "offline":
        return None
    if args.get("route_token") != target["profile"]:
        raise providers.RouteChanged()
    return target


def _public(text):
    return material_tier.public_text(public_text.visible((text or "").partition(public_text.NOTES)[0]))


def _solution(line):
    # Detect emphasis, entities and invisible delimiters without modifying
    # the literal quote whose offsets will be verified against the source.
    normalized = unicodedata.normalize("NFKC", unescape(line))
    plain = re.sub(r"<[^>]*>|[*_~\x60\\\u200b-\u200f\ufeff]", "", normalized)
    return _SOLUTION.search(plain) or _SOLUTION.search("".join(plain.split()))


def _passage(body, title):
    """Stop before questions, table keys and solutions, including legacy imports."""
    first = heading = ""
    for line in re.split(r"\n|(?<=[。！？])|(?<=[.!?])\s+", body):
        line = line.strip()
        category = hygiene.kind(line, titles=(title,))
        if _STOP.search(line) or _solution(line) or category == "question":
            break
        if not 2 <= len(line) <= 240 or category in ("boilerplate", "filler"):
            continue
        if category == "heading" or line.startswith(("Anchor:", "锚点：")):
            heading = heading or line
            continue
        if not first:
            first = line
        if line != title and title in line:
            return line
    return first or heading


def _sources(db, course, topics):
    pool = verification.teaching_pool(db, course)
    layers = material_tier.source_layers(db, course)
    focus = _public(db.execute("SELECT focus FROM courses WHERE name=?", (course,)).fetchone()[0])
    marked, points = set(), set()
    evidence = defaultdict(lambda: dict(questions=0, t0=0, source_ref=None))
    revisions = []
    for row in db.execute(
        """SELECT p.id,p.file_id,p.filename,p.title,p.ocr,x.revision,x.may_focus,
                  m.concept_id cid,f.hash,coalesce(t.tier,'T2') tier,
                  (SELECT count(*) FROM active_questions q WHERE q.page_id=p.id
                   AND q.course=c.course AND q.parent IS NULL AND q.label=''
                   AND (q.concept_id IS NULL OR q.concept_id=c.id)) practice
           FROM concepts c JOIN concept_pages m ON m.concept_id=c.id
           JOIN active_pages p ON p.id=m.page_id AND p.course=c.course
           JOIN page_signals x ON x.page_id=p.id
           LEFT JOIN files f ON f.id=p.file_id AND f.course=p.course
           LEFT JOIN file_tiers t ON t.file_id=p.file_id AND t.course=p.course
           WHERE c.course=? AND c.active
             AND NOT EXISTS (SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id)
           ORDER BY c.id,m.position,p.id""", (course,),
    ):
        cid, pid = row["cid"], row["id"]
        if layers.get(row["file_id"]) == "ignore":
            continue
        protected = pid in pool.pages or pid in pool.invalid_pages
        revisions.append((cid, pid, row["file_id"], row["filename"], row["hash"], row["title"],
                          row["revision"], row["tier"], row["practice"], protected))
        info = evidence[cid]
        info["questions"] += row["practice"]
        info["t0"] += row["tier"] == "T0"
        if protected or row["ocr"]:
            continue
        named = _FOCUS.search(row["filename"] or "")
        if info["source_ref"] is not None and not named and not row["may_focus"]:
            continue
        page = db.execute(
            "SELECT filename,body,anchor FROM active_pages WHERE course=? AND id=?", (course, pid)
        ).fetchone()
        body = _public(source_refs.public_body(page))
        title = topics[cid]["title"]
        if named or _FOCUS.search(body):
            marked.add(cid)
            # A dedicated exam outline can name concepts on different pages.
            # Match exact list entries so "加速度" does not mark "速度" by accident.
            for line in body.splitlines():
                if named or _FOCUS.search(line):
                    points.update(part.strip(" -•#") for part in re.split(r"[:：、,，;；。]", _FOCUS.sub("", line)))
        if info["source_ref"] is not None:
            continue
        quote = _passage(body, title)
        if (not quote and body == page["body"] and title == _public(page["anchor"])
                and len(title) <= 160 and hygiene.symbolic_formula(title)):
            # Question-only slides sometimes have a separate public formula.
            # bind() verifies the anchor field alongside body/OCR restrictions.
            quote = title
        if quote:
            ref = source_refs.bind(db, course, dict(page_id=pid, quote=quote), pool=pool)
            if ref["verified"]:
                info["source_ref"] = ref
    for cid, topic in topics.items():
        if (topic["title"] in points or _FOCUS.search(topic["title"]) or _FOCUS.search(topic["chapter"])
                or focus and hygiene.matches_topic(focus, topic["title"])):
            marked.add(cid)
    return evidence, marked, digest((focus, revisions))


def _weight(topic, info, marked, prerequisite):
    stars = topic["stars"] or 1
    if topic["id"] in marked:
        return "core", "课程资料或复习范围明确标注了这个考点。"
    reasons = []
    if info["t0"]:
        reasons.append(f"关联 {info['t0']} 页 T0 重点资料")
    if info["questions"]:
        reasons.append(f"对应 {info['questions']} 道原题")
    if prerequisite:
        reasons.append("后续小节的先修知识")
    if not marked and (info["t0"] or info["questions"] >= 3 or stars == 3):
        weight = "core"
    elif reasons or stars >= 2:
        weight = "key"
    else:
        weight = "context"
    return weight, " · ".join([f"大纲 {stars} 星", *reasons])


def _edge(nodes, source, target, relation, label, rationale):
    return dict(id=f"{relation}-{source}-{target}", source=source, target=target, relation=relation,
                label=label, rationale=rationale, cross_chapter=nodes[source]["chapter"] != nodes[target]["chapter"])


def _project(db, course, structure):
    topics = {n["id"]: n for n in structure["nodes"]}
    evidence, marked, pages = _sources(db, course, topics)
    revision = digest((pages, [(i, t["title"], t["chapter"], t["stars"]) for i, t in topics.items()],
                       structure["edges"]))
    clusters, nodes, edges = {}, {}, {}
    parents = defaultdict(list)
    for link in structure["edges"]:
        a, b = link["source"], link["target"]
        parents[b].append(topics[a]["title"])
        edges[a, b] = _edge(topics, a, b, "prereq", "先修", f"大纲将「{topics[a]['title']}」列为「{topics[b]['title']}」的前置知识。")
    prerequisites = {a for a, _ in edges}
    previous, names = {}, {}
    for cid, topic in topics.items():
        title, chapter = topic["title"], topic["chapter"]
        cluster = clusters.setdefault(chapter, dict(id=f"chapter-{cid}", title=chapter))
        info = evidence[cid]
        weight, reason = _weight(topic, info, marked, cid in prerequisites)
        ref = info["source_ref"]
        if parents[cid]:
            summary = f"先复习「{'、'.join(parents[cid][:3])}」，再梳理它们在「{title}」中的作用。"
        elif ref:
            summary = hygiene.sheet_text(ref["quote"]) or title
        else:
            summary = f"用自己的话解释「{title}」，再举一个本章中的例子。"
        nodes[cid] = dict(id=cid, title=title, chapter=chapter, cluster_id=cluster["id"],
                          exam_weight=weight, weight_reason=reason, logic_summary=summary, source_ref=ref)
        # A flat outline has no prerequisites. Link neighbouring sections and
        # repeated terms without asserting a causal or prerequisite relation.
        peer = names.setdefault(title, cid)
        if topics[peer]["chapter"] != chapter and (peer, cid) not in edges and (cid, peer) not in edges:
            edges[peer, cid] = _edge(topics, peer, cid, "contrast", "跨章对照", f"对照两章中「{title}」的使用条件。")
        prior = previous.get(chapter)
        if prior and not parents[cid] and (cid, prior) not in edges:
            edges[prior, cid] = _edge(topics, prior, cid, "system", "同章", "两节在本章中相邻，可一起梳理。")
        previous[chapter] = cid
    return dict(course=course, scope_id=structure["scope_id"], source_revision=revision,
                generated_at=datetime.now(UTC).isoformat(), mode="fallback", stale=False,
                exam_focus_detected=bool(marked), clusters=list(clusters.values()),
                nodes=list(nodes.values()), edges=list(edges.values()))


def _text(value, limit=160):
    if not isinstance(value, str) or len(value) > limit or re.search(r"<[^>]*>", value) or _solution(value):
        return ""
    try:
        cleaned = structured.clean_field(hygiene.sheet_text(_public(value)), citations=set())
        return "" if _solution(cleaned) else cleaned
    except ValueError:
        return ""


def _annotations(text, valid_ids):
    """The model controls only short explanations, weights and labelled links."""
    if not isinstance(text, str) or len(text) > 250_000:
        return None
    try:
        result = structured.parse(text)
    except ValueError:
        return None
    if any(result.get(k) for k in ("error", "error_code", "partial", "fallback", "degraded")):
        return None
    nodes, edges = {}, {}
    if isinstance(result.get("nodes"), list):
        for row in result["nodes"]:
            if not isinstance(row, dict):
                continue
            cid = row.get("id")
            if type(cid) is not int or cid not in valid_ids or cid in nodes or row.get("exam_weight") not in WEIGHTS:
                continue
            reason, summary = _text(row.get("weight_reason")), _text(row.get("logic_summary"), 240)
            if reason and summary:
                nodes[cid] = dict(id=cid, exam_weight=row["exam_weight"], weight_reason=reason, logic_summary=summary)
    if isinstance(result.get("edges"), list):
        for row in result["edges"]:
            if not isinstance(row, dict):
                continue
            a, b, relation = row.get("source"), row.get("target"), row.get("relation")
            if (type(a) is not int or type(b) is not int or a not in valid_ids or b not in valid_ids
                    or a == b or (a, b) in edges or relation not in RELATIONS
                    or relation in ("contrast", "system") and (b, a) in edges):
                continue
            label, rationale = _text(row.get("label"), 24), _text(row.get("rationale"))
            if label and rationale:
                edges[a, b] = dict(source=a, target=b, relation=relation, label=label, rationale=rationale)
            if len(edges) >= 3 * len(valid_ids):
                break
    if nodes or edges:
        return dict(nodes=list(nodes.values()), edges=list(edges.values()))


def _apply(canvas, annotations, generated_at):
    nodes = {n["id"]: n for n in canvas["nodes"]}
    links = {(e["source"], e["target"]): e for e in canvas["edges"]}
    for node in annotations["nodes"]:
        nodes[node["id"]].update(node)
    for edge in annotations["edges"]:
        pair = edge["source"], edge["target"]
        # Keep the fallback ID and layout when the model describes the same
        # undirected relationship with its endpoints in the opposite order.
        if edge["relation"] in ("contrast", "system") and links.get(pair[::-1], {}).get("relation") == edge["relation"]:
            pair = pair[::-1]
            edge = dict(edge, source=pair[0], target=pair[1])
        if pair in links and links[pair]["relation"] == "prereq" and edge["relation"] != "prereq":
            continue
        links[pair] = _edge(nodes, **edge)
    return dict(canvas, generated_at=generated_at, mode="ai", stale=False, edges=list(links.values()))


def read(db, course, *, local=False):
    structure = graph(db, course, structure_only=True)
    canvas = course_cache.snapshot(db, course, "logic_canvas", structure["scope_id"],
                                   lambda: _project(db, course, structure))
    for node, live in zip(canvas["nodes"], structure["nodes"], strict=True):
        node.update({k: live[k] for k in ("status", "mastery_level", "fsrs_due_count")})
    key = course, canvas["scope_id"], canvas["source_revision"]
    cached = db.execute("""SELECT generated_at,payload FROM logic_canvas_cache
                           WHERE course=? AND scope_id=? AND source_revision=?""", key).fetchone()
    if cached:
        if not local and (data := _annotations(cached["payload"], {n["id"] for n in canvas["nodes"]})):
            return _apply(canvas, data, cached["generated_at"])
    else:
        canvas["stale"] = bool(db.execute(
            "SELECT 1 FROM logic_canvas_cache WHERE course=? AND scope_id=? LIMIT 1", key[:2],
        ).fetchone())
    return canvas


def _material(canvas, budget):
    # Send neither review history nor raw pages, question banks, paths, chapter
    # labels (which can be paths) or learner notes. Only public spans supply prose.
    payload = dict(exam_focus_detected=canvas["exam_focus_detected"], nodes=[])
    remaining = min(budget, 64_000) - 64
    for node in sorted(canvas["nodes"], key=lambda n: WEIGHTS.index(n["exam_weight"])):
        ref = node["source_ref"]
        if not ref:
            continue
        quote = _text(ref["quote"], 240)
        title = _text(node["title"])
        row = dict(id=node["id"], chapter=node["cluster_id"], text=quote,
                   title=title if title in quote else "", evidence=node["weight_reason"])
        cost = len(json.dumps(row, ensure_ascii=False)) + 2
        if quote and cost <= remaining:
            payload["nodes"].append(row)
            remaining -= cost
    return payload


def generate(db, data, canvas, args, cancel):
    target = route(data, args)
    if cancel.is_set():
        raise ValueError("Cancelled")
    course = canvas["course"]
    if any(args.get(k, canvas[k]) != canvas[k] for k in ("scope_id", "source_revision")):
        raise ValueError("Canvas source changed")
    if not target or canvas["mode"] == "ai" and not args.get("force"):
        return canvas
    payload = _material(canvas, target["budget"])
    if not payload["nodes"]:
        return dict(canvas, warning="没有可核对的公开原文，已使用本机整理。")
    operations.progress("generating", 0, 1, "")
    response = providers.run(data, TASK, payload, cancel, instruction=INSTRUCTION,
                             expected_route=target, bypass_cache=True)
    if cancel.is_set():
        raise ValueError("Cancelled")
    annotations = None
    if (response.get("provider") == target["provider"] and not response.get("error")
            and not response.get("error_code") and not response.get("partial")):
        annotations = _annotations(response.get("text"), {n["id"] for n in payload["nodes"]})
    db.execute("BEGIN IMMEDIATE")
    sprint.guard(db, course, TASK, args)
    current = read(db, course, local=bool(annotations))
    if (any(current[k] != canvas[k] for k in ("scope_id", "source_revision"))
            or outline.needs_index(db, course)):
        raise ValueError("Canvas source changed")
    if not annotations:
        return dict(current, warning="模型未返回可用的新关联，已保留当前画布。")
    if route(data, args) != target:
        raise providers.RouteChanged()
    generated = datetime.now(UTC).isoformat()
    if cancel.is_set():
        raise ValueError("Cancelled")
    operations.begin_commit()
    db.execute("""INSERT OR REPLACE INTO logic_canvas_cache
                  (course,scope_id,source_revision,generated_at,payload) VALUES(?,?,?,?,?)""",
               (course, current["scope_id"], current["source_revision"], generated,
                json.dumps(annotations, ensure_ascii=False)))
    db.execute("DELETE FROM logic_canvas_cache WHERE course=? AND scope_id=? AND source_revision!=?",
               (course, current["scope_id"], current["source_revision"]))
    return _apply(current, annotations, generated)
