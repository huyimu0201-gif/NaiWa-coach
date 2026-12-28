"""Resumable semantic indexing, with no model calls outside explicit AI mode."""

from hashlib import sha256
import json
import re
from threading import Event

from . import cards, indexing, material_tier, outline, providers, structured
from .providers.wire import error_code

V5_SCHEMA = """
CREATE TABLE ai_batches(
    course TEXT NOT NULL, stage TEXT NOT NULL, digest TEXT NOT NULL,
    nodes TEXT NOT NULL, PRIMARY KEY(course,stage,digest));
"""

MAP = (
    cards.INSTRUCTIONS["merge"]
    + """
这是分章的 Map 阶段。逐页核对 summary 和 terms 中的依据，提取主题。
从题目反推高频考点。只用学科知识命名章节，禁止使用文件夹、资料类型或文件名。
覆盖本批 pages 全部 id，不得使用其他 id。"""
)
REDUCE = (
    cards.INSTRUCTIONS["merge"]
    + """
这是分章的 Reduce 阶段。综合多个 Map 结果和前批已有目录 catalog。
消除同义概念，统一章节、小节和先修顺序，优先复用已有目录中的准确名称。
从基础到进阶按学科先修关系编排，章节名不得使用资料类型、文件名或文件夹名。
pages 标明本批每页的主题。全部 id 必须覆盖，禁止增添其他 id。"""
)


RETRY_DELAYS = (1, 3)
MIN_BATCH = 4


class Unavailable(Exception):
    """Only fixed, safe messages may reach the UI."""

    def __init__(
        self,
        reason,
        *,
        retry=False,
        split=False,
        limited=False,
        code="schema_parse",
        raw="",
    ):
        super().__init__(reason)
        self.retry = retry or split or limited
        self.split = split
        self.limited = limited
        self.details = {"error_code": code}
        # The model reply is separate from fixed diagnostics and is never
        # written to a checkpoint. Do not publish reflected host paths.
        if isinstance(raw, str) and not re.search(
            r"(?<![\w.:/])/[a-zA-Z][\w.-]*(?=\s|$)", raw
        ):
            if safe := structured.raw_reply(raw):
                self.details["raw_output"] = safe

    def delay(self, attempt):
        return RETRY_DELAYS[attempt] * (8 if self.limited else 1)


def _provider_error(warning, code=None):
    code = code or (error_code(warning) if warning else "offline")
    issue = _provider_failure(warning or "", code)
    issue.details["error_code"] = code
    return issue


def _provider_failure(warning, code):
    # Never include provider output, paths, endpoint URLs or exception details.
    if code == "model_not_found":
        return Unavailable("未找到选定的索引模型，请检查模型名称")
    if code == "quota":
        return Unavailable("索引模型额度耗尽，请切换模型或补充额度")
    if code == "auth":
        return Unavailable("索引模型认证失败或无访问权限，请检查登录状态或密钥")
    if code == "rate_limit":
        return Unavailable("索引模型请求被限流，请稍后再试", limited=True)
    if code == "timeout":
        return Unavailable("索引模型请求超时", retry=True)
    if code == "offline":
        return Unavailable("索引模型处于 offline 模式")
    if code == "not_installed" or warning in (
        "Invalid CLI path",
        "Invalid CLI filename",
    ):
        return Unavailable("找不到索引模型命令行程序，请检查安装和路径设置")
    if warning == "Invalid CLI model":
        return Unavailable("索引模型名称无效，请检查模型设置")
    if warning in ("Network error", "CLI network error"):
        return Unavailable("索引模型网络连接失败", retry=True)
    if warning in (
        "Response too large",
        "CLI response too large",
        "Response truncated",
    ):
        return Unavailable("索引模型输出过长或被截断", split=True)
    if code == "context_length" or warning == "HTTP 413":
        return Unavailable("索引模型输入过长", split=True)
    if code in ("cli_protocol", "schema_parse") or warning == "Empty response":
        return Unavailable("索引模型返回空内容或格式无效", split=True)
    if warning.startswith("HTTP 5"):
        return Unavailable("索引模型服务暂时不可用", retry=True)
    if warning.startswith("HTTP 4"):
        return Unavailable("索引模型拒绝请求，请检查模型和参数")
    if warning.startswith("CLI failed"):
        return Unavailable("索引模型命令行程序异常退出", retry=True)
    if code == "transport" and not warning:
        return Unavailable("索引模型连接中断", retry=True)
    return Unavailable("索引模型不可用，请检查服务和配置")


