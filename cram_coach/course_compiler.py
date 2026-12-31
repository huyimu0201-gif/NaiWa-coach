"""A source-scoped textbook plan, then compact assignments against that fixed plan.

The model sees no paths, answers or database keys. Source aliases and question
ownership are expanded locally, after all model I/O, in one graph transaction.
"""

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from hashlib import sha256
import heapq
import json
from pathlib import PurePosixPath
import re

from . import ai_index, indexing, index_scope, material_tier, operations, outline, structured

MAX_TOPICS = 64
MAX_BATCH = 128
PLAN = """你是课程主编。通览本课程的全局词频与代表材料，先编出一部教材的统一章节骨架。
pages 是各知识点和题目的代表性片段。q=1 是真实题干。w 越大表示真题、考试重点或重复出现的证据越多。
按先修关系从基础概念、核心考点到综合应用和案例逐步展开。合并同义概念，相关考点归入同一章。
章名、考点名简洁，去除重复编号、版本和装饰前缀。真题高频或明确标为重点的主题优先给 3 星。
章名和考点名都必须是具体的学科内容，严禁按文件、文件夹、课件、PPT、讲义、法规、题库、
笔记或其他资料类型分章。仅输出一个 JSON 对象
{"concepts":[{"chapter":"章名","title":"唯一考点名","stars":3,"prereqs":["前面的考点名"]}]}。
章内可含多个考点。通常 4–12 章，考点总数不超过 limit，资料少时宁少勿凑。stars 为 1–3。
不要输出页码、例题、说明或答案。"""
ASSIGN = """把 pages 的材料片段和题干按学科含义归到既有考点。catalog 每行是[编号,章名,考点名]。
忽略资料形式和顺序。每项选一个最直接的考点，不得创建新章、解题或改写题干。
仅返回 JSON 对象 {"assign":[[片段id,考点编号],...]}，每个输入 id 恰好出现一次，两个编号都用整数。"""
MERGE = """将 pages 中的新增片段并入现有课程。skeleton 每行是[章名,考点名]。
遇到已有考点请原样使用其章名和考点名。仅在没有合适考点时新增，尽量沿用原章名。
每个片段 id 恰好分配一次，不要输出没有新增片段的考点，不要改写旧目录。
只返回 JSON 对象 {"concepts":[{"chapter":"章名","title":"考点名","stars":2,
"prereqs":["先修考点名"],"pages":[1,2]}]}。stars 为 1–3。禁止使用文件名或路径。"""


def needed(db, course):
    # Do not make the size cutoff depend on local map batch tuning.
    rows = db.execute(
        """SELECT p.file_id,EXISTS(SELECT 1 FROM active_questions q
        WHERE q.page_id=p.id AND q.label='' AND q.parent IS NULL) bank
        FROM active_pages p WHERE p.course=? LIMIT 17""",
        (course,),
    ).fetchall()
    return len(rows) > 16 or len({r[0] for r in rows}) > 1 or any(r[1] for r in rows)


def _compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _digest(value):
    return sha256(_compact(value).encode()).hexdigest()


def _clean(value):
    return " ".join(re.sub(r"[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]", "", value).split())


@dataclass(slots=True)
class Unit:
    title: str
    cue: str
    role: str
    weight: int
    parents: list[str]
    pages: list[int] = field(default_factory=list)
    questions: list[int] = field(default_factory=list)
    chapter: str = ""
    stars: int = 1

    def describe(self, number, width=76):
        text = self.cue
        if self.title and self.title not in text[:32]:
            text = f"{self.title} · {text}"
        if self.parents:
            text = f"{self.title} ← {', '.join(self.parents)} · {self.cue}"
        return dict(
            id=number, text=text[:width], w=min(20, self.weight + len(self.pages) - 1)
        )


