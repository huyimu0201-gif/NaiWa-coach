"""Resumable semantic indexing, with no model calls outside explicit AI mode."""

from hashlib import sha256
import json
from threading import Event

from . import cards, indexing, material_tier, outline, providers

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

    def __init__(self, reason, *, retry=False, split=False, limited=False):
        super().__init__(reason)
        self.retry = retry or split or limited
        self.split = split
        self.limited = limited

    def delay(self, attempt):
        return RETRY_DELAYS[attempt] * (8 if self.limited else 1)


def _provider_error(warning):
    # Never include provider output, paths, endpoint URLs or exception details.
    if not warning:
        return Unavailable("索引模型处于 offline 模式")
    if warning in ("HTTP 402", "CLI quota exhausted", "Quota exhausted"):
        return Unavailable("索引模型额度耗尽，请切换模型或补充额度")
    if warning in (
        "API key missing",
        "CLI authentication required",
        "HTTP 401",
        "HTTP 403",
    ):
        return Unavailable("索引模型认证失败或无访问权限，请检查登录状态或密钥")
    if "blocked" in warning:
        return Unavailable("资料含疑似指令，已阻止自动发送")
    if warning in (
        "CLI executable unavailable",
        "Invalid CLI path",
        "Invalid CLI filename",
    ):
        return Unavailable("找不到索引模型命令行程序，请检查安装和路径设置")
    if warning == "Invalid CLI model":
        return Unavailable("索引模型名称无效，请检查模型设置")
    if warning in ("CLI timeout", "Request timeout", "HTTP 408", "HTTP 504"):
        return Unavailable("索引模型请求超时", retry=True)
    if warning in ("HTTP 429", "CLI rate limited"):
        return Unavailable("索引模型请求被限流，请稍后再试", limited=True)
    if warning in ("Network error", "CLI network error"):
        return Unavailable("索引模型网络连接失败", retry=True)
    if warning in (
        "Response too large",
        "CLI response too large",
        "Response truncated",
    ):
        return Unavailable("索引模型输出过长或被截断", split=True)
    if warning in ("HTTP 413", "Context length exceeded"):
        return Unavailable("索引模型输入过长", split=True)
    if warning in ("Empty response", "Invalid response", "Invalid CLI response"):
        return Unavailable("索引模型返回空内容或格式无效", split=True)
    if warning.startswith("HTTP 5"):
        return Unavailable("索引模型服务暂时不可用", retry=True)
    if warning.startswith("HTTP 4"):
        return Unavailable("索引模型拒绝请求，请检查模型和参数")
    if warning.startswith("CLI failed"):
        return Unavailable("索引模型命令行程序异常退出", retry=True)
    return Unavailable("索引模型不可用，请检查服务和配置")


def generate_json(data, payload, cancel, instruction):
    try:
        response = providers.run(
            data, "index", payload, cancel, instruction=instruction
        )
    except TimeoutError as exc:
        raise _provider_error("Request timeout") from exc
    except ConnectionError as exc:
        raise _provider_error("Network error") from exc
    except providers.Failed as exc:
        raise _provider_error(str(exc)) from exc
    except Exception as exc:
        raise Unavailable("索引模型不可用，请检查服务和配置") from exc
    if response["provider"] == "offline":
        raise _provider_error(response.get("warning"))
    try:
        return cards.parse_json(response.get("text"))
    except ValueError as exc:
        raise Unavailable("索引模型返回的 JSON 格式无效或被截断", split=True) from exc


def _generate(data, payload, cancel, instruction):
    obj = generate_json(data, payload, cancel, instruction)
    return _validated(obj.get("concepts"), payload["pages"])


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


def validate_batch(nodes, pages):
    """Apply the same citation and graph checks to transient and durable cache entries."""
    allowed = {p["id"] for p in pages}
    indexing._combine({}, nodes, allowed)
    if len(nodes) > len(pages) * 8 or any(
        len(n["prereqs"]) > 64 or len(n["pages"]) > len(pages) for n in nodes
    ):
        raise ValueError("Excessive graph")
    if {p for n in nodes for p in n["pages"]} != allowed:
        raise ValueError("Incomplete page coverage")
    # JSON escape sequences can produce lone surrogates that SQLite cannot store.
    for node in nodes:
        for key in ("title", "chapter", "section"):
            node.get(key, "").encode("utf8")
        if indexing.generic(node["chapter"]) or providers.suspicious(node):
            raise ValueError("Invalid subject label")
    names = {n["title"] for n in nodes}
    if any(set(n["prereqs"]) - names for n in nodes):
        raise ValueError("Unknown prerequisite")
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
    fields = ("title", "chapter", "section", "stars", "pages", "prereqs")
    return [{k: n[k] for k in fields if k in n} for n in nodes]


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

    def fallback(warning, *, paused=False):
        if cancel.is_set():
            raise ValueError("Cancelled")
        result = indexing.build(db, course, "auto", progress)
        return dict(
            result,
            requested_mode="ai",
            warning=warning,
            trace=trace,
            paused=paused,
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
        )

    check("publish", 0, 1)
    db.execute("BEGIN IMMEDIATE")
    try:
        if _summaries(db, course) != pages:
            raise ValueError("Sources changed while indexing")
        result = outline.replace(
            db, course, list(merged.values()), {p["id"] for p in pages}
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