def generate_json(data, payload, cancel, instruction, *, details=None):
    try:
        response = providers.run(
            data, "index", payload, cancel, instruction=instruction
        )
    except TimeoutError as exc:
        raise _provider_error("Request timeout") from exc
    except ConnectionError as exc:
        raise _provider_error("Network error") from exc
    except providers.Failed as exc:
        raise _provider_error(str(exc), exc.code) from exc
    except Exception as exc:
        raise Unavailable("索引模型不可用，请检查服务和配置", code="transport") from exc
    if response.get("partial"):
        # An explicit interruption must never turn into a graph checkpoint,
        # even if the visible prefix happens to be a complete JSON object.
        exc = Unavailable(
            "索引模型回复中断",
            raw=response.get("text"),
            code=response.get("error_code", "transport"),
        )
        exc.details["partial"] = True
        raise exc
    if response["provider"] == "offline":
        raise _provider_error(response.get("warning"), response.get("error_code"))
    try:
        key = (
            "assign"
            if payload.get("protocol") == "course-v1"
            and payload.get("stage") == "reduce"
            else "concepts"
        )
        obj = structured.parse(response.get("text"), list_key=key)
    except ValueError as exc:
        raise Unavailable(
            "索引模型返回的 JSON 格式无效或被截断", split=True, raw=response.get("text")
        ) from exc
    if details is not None:
        details["raw_output"] = structured.raw_reply(response.get("text"))
    return obj


def _generate(data, payload, cancel, instruction, *, repair=True):
    details = {}
    obj = generate_json(data, payload, cancel, instruction, details=details)
    pages = payload["pages"]
    try:
        return _validated(obj.get("concepts"), pages)
    except Unavailable as exc:
        # A model may omit a few sources in an otherwise useful batch. Keep
        # the reliable units, and ask for only the missing evidence once.
        if (
            repair
            and isinstance(obj.get("concepts"), list)
            and 0 < len(obj["concepts"]) <= len(pages) * 8
        ):
            accepted = _nodes(obj["concepts"], {p["id"] for p in pages})
            seen = {pid for n in accepted for pid in n["pages"]}
            missing = [p for p in pages if p["id"] not in seen]
            if seen and missing:
                try:
                    additional = _generate(
                        data,
                        dict(payload, pages=missing),
                        cancel,
                        instruction,
                        repair=False,
                    )
                except Unavailable as retry:
                    if retry.details["error_code"] == "schema_parse":
                        retry.retry = False  # Do not repay for the complete batch.
                    raise
                return _validated([*accepted, *additional], pages)
        exc.details.update(details)
        raise


def _validated(nodes, pages):
    try:
        return validate_batch(nodes, pages)
    except ValueError as exc:
        reason = {
            "Incomplete page coverage": "索引模型返回的页码覆盖不全",
            "Unknown prerequisite": "索引模型引用了不存在的先修考点",
            "Circular prerequisites": "索引模型返回的先修关系存在循环",
        }.get(str(exc), "索引模型返回的章节结构或页码无效")
        raise Unavailable(reason, split=True) from exc