@dataclass
class Sources:
    units: dict[str, Unit] = field(default_factory=dict)
    numbers: dict[int, int] = field(default_factory=dict)
    mapped: dict[int, str] = field(default_factory=dict)
    blocked: set[int] = field(default_factory=set)
    excluded: int = 0

    def add(self, key, unit, pid, qid=None):
        canonical = self.units.setdefault(key, unit)
        canonical.pages.append(pid)
        if unit.weight > canonical.weight:
            canonical.weight = unit.weight
        canonical.stars = max(canonical.stars, unit.stars)
        if unit.role == "lecture":
            canonical.role = unit.role
        if qid is not None:
            canonical.questions.append(qid)


def _collect(db, course, cancel, *, local=False, page_ids=None):
    """Read active pages only. Never query solutions, analysis or attempted answers."""
    layers = material_tier.source_layers(db, course)
    tiers = dict(
        db.execute("SELECT file_id,tier FROM file_tiers WHERE course=?", (course,))
    )
    questions = defaultdict(list)
    selected = "" if page_ids is None else " AND page_id IN (SELECT value FROM json_each(?))"
    for row in db.execute(
        f"""SELECT id,page_id,stem,options,frequency FROM active_questions
        WHERE course=? AND label='' AND parent IS NULL {selected} ORDER BY id""",
        (course,) if page_ids is None else (course, json.dumps(list(page_ids))),
    ):
        questions[row["page_id"]].append(row)
    sources = Sources()
    for row in indexing._rows(db, course, page_ids=page_ids):
        if cancel.is_set():
            raise ValueError("Cancelled")
        pid, fid = row["id"], row["file_id"]
        role = layers.get(fid, "reference")
        if role == "ignore":
            sources.excluded += 1
            continue
        sources.numbers[pid] = row["num"]
        body = row["body"] or ""
        page = row
        if questions[pid]:
            # On mixed pages only the actual lecture before the first item
            # may be submitted in addition to the individual public stems.
            # Without a reliable boundary the independent questions suffice.
            first = questions[pid][0]["stem"] or ""
            prefix = body.partition(first)[0] if first and first in body else ""
            prefix = material_tier.public_text(prefix)
            prefix = re.sub(
                r"(?:Q(?:uestion)?\s*[:：]|\d+[.、])\s*$", "", prefix, flags=re.I
            )
            label = re.search(r"(?im)^\s*(?:Anchor|锚点)\s*[:：]\s*(.+)$", prefix)
            page = dict(row, body=prefix, anchor=label[1] if label else row["title"])
        item = indexing.map_page(page)
        sources.mapped[pid] = _compact(item)
        title = _clean(item["title"]) if item["named"] else ""
        # Only the offline planner may use the cleaned subject in a file stem.
        # Keep these hints out of the preview, outbound requests and AI cache.
        if local and not title and not questions[pid]:
            stem = PurePosixPath(row["filename"]).stem
            subject = indexing.subject_label(stem)
            if subject != stem and subject == item["title"] and not indexing.generic(subject):
                title = subject
        if indexing.generic(title):
            title = ""
        final = tiers.get(fid) == "T0"
        if questions[pid]:
            for qid, _, stem, options, frequency in questions[pid]:
                # Do not use only the page title. A real exam page often spans
                # multiple chapters. Collapse exact repeats but keep every id.
                cue = _clean(material_tier.public_text(stem))
                options = _clean(material_tier.public_text(options))
                key = _digest(("q", cue, options))
                weight = (7 if final else 4) + min(6, max(1, frequency or 1))
                sources.add(
                    key,
                    Unit(title[:32], f"{cue} {options}"[:200], "bank", weight, [],
                         stars=3 if final or (frequency or 1) > 1 else 2),
                    pid,
                    qid,
                )
            if role != "lecture" or not page["body"].strip():
                continue
        cue = _clean(" · ".join(item["summary"]))
        if not cue and not title:
            sources.blocked.add(pid)
            continue
        key = _digest(("p", _clean(page["body"]) or title))
        weight = max(item["stars"], 3 if role == "lecture" else 1, 6 if final else 1)
        chapter = item["chapter"] if local and item["named"] else ""
        sources.add(key, Unit(
            title[:56], cue[:240], role, weight, item["prereqs"],
            chapter=chapter[:56], stars=3 if final else item["stars"],
        ), pid)
    return sources