def _batch(db, data, course, stage, pages, catalog, cancel, counts, pending):
    instruction = MAP if stage == "map" else REDUCE
    payload = dict(stage=stage)
    if stage == "reduce":
        payload["catalog"] = catalog
    try:
        profile = providers.generation_profile(data, "index")
    except (ValueError, TypeError, OSError) as exc:
        raise Unavailable("索引模型配置不可用") from exc

    def key_for(part, *, complete=False):
        # Open work can transfer to a new provider. Only after publication do
        # replies become part of the original model-specific response cache.
        fingerprint = dict(
            payload,
            pages=[dict(p, id=i) for i, p in enumerate(part)],
        )
        if complete:
            fingerprint["model_profile"] = profile
        raw = instruction + json.dumps(fingerprint, sort_keys=True, ensure_ascii=False)
        return (
            course,
            stage if complete else "pending-" + stage,
            sha256(raw.encode()).hexdigest(),
        )

    def saved(part):
        for key in (key_for(part), key_for(part, complete=True)):
            row = db.execute(
                "SELECT nodes FROM ai_batches WHERE course=? AND stage=? AND digest=?",
                key,
            ).fetchone()
            if not row:
                continue
            try:
                nodes = json.loads(row[0])
                prior = sorted({pid for n in nodes for pid in n["pages"]})
                aliases = dict(zip(prior, (p["id"] for p in part), strict=True))
                for n in nodes:
                    n["pages"] = [aliases[pid] for pid in n["pages"]]
                return validate_batch(nodes, part)
            except (KeyError, ValueError, TypeError, RecursionError, AttributeError):
                continue

    def started_split(part):
        # A leftmost child is always committed first. On restart, skip every
        # failed ancestor even when the right half was interrupted.
        while len(part) >= MIN_BATCH * 2:
            part = part[: len(part) // 2]
            if saved(part):
                return True
        return False

    def process(part):
        if cancel.is_set():
            raise ValueError("Cancelled")
        key = key_for(part)
        pending[key] = key_for(part, complete=True)
        if nodes := saved(part):
            counts["reused_batches"] += 1
            return nodes

        if not started_split(part):
            for attempt in range(len(RETRY_DELAYS) + 1):
                if cancel.is_set():
                    raise ValueError("Cancelled")
                try:
                    nodes = _generate(
                        data, dict(payload, pages=part), cancel, instruction
                    )
                except Unavailable as exc:
                    if cancel.is_set():
                        raise ValueError("Cancelled") from None
                    if exc.retry and attempt < len(RETRY_DELAYS):
                        if cancel.wait(exc.delay(attempt)):
                            raise ValueError("Cancelled") from None
                        continue
                    if exc.split and len(part) >= MIN_BATCH * 2:
                        break
                    raise
                if cancel.is_set():
                    raise ValueError("Cancelled")
                encoded = json.dumps(nodes, ensure_ascii=False)
                db.execute(
                    "INSERT OR REPLACE INTO ai_batches VALUES(?,?,?,?)", (*key, encoded)
                )
                db.commit()
                counts["new_batches"] += 1
                return nodes

        mid = len(part) // 2
        merged = {}
        for half in (part[:mid], part[mid:]):
            indexing._combine(merged, process(half), {p["id"] for p in half})
        # Identical titles across halves may introduce a cycle after merging.
        return _validated(list(merged.values()), part)

    return process(pages)


def prune_edges(nodes):
    """Keep every valid dependency except back edges, preferring earlier topics.

    Iterative DFS also handles long spirals without growing the Python stack.
    Leave hand-authored graphs and outline.schedule's strict validator untouched.
    """
    by_name = {n["title"]: n for n in nodes}
    done, active = set(), set()
    stack = []

    def visit(name):
        active.add(name)
        stack.append((name, iter(dict.fromkeys(by_name[name]["prereqs"]))))
        by_name[name]["prereqs"] = []

    for start in reversed(by_name):
        if start in done:
            continue
        visit(start)
        while stack:
            name, parents = stack[-1]
            parent = next(parents, None)
            if parent is None:
                stack.pop()
                done.add(name)
                active.remove(name)
            elif parent in by_name and parent not in active:
                by_name[name]["prereqs"].append(parent)
                if parent not in done:
                    visit(parent)


def _nodes(nodes, allowed):
    if not isinstance(nodes, list) or not nodes or len(nodes) > len(allowed) * 8:
        raise ValueError("Invalid graph")
    merged = {}
    for node in nodes:
        if not isinstance(node, dict):
            continue
        try:
            title = structured.clean_field(node.get("title"))
            chapter = structured.clean_field(node.get("chapter"))
            section = structured.clean_field(node.get("section") or chapter)
            stars = structured.integer(node.get("stars", 2))
        except ValueError:
            continue
        if (
            indexing.generic(chapter)
            or max(map(len, (title, chapter, section))) > 240
            or not 1 <= stars <= 3
        ):
            continue
        values = node.get("pages", node.get("page_ids", []))
        pages = []
        for value in values if isinstance(values, list) else [values]:
            try:
                pid = structured.integer(value)
            except ValueError:
                continue
            if pid in allowed and pid not in pages:
                pages.append(pid)
        if not pages:
            continue
        parents = node.get("prereqs", node.get("prerequisites", []))
        if not isinstance(parents, list):
            parents = [parents]
        parents = [p.strip() for p in parents if isinstance(p, str)]
        item = dict(
            title=title,
            chapter=chapter,
            section=section,
            stars=stars,
            pages=pages,
            prereqs=parents,
        )
        indexing._combine(merged, [item], allowed)
    for node in merged.values():
        node["pages"] = list(dict.fromkeys(node["pages"]))
    return list(merged.values())


def validate_batch(nodes, pages):
    """Apply the same citation and graph checks to transient and durable entries."""
    allowed = {p["id"] for p in pages}
    nodes = _nodes(nodes, allowed)
    if {p for n in nodes for p in n["pages"]} != allowed:
        raise ValueError("Incomplete page coverage")
    indexing._combine({}, nodes, allowed)
    prune_edges(nodes)
    outline.schedule(
        [
            dict(
                id=n["title"],
                stars=n["stars"],
                mastery=0,
                assessment=0,
                prereqs=n["prereqs"],
            )
            for n in nodes
        ],
        False,
    )
    return nodes


def _summaries(db, course):
    layers = material_tier.source_layers(db, course)
    pages = []
    for row in indexing._rows(db, course):
        if layers.get(row["file_id"]) == "ignore":
            continue
        # A v5 saved preview can predate answer removal and retain folders.
        item = indexing.map_page(row)
        pages.append(indexing.subject_summary(item))
    return pages


def build(db, data, course, args, progress=None, cancel=None):
    """Commit each validated model batch, then atomically publish the final graph."""
    progress = progress or (lambda *a: None)
    cancel = cancel or Event()
    from . import course_compiler

    # A single short handout fits the original one-map/one-reduce protocol.
    # Mixed sources, banks and larger courses require the global vocabulary.
    if course_compiler.needed(db, course):
        return course_compiler.compile_course(db, data, course, args, progress, cancel)
    counts = dict(new_batches=0, reused_batches=0)
    pending = {}
    pages = _summaries(db, course)
    total = len(pages)
    trace = [dict(kind="page", page_id=p["id"], num=p["num"]) for p in pages[:8]] or [
        dict(kind="local")
    ]

    def check(stage, current, size):
        progress(stage, current, size, "")
        if cancel.is_set():
            raise ValueError("Cancelled")

    def fallback(warning, *, paused=False, **details):
        if cancel.is_set():
            raise ValueError("Cancelled")
        result = indexing.build(db, course, "auto", progress)
        return dict(
            result,
            requested_mode="ai",
            warning=warning,
            trace=trace,
            paused=paused,
            **details,
            **counts,
        )

    if args.get("offline"):
        return fallback("offline 模式未调用索引模型，已回退到本地自动分章。")
    if not total:
        return fallback("无可分章页面，已回退到本地自动分章。")
    try:
        # Map in small batches. The reducer consumes adjacent batches together,
        # passing a compact canonical topic vocabulary across reduction windows.
        summaries = []
        check("map", 0, total)
        for i in range(0, total, indexing.BATCH):
            batch = pages[i : i + indexing.BATCH]
            nodes = _batch(db, data, course, "map", batch, [], cancel, counts, pending)
            for p in batch:
                topics = [
                    {k: v for k, v in n.items() if k != "pages"}
                    for n in nodes
                    if p["id"] in n["pages"]
                ]
                summaries.append(dict(id=p["id"], topics=topics))
            check("map", len(summaries), total)
        merged = {}
        check("reduce", 0, total)
        size = indexing.BATCH * 2
        for i in range(0, total, size):
            batch = summaries[i : i + size]
            catalog = [
                dict(chapter=n["chapter"], title=n["title"])
                for n in list(merged.values())[-32:]
            ]
            nodes = _batch(
                db, data, course, "reduce", batch, catalog, cancel, counts, pending
            )
            indexing._combine(merged, nodes, {p["id"] for p in batch})
            check("reduce", i + len(batch), total)
    except Unavailable as exc:
        return fallback(
            f"{exc}，已回退到本地自动分章。"
            "已保存成功批次，恢复或切换模型后再次选择 AI 分章即可继续。",
            paused=True,
            **exc.details,
        )

    check("publish", 0, 1)
    db.execute("BEGIN IMMEDIATE")
    try:
        if _summaries(db, course) != pages:
            raise ValueError("Sources changed while indexing")
        result = outline.replace(
            db,
            course,
            validate_batch(list(merged.values()), pages),
            {p["id"] for p in pages},
        )
        db.executemany(
            """UPDATE OR REPLACE ai_batches SET stage=?,digest=?
            WHERE course=? AND stage=? AND digest=?""",
            ((target[1], target[2], *key) for key, target in pending.items()),
        )
        if cancel.is_set():
            raise ValueError("Cancelled")
        db.commit()
    except ValueError:
        db.rollback()
        return fallback("资料已变化或分章先修关系冲突，已回退到本地自动分章。")
    check("publish", 1, 1)
    return dict(
        mode="ai",
        paused=False,
        published=True,
        pages=total,
        concepts=len(result["concepts"]),
        batches=sum(counts.values()),
        trace=trace,
        warning="",
        **counts,
    )