def _representatives(units):
    """A weighted vocabulary over *all* units plus diverse exemplars, not a prefix."""
    words = Counter()
    best = {}
    for i, unit in enumerate(units):
        weight = min(20, unit.weight + len(unit.pages) - 1)
        terms = list(dict.fromkeys(indexing._terms(f"{unit.title} {unit.cue}")))
        for word in terms[:40]:
            words[word] += weight
            if word not in best or units[best[word]].weight < unit.weight:
                best[word] = i
    seen = set()
    # Reserve representation across roles as well as across the corpus.
    by_role = defaultdict(list)
    for i, unit in enumerate(units):
        by_role[unit.role].append(i)
    ordered = []
    for role in ("lecture", "bank", "reference"):
        picks = by_role[role]
        if picks:
            ordered.append(max(picks, key=lambda i: units[i].weight))
    ordered.extend(best[w] for w, _ in words.most_common(32))
    # Interleave the entire corpus, even when many terms share the same top page.
    stride = max(1, (len(units) + 63) // 64)
    ordered.extend(range(0, len(units), stride))
    ordered.extend(range(len(units)))
    result = []
    for i in ordered:
        if i not in seen:
            seen.add(i)
            result.append(i)
    return words.most_common(40), result


def _plan_request(units, budget):
    terms, order = _representatives(units)
    limit = min(MAX_TOPICS, max(1, budget // 140), len(units))
    payload = dict(
        protocol="course-v1",
        stage="map",
        limit=limit,
        size=len(units),
        terms=terms[: budget // 250],
        pages=[],
    )
    room = budget - len(_compact(payload))
    for i in order[:MAX_BATCH]:
        entry = units[i].describe(i + 1, min(320, budget // 125))
        if units[i].questions:
            entry["q"] = 1
        room -= len(_compact(entry)) + 1
        if room < 0:
            break
        payload["pages"].append(entry)
    if not payload["pages"]:
        raise ai_index.Unavailable("模型上下文预算不足，请提高上下文上限")
    return payload


def _plan(obj):
    """Normalize reusable topics, retaining valid forward references and subgraphs."""
    entries = obj.get("concepts")
    if not isinstance(entries, list) or not 0 < len(entries) <= MAX_TOPICS * 2:
        raise ValueError("Invalid plan")
    topics = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        try:
            chapter = structured.clean_field(entry.get("chapter"))
            title = structured.clean_field(entry.get("title"))
            stars = structured.integer(entry.get("stars", 2))
        except ValueError:
            continue
        chapter, title = map(indexing.subject_label, (_clean(chapter), _clean(title)))
        if (
            indexing.generic(chapter)
            or indexing.generic(title)
            or max(len(title), len(chapter)) > 120
            or stars not in (1, 2, 3)
        ):
            continue
        deps = entry.get("prereqs", entry.get("prerequisites", []))
        if not isinstance(deps, list):
            deps = [deps]
        parents = [indexing._key(indexing.subject_label(v)) for v in deps if isinstance(v, str)]
        key = indexing._key(title)
        if key in topics:
            topics[key]["stars"] = max(stars, topics[key]["stars"])
            topics[key]["prereqs"].extend(parents)
            continue
        topics[key] = dict(
            title=title,
            chapter=chapter,
            stars=stars,
            prereqs=parents,
        )
    if not topics or len(topics) > MAX_TOPICS:
        raise ValueError("Invalid plan")
    for topic in topics.values():
        topic["prereqs"] = [topics[k]["title"] for k in topic["prereqs"] if k in topics]
    nodes = list(topics.values())
    ai_index.prune_edges(nodes)
    return {"concepts": nodes}


def _assignment(obj, pending, size):
    """Only unambiguous in-batch pairs can settle a source."""
    pairs = obj.get("assign")
    if not isinstance(pairs, list):
        raise ValueError("Expected assignments")
    result, conflict = {}, set()
    for pair in pairs:
        if not isinstance(pair, list) or len(pair) != 2:
            continue
        try:
            source, target = map(structured.integer, pair)
        except ValueError:
            continue
        if source not in pending or not 1 <= target <= size:
            continue
        if source in result and result[source] != target:
            conflict.add(source)
        result[source] = target
    for source in conflict:
        result.pop(source)
    return result


def _local_plan(units):
    """Preserve explicit anchor evidence when there is no usable planner."""
    _, order = _representatives(units)
    candidates, frequencies = {}, Counter()
    dependencies = defaultdict(list)
    for i in order:
        unit = units[i]
        title = (
            unit.title or re.split(r"[。；：？，.!?·]", unit.cue, maxsplit=1)[0][:32]
        )
        if not unit.title:
            title = re.sub(
                r"的?(?:案例|例题|example)[ _-]*\d+$", "", title, flags=re.I
            ).strip()
        title = indexing.subject_label(title)
        if indexing.generic(title):
            continue
        key = indexing._key(title)
        if key not in candidates or (candidates[key][1].questions and not unit.questions):
            candidates[key] = (title, unit)
        dependencies[key].extend(unit.parents)
        frequencies[key] += (unit.weight + 8 * bool(unit.title)) * len(unit.pages)
    chosen = set(heapq.nlargest(MAX_TOPICS, candidates, key=frequencies.get))
    names = [candidates[k][0] for k in chosen if not candidates[k][1].questions]
    # A question asking for an explicitly named concept is evidence for that
    # concept, not a new standalone chapter named after the whole question.
    chosen = {
        k
        for k in chosen
        if not candidates[k][1].questions
        or not any(name.casefold() in candidates[k][1].cue.casefold() for name in names)
    }
    # Parents first. Every edge comes from source annotations.
    result = []
    emitted = set()

    def emit(key):
        if key not in chosen or key in emitted:
            return
        emitted.add(key)
        title, unit = candidates[key]
        parents = list(dict.fromkeys(dependencies[key]))
        for name in parents:
            emit(indexing._key(name))
        result.append(
            dict(
                title=title,
                chapter=unit.chapter or title,
                stars=unit.stars,
                prereqs=parents,
            )
        )

    for key in candidates:
        emit(key)
    if not result:
        return []
    nodes = _plan(dict(concepts=result))["concepts"]
    # Keep substantive headings. When only individual anchors are available,
    # group peers by their role in the lesson instead of one chapter per file.
    groups = defaultdict(list)
    parents = {p for n in nodes for p in n["prereqs"]}
    for node in nodes:
        if node["chapter"] == node["title"]:
            stage = outline.study_stage(
                node["title"], node["chapter"],
                prerequisite=node["title"] in parents and not node["prereqs"],
            )
            groups[stage].append(node)
    for stage, peers in groups.items():
        if len(peers) > 1:
            for node in peers:
                node["chapter"] = outline.STUDY_STAGES[stage]
    return nodes


def _nearest(unit, catalog):
    """Positive lexical evidence is required, even if a single topic remains."""
    text = f"{unit.title} {unit.cue}"
    terms = set(indexing._terms(text))
    best, winner = 0.0, None
    for i, (name, target) in enumerate(catalog, 1):
        if unit.title == name:
            return i
        score = len(target & terms) / max(1, len(target))
        if name.casefold() in text.casefold():
            score += 1 + len(name) / 1000
        if score > best:
            best, winner = score, i
    return winner if best >= 0.25 else None


def _batches(units, topics, budget, assignments):
    if len(assignments) == len(units):
        return
    catalog = [[i, node["chapter"], node["title"]] for i, node in enumerate(topics, 1)]
    payload = dict(protocol="course-v1", stage="reduce", catalog=catalog)
    available = budget - len(_compact(payload)) - 15
    if available < 120:
        raise ai_index.Unavailable("模型上下文不足以容纳课程大纲，请提高上下文上限")
    rows = []
    room = available
    for i, unit in enumerate(units, 1):
        if i in assignments:
            continue
        row = unit.describe(
            i, min(320, available // 4, max(76, budget // MAX_BATCH - 30))
        )
        cost = len(_compact(row)) + 1
        if rows and (room < cost or len(rows) >= MAX_BATCH):
            yield dict(payload, pages=rows)
            room, rows = available, []
        rows.append(row)
        room -= cost
    if rows:
        yield dict(payload, pages=rows)


def merge_requests(sources, skeleton, budget):
    """A single, deterministic pass. The preview binds each complete request."""
    if not sources.units:
        return
    payload = dict(protocol="merge-v1", stage="map", skeleton=skeleton, pages=[])
    available = budget - len(_compact(payload))
    rows, room = [], available
    for i, unit in enumerate(sources.units.values(), 1):
        row = unit.describe(i, 240)
        if unit.questions:
            row["q"] = 1
        cost = len(_compact(row)) + 1
        if cost > available:
            raise ValueError("模型上下文不足以容纳目录和新增片段，请提高上下文上限。")
        if cost > room or len(rows) >= MAX_BATCH:
            yield dict(payload, pages=rows)
            rows, room = [], available
        rows.append(row)
        room -= cost
    if rows:
        yield dict(payload, pages=rows)


class Checkpoints:
    """Only unfinished legacy work is portable. Publish route-bound results."""

    def __init__(self, db, data, course, cancel, counts, progress=None):
        self.db, self.data, self.course = db, data, course
        self.cancel, self.counts = cancel, counts
        self.progress = progress
        self.issue = {}
        self.scope = index_scope.current()
        self.promotions = {}

    def _key(self, instruction, payload):
        stage = "course-merge" if instruction == MERGE else "course-" + payload["stage"]
        profile = self.scope.cache if self.scope.confirmed else self.scope.parser
        key = (self.course, "pending-" + stage, _digest((profile, instruction, payload)))
        self.promotions[key] = (self.course, stage, _digest((self.scope.cache, instruction, payload)))
        return key

    def promote(self):
        self.db.executemany(
            """UPDATE OR REPLACE ai_batches SET stage=?,digest=?
               WHERE course=? AND stage=? AND digest=?""",
            ((target[1], target[2], *key) for key, target in self.promotions.items()),
        )

    def _read(self, key):
        if self.scope.force:
            return {}
        for candidate in (key, self.promotions[key]):
            row = self.db.execute(
                "SELECT nodes FROM ai_batches WHERE course=? AND stage=? AND digest=?", candidate
            ).fetchone()
            if row:
                try:
                    obj = json.loads(row[0])
                    if isinstance(obj, dict):
                        return obj
                except (ValueError, RecursionError):
                    pass
        return {}

    def _save(self, key, value):
        if self.cancel.is_set():
            raise ValueError("Cancelled")
        self.db.execute(
            "INSERT OR REPLACE INTO ai_batches VALUES(?,?,?,?)",
            (*key, _compact(value)),
        )
        self.db.commit()

    def _call(self, instruction, payload, validate):
        budget = ai_index.RetryBudget(self.data, self.progress)
        for attempt in range(len(ai_index.RETRY_DELAYS) + 1):
            if self.cancel.is_set():
                raise ValueError("Cancelled")
            try:
                self.counts["model_calls"] += 1
                details = {}
                reply = ai_index.generate_json(
                    self.data, payload, self.cancel, instruction, details=details
                )
                try:
                    validated = validate(reply)
                    if not validated:
                        raise ValueError("No usable assignments")
                    return validated
                except ValueError as exc:
                    raise ai_index.Unavailable(
                        "分章模型回复格式不完整",
                        split=True,
                        raw=details.get("raw_output"),
                    ) from exc
            except ai_index.Unavailable as exc:
                if self.cancel.is_set():
                    raise ValueError("Cancelled") from None
                if (
                    not exc.retry
                    or attempt == len(ai_index.RETRY_DELAYS)
                    or (exc.split and instruction == ASSIGN)
                ):
                    raise
                budget.wait(exc, attempt, self.cancel)

    def plan(self, payload):
        key = self._key(PLAN, payload)
        try:
            result = _plan(self._read(key))
            self.counts["reused_batches"] += 1
        except ValueError:
            result = self._call(PLAN, payload, _plan)
            self._save(key, result)
            self.counts["new_batches"] += 1
        return result["concepts"]

    def merge(self, payload):
        key = self._key(MERGE, payload)
        allowed = {p["id"] for p in payload["pages"]}

        def validate(reply):
            entries = reply.get("concepts")
            if not isinstance(entries, list) or not 0 < len(entries) <= len(allowed):
                raise ValueError("Invalid merge")
            # Different chapters can have identically named topics. The
            # regular full-course reducer deliberately unifies those names.
            nodes = [n for item in entries for n in ai_index._nodes([item], allowed)]
            ids = [p for node in nodes for p in node["pages"]]
            if set(ids) != allowed or len(ids) != len(allowed):
                raise ValueError("Expected one assignment per excerpt")
            return nodes

        try:
            saved = self._read(key).get("assignments", [])
            nodes = validate(dict(concepts=[dict(n, pages=n["units"]) for n in saved]))
            self.counts["reused_batches"] += 1
        except (KeyError, TypeError, ValueError):
            nodes = self._call(MERGE, payload, validate)
            # These are request-local indices. Snapshot restore translates
            # database page IDs in "pages", which would corrupt the aliases.
            saved = []
            for node in nodes:
                item = node.copy()
                item["units"] = item.pop("pages")
                saved.append(item)
            self._save(key, {"assignments": saved})
            self.counts["new_batches"] += 1
        return nodes

    def assign(self, payload, assignments):
        key = self._key(ASSIGN, payload)
        pending = {p["id"]: p for p in payload["pages"]}
        size = len(payload["catalog"])
        saved = self._read(key)
        resolved = {}
        if saved:
            try:
                resolved = _assignment(saved, pending, size)
            except ValueError:
                pass
        if resolved:
            self.counts["reused_batches"] += 1
            assignments.update(resolved)
        for source in resolved:
            pending.pop(source)
        written = False

        def settle(rows, depth=0):
            nonlocal written
            if not rows:
                return
            current = {p["id"] for p in rows}
            try:
                matches = self._call(
                    ASSIGN,
                    dict(payload, pages=rows),
                    lambda result: _assignment(result, current, size),
                )
            except ai_index.Unavailable as exc:
                # Quota, authentication and persistent throttling are global.
                # An isolated malformed response, oversize request or network
                # hiccup can instead be repaired without touching other batches.
                if not exc.retry or exc.limited:
                    raise
                self.issue = exc.details
                if not exc.split:
                    return
                matches = {}
            if matches:
                resolved.update(matches)
                assignments.update(matches)
                for source in matches:
                    del pending[source]
                if depth:
                    self.counts["repaired_pages"] += len(matches)
                self._save(key, {"assign": sorted(resolved.items())})
                if not written:
                    self.counts["new_batches"] += 1
                    written = True
            if depth >= 2:
                return
            missing = [p for p in rows if p["id"] in pending]
            if not matches and len(missing) > 4:
                half = len(missing) // 2
                settle(missing[:half], depth + 1)
                settle(missing[half:], depth + 1)
            elif missing:
                settle(missing, depth + 1)

        settle(list(pending.values()))
        return len(resolved)


def _graph(sources, topics, assignments, counts, existing=None):
    """Expand aliases and partition mixed banks while retaining page citations."""
    pages = defaultdict(dict)
    question_topics, isolated, local = {}, set(sources.blocked), set()
    unassigned = set()
    vocabulary = [
        (node["title"], set(indexing._terms(node["title"] + " " + node["chapter"])))
        for node in topics
    ]
    rank = {"lecture": 0, "reference": 1, "bank": 2}
    for i, unit in enumerate(sources.units.values(), 1):
        chosen = assignments.get(i)
        if chosen is None:
            chosen = _nearest(unit, vocabulary)
            local.update(unit.pages)
        if chosen is None:
            isolated.update(unit.pages)
            unassigned.update(unit.questions)
            continue
        topic = topics[chosen - 1]
        if not assignments:
            topic["stars"] = max(topic["stars"], unit.stars)
        if unit.questions:
            # Genuine repeated exam evidence has more weight than a predicted star.
            topic["stars"] = max(
                topic["stars"], 3 if unit.weight >= 7 or len(unit.questions) > 1 else 2
            )
            owner = topic["title"] if existing is None else (topic["chapter"], topic["title"])
            question_topics.update(dict.fromkeys(unit.questions, owner))
        for pid in unit.pages:
            pages[chosen][pid] = min(pages[chosen].get(pid, 3), rank[unit.role])
    used = {topics[i - 1]["title"] for i in pages} | set(existing or ())
    nodes = []
    for i, topic in enumerate(topics, 1):
        if i not in pages:
            continue
        deps = [name for name in topic["prereqs"] if name in used]
        nodes.append(
            dict(topic, pages=sorted(pages[i], key=pages[i].get), prereqs=deps)
        )
    if isolated:
        title = "待核对的原页"
        while title in used:
            title += " ·"
        question_topics.update(dict.fromkeys(unassigned, title if existing is None else ("待核对", title)))
        nodes.append(
            dict(
                title=title,
                chapter="待核对",
                pages=sorted(isolated),
                stars=1,
                prereqs=[],
            )
        )
    counts["isolated_pages"] = len(isolated)
    counts["local_pages"] = len(local - isolated)
    return nodes, question_topics


def compile_course(db, data, course, args, progress, cancel, *, local=False):
    """Build one plan before assigning any source. A rerun can change provider."""
    progress("map", 0, 1, "")
    scope = None if local else index_scope.current()
    version = scope.revision if scope else index_scope._version(db, course)
    sources = scope.source if scope else _collect(db, course, cancel, local=local)
    units = list(sources.units.values())
    total = len(units)
    counts = dict(
        new_batches=0,
        reused_batches=0,
        model_calls=0,
        isolated_pages=0,
        repaired_pages=0,
        local_pages=0,
        exact_units=0,
        duplicates=sum(len(u.pages) - 1 for u in units),
        ignored_pages=sources.excluded,
        units=total,
    )
    trace = [
        dict(kind="page", page_id=pid, num=num)
        for pid, num in list(sources.numbers.items())[:8]
    ] or [dict(kind="local")]
    assignments = {}
    topics = []
    warning, paused = "", False
    issue = {}
    ai = not local and not args.get("offline")
    incremental = scope and scope.kind == "incremental"
    if incremental and ai:
        writer = Checkpoints(db, data, course, cancel, counts, progress)
        merged = defaultdict(dict)
        try:
            for batch in scope.requests:
                allowed = {p["id"] for p in batch["pages"]}
                for item in writer.merge(batch):
                    indexing._combine(merged[item["chapter"]], [item], allowed)
                progress("map", batch["pages"][-1]["id"], total, "")
            for chapter in merged.values():
                topics.extend(chapter.values())
            for i, node in enumerate(topics, 1):
                for source in node.pop("pages"):
                    assignments[source] = i
            progress("reduce", total, total, "")
        except ai_index.Unavailable as exc:
            paused, warning, issue = True, str(exc), exc.details
    elif units and ai:
        writer = Checkpoints(db, data, course, cancel, counts, progress)
        try:
            budget = scope.budget
            topics = writer.plan(scope.plan or _plan_request(units, budget))
            progress("map", 1, 1, "")
            # An exact explicit anchor already names its canonical topic.
            # Unlabeled pages and individual questions still need a decision.
            named = {indexing._key(t["title"]): i for i, t in enumerate(topics, 1)}
            for i, unit in enumerate(units, 1):
                if (
                    unit.title
                    and not unit.questions
                    and (k := indexing._key(unit.title)) in named
                ):
                    assignments[i] = named[k]
            counts["exact_units"] = processed = len(assignments)
            failures = 0
            progress("reduce", processed, total, "")
            for payload in _batches(units, topics, budget, assignments):
                if cancel.is_set():
                    raise ValueError("Cancelled")
                completed = writer.assign(payload, assignments)
                failures = 0 if completed else failures + 1
                if failures == 2:
                    raise ai_index.Unavailable(
                        "模型连续两批未能归并，请检查模型输出格式或网络"
                    )
                processed += len(payload["pages"])
                progress("reduce", processed, total, "")
            if len(assignments) != total:
                issue = writer.issue
        except ai_index.Unavailable as exc:
            paused = True
            issue = writer.issue | exc.details
            checkpoint = (
                "已保留分章断点，"
                if counts["new_batches"] or counts["reused_batches"]
                else ""
            )
            warning = f"{exc}。{checkpoint}可切换模型后再次选择 AI 分章继续。"
    elif not local:
        warning = (
            "offline 模式未调用模型，使用本地分章。"
            if args.get("offline")
            else "没有可发送的有效页面。"
        )
    else:
        progress("map", 1, 1, "")
        progress("reduce", 0, total, "")
    if cancel.is_set():
        raise ValueError("Cancelled")
    if not topics and not incremental:
        topics = _local_plan(units)
    if incremental and not assignments:
        nodes, question_topics = [], {}
    else:
        existing = [name for _, name in scope.skeleton] if incremental else None
        nodes, question_topics = _graph(sources, topics, assignments, counts, existing)
    if local:
        progress("reduce", total, total, "")
    mode = "ai" if assignments else "auto"
    if counts["isolated_pages"]:
        warning += f" {counts['isolated_pages']} 页未能可靠归类，已单独标记为待核对。"
    if counts["local_pages"] and ai:
        warning += f" {counts['local_pages']} 页采用本地关键词匹配。"
    result = dict(
        mode=mode,
        pages=len(sources.numbers),
        trace=trace,
        paused=paused,
        warning=warning.strip(),
        batches=counts["new_batches"] + counts["reused_batches"],
        **issue,
        **counts,
    )
    if not local:
        result["requested_mode"] = "ai"
        result["scope"] = scope.kind
    progress("publish", 0, 1, "")
    if cancel.is_set():
        raise ValueError("Cancelled")
    if scope:
        scope.check()
    db.execute("BEGIN IMMEDIATE")
    try:
        if scope:
            scope.check(route=False)
        else:
            from . import sprint

            sprint.guard(db, course, "index", {})
            if index_scope._version(db, course) != version:
                raise ValueError("Sources changed while indexing")
        prior = db.execute(
            """SELECT count(*) n, max(origin='model') compiled FROM concepts
            WHERE course=? AND active""",
            (course,),
        ).fetchone()
        if (not nodes or ((paused or not topics) and prior["n"]) or
                (not local and (prior["compiled"] or (scope and scope.confirmed)) and not assignments)):
            # An interrupted recompile should not erase a good published course.
            result["concepts"] = prior["n"]
            result["published"] = False
            if prior["n"]:
                result["warning"] += " 保留原有课程目录。"
        else:
            all_ids = set(sources.numbers)
            if {pid for node in nodes for pid in node["pages"]} != all_ids:
                raise ValueError("Incomplete course coverage")
            if incremental:
                index_scope.mark_existing(db, course)
                final = outline.merge_additions(
                    db, course, nodes, all_ids, question_topics, scope.targets
                )
                result["concepts"] = final["concepts"]
            else:
                final = outline.replace(
                    db, course, nodes, all_ids, question_topics=question_topics,
                    origin="model" if assignments else "auto", summary_only=True,
                    unresolved={pid for i, unit in enumerate(units, 1)
                                if i not in assignments for pid in unit.pages},
                )
                result["concepts"] = len(final["concepts"])
            result.update({key: final[key] for key in ("id_map", "pending_ids", "undo_id") if key in final})
            result["published"] = True
            if units and ai and not paused:
                writer.promote()
        if result["published"] or local:
            # A scan-only library may retain its prior topics. Refresh the
            # OCR-free summaries without claiming to have assigned new pages.
            db.executemany(
                """INSERT INTO page_maps(page_id,summary,applied) VALUES(?,?,?)
                ON CONFLICT(page_id) DO UPDATE SET
                    applied=max(applied,excluded.applied),summary=excluded.summary
                WHERE applied<excluded.applied OR summary != excluded.summary""",
                ((pid, summary, result["published"]) for pid, summary in sources.mapped.items()),
            )
        if cancel.is_set():
            raise ValueError("Cancelled")
        operations.publish_index(db, course, result)
    except Exception:
        db.rollback()
        raise
    progress("publish", 1, 1, "")
    return result
