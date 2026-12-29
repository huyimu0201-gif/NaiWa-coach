"""One source-bound generation for the recall sheet and the open-book index."""

from collections import defaultdict
from html import escape
import json
from pathlib import Path
import re
from threading import Event

from . import cards, content_hygiene as hygiene, exports, material_tier, operations
from . import providers, source_refs, sprint, verification
from .engine import citation
from .providers import response_cache
from .providers.response_cache import digest


_FOCUS = re.compile(
    r"期末(?:考试|复习)?(?:考点|重点|范围|提纲|大纲)|考(?:试|核)(?:大纲|范围|重点|要点)|"
    r"高频(?:考点|考题|题型|题目|主题)|必考|必背|复习(?:提纲|重点)|老师[划画]?重点|"
    r"(?:final[ _-]*)?exam[ _-]*(?:outline|topics?|focus|scope)|high[ -]frequency[ -](?:questions?|topics?)",
    re.I,
)
_INSTRUCTION = """同时编写考前速背表与开卷索引。仅凭提供的资料，用指定语言，只输出 JSON。
若 basis 为 explicit，严格限于 exam_points，逐个提炼其对应的知识，不要扩展到其他主题。
否则综合大纲章节、星级、讲义密度、题库原题数及 T0 权重自主判断考试优先级，不声称是老师划定的范围。
按重要性从高到低给出至多 32 条，合并重复考点。每条须落到一个真实 page_id，
quote 逐字复制该页 text 中直接说明该考点的原句，保留考点关键词。不得自行填写文件名、页码、引文标号或编造公式。
topic 是简短考点，triggers 是题干中的检索词，location 用一句话说明翻到该页看什么。
concept 为核心概念，rule 为规则、法条或适用条件，formula 为原式，contrast 为易混辨析，
essay 为论述题答题框架。没有依据的栏目留空。priority 为 1 至 100 的整数。
{"items":[{"page_id":1,"priority":95,"topic":"考点","quote":"原句","triggers":["触发词"],
"location":"定位提示","concept":"","rule":"","formula":"","contrast":"","essay":""}]}"""
_FIELDS = {
    "concept": ("概念", "Concept"), "rule": ("规则", "Rule"),
    "formula": ("公式", "Formula"), "contrast": ("辨析", "Contrast"),
    "essay": ("论述框架", "Essay outline"),
}


def _clean_label(value):
    value = value or ""
    if re.match(r"^(?:[a-zA-Z]:)?[/\\]", value) or re.search(r"\.\w{1,5}$", value):
        value = re.split(r"[/\\]", value)[-1]
    return hygiene.sheet_text(value)[:80]


def _snippets(text):
    """Keep complete short passages. Skip navigational text, noise and duplicates."""
    seen = set()
    for raw in re.split(r"\n|(?<=[。！？])|(?<=[.!?])\s+", text):
        line = hygiene.sheet_text(raw)
        line = re.sub(r"^(?:Anchor|锚点|公式)\s*[:：]\s*", "", line, flags=re.I)
        key = hygiene.key(line.rstrip("。."))
        if (2 <= len(line) <= 360 and key not in seen and not key.isdecimal()
                and hygiene.kind(line) not in ("boilerplate", "filler")):
            seen.add(key)
            yield line


def _collect(db, course, pool):
    layers = material_tier.source_layers(db, course)
    setting = db.execute("SELECT focus FROM courses WHERE name=?", (course,)).fetchone()[0]
    focus = []
    pages, revisions = [], []
    stats = defaultdict(lambda: dict(lecture_pages=0, practice_count=0))
    for row in db.execute(
        """SELECT p.*, c.title topic,c.chapter,c.stars,coalesce(t.tier,'T2') tier,
             f.path, (SELECT count(*) FROM active_questions q WHERE q.course=p.course
             AND q.page_id=p.id AND q.parent IS NULL AND q.label='') practice
        FROM active_pages p LEFT JOIN files f ON f.id=p.file_id
        LEFT JOIN file_tiers t ON t.course=p.course AND t.file_id=p.file_id
        LEFT JOIN concepts c ON c.id=(SELECT x.id FROM concept_pages m JOIN concepts x
           ON x.id=m.concept_id WHERE m.page_id=p.id AND x.course=p.course AND x.active
           ORDER BY x.stars DESC,x.id LIMIT 1)
        WHERE p.course=? AND NOT EXISTS(SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id)
        ORDER BY p.id""", (course,),
    ):
        pid = row["id"]
        layer = layers.get(row["file_id"], "reference")
        if layer == "ignore":
            continue
        revisions.append((pid, row["file_id"], row["filename"], source_refs.revision(row),
                          row["title"], row["topic"], row["chapter"], row["stars"], row["tier"],
                          layer, row["practice"]))
        if hygiene.page_state(row["body"], ocr=row["ocr"]) not in ("text", "low_density"):
            continue
        protected = pid in pool.pages or pid in pool.invalid_pages
        chapter = _clean_label(row["chapter"])
        title = _clean_label(row["topic"]) or _clean_label(row["title"])
        counts = stats[chapter or title]
        counts["lecture_pages"] += layer == "lecture"
        counts["practice_count"] += row["practice"]
        if protected:
            continue
        body = source_refs.public_body(row)
        anchor = row["anchor"] or ""
        if body != row["body"] or material_tier.public_text(anchor) != anchor.strip():
            anchor = ""
        snippets = list(_snippets(anchor + "\n" + body))
        if not snippets:
            continue
        named = _FOCUS.search(" ".join((row["path"] or "", row["filename"] or "")))
        named = named or _FOCUS.fullmatch(title) or _FOCUS.fullmatch(chapter)
        marked = [s for s in snippets if _FOCUS.search(s)]
        if named or marked:
            points = snippets if named else marked
            for text in points:
                point = _FOCUS.sub("", text).strip(" ：:、，,-")
                if point:
                    focus.append(point)
                elif not named:
                    focus.extend(snippets[snippets.index(text) + 1:][:5])
        # Preserve focus statements even if the important sentence is late on a long page.
        excerpt = ""
        for line in dict.fromkeys([*marked, *snippets]):
            if len(excerpt) + len(line) > 900:
                break
            excerpt += line + "\n"
        pages.append(dict(
            page_id=pid, chapter=chapter, topic=title, stars=row["stars"] or 1,
            tier=row["tier"], layer=layer, text=excerpt.rstrip(), counts=counts,
            explicit=bool(named or marked),
            cite=hygiene.sheet_text(citation(row), keep_filename=True),
        ))
    # The intake field can also contain a teaching preference such as "先讲边界".
    # Only send explicitly marked goals or actual course topics from that field.
    for line in _snippets(setting or ""):
        point = _FOCUS.sub("", line).strip(" ：:、，,-")
        if point and (_FOCUS.search(line) or any(
            hygiene.matches_topic(p["topic"] + "\n" + p["text"], point) for p in pages
        )):
            focus.append(point)
    focus = list(dict.fromkeys(focus))
    revision = digest((revisions, focus, [(p["page_id"], p["text"]) for p in pages]))
    pages.sort(key=lambda p: (
        p["explicit"], p["tier"] == "T0", p["stars"], p["counts"]["practice_count"],
        p["counts"]["lecture_pages"],
    ), reverse=True)
    return pages, focus, revision


def _material(pages, focus, budget, en):
    cap = min(budget, 64_000)
    points = []
    remaining = cap // 4
    for point in focus:
        cost = len(json.dumps(point, ensure_ascii=False)) + 1
        if cost <= remaining:
            points.append(point)
            remaining -= cost
    payload = dict(
        language="en" if en else "zh", basis="explicit" if focus else "inferred",
        exam_points=points, pages=[],
    )
    remaining = cap - len(json.dumps(payload, ensure_ascii=False))
    if focus and not points:
        return payload
    for page in pages:
        if points and not page["explicit"] and not any(
            hygiene.matches_topic(page["topic"] + "\n" + page["text"], point)
            for point in points
        ):
            continue
        row = {k: v for k, v in page.items() if k != "cite"}
        cost = len(json.dumps(row, ensure_ascii=False)) + 2
        if cost <= remaining:
            payload["pages"].append(row)
            remaining -= cost
        if remaining < 150:
            break
    return payload


def _reference(db, course, pool, pid, quote):
    ref = source_refs.bind(db, course, dict(page_id=pid, quote=quote), pool=pool)
    if not ref["verified"] and ref.get("file_id"):
        # A Markdown link or exponent may have changed the display string.
        # Resolve its whole original sentence locally. Never send or print the raw markup.
        row = db.execute("SELECT body,anchor FROM active_pages WHERE course=? AND id=?",
                         (course, pid)).fetchone()
        for raw in re.split(r"\n|(?<=[。！？])|(?<=[.!?])\s+", "\n".join(s or "" for s in row)):
            if quote in _snippets(raw):
                ref = source_refs.bind(db, course, dict(page_id=pid, quote=raw), pool=pool)
                if ref["verified"]:
                    break
    return {k: ref.get(k) for k in ("file_id", "page_id", "source_revision", "span", "verified")}


def _validate(db, course, pool, payload, pages, text):
    """Revalidate cache hits as well. The provider never selects file names or offsets."""
    if not isinstance(text, str) or len(text) > 100_000:
        return []
    try:
        obj = cards.parse_json(text)
    except ValueError:
        return []
    rows = obj.get("items")
    if not isinstance(rows, list) or not 1 <= len(rows) <= 32 or any(
        obj.get(key) for key in ("error", "error_code", "partial", "degraded", "fallback")
    ):
        return []
    allowed = {r["page_id"] for r in payload["pages"]}
    local = {p["page_id"]: p for p in pages}
    items = []
    for row in rows:
        if not isinstance(row, dict):
            return []
        pid, priority = row.get("page_id"), row.get("priority")
        triggers = row.get("triggers")
        if (type(pid) is not int or pid not in allowed or type(priority) is not int
                or not 1 <= priority <= 100 or not isinstance(triggers, list)
                or not 1 <= len(triggers) <= 6 or not all(
                    isinstance(s, str) and len(s) <= 360
                    for s in [*triggers, *(row.get(k, "") for k in ("topic", "location", "quote", *_FIELDS))]
                )):
            return []
        page = local[pid]
        topic = hygiene.sheet_text(row.get("topic"))
        quote = row.get("quote", "").strip()
        location = hygiene.sheet_text(row.get("location"))
        triggers = list(dict.fromkeys(filter(None, map(hygiene.sheet_text, triggers))))
        fields = {k: hygiene.sheet_text(row.get(k)) for k in _FIELDS}
        if (not topic or len(topic) > 80 or not triggers or not location or not any(fields.values())
                or len(quote) < 2 or quote not in page["text"]):
            return []
        # A substring can drop a sign or a condition. Accept only complete equations.
        if fields["formula"] and not any(
            hygiene.key(line.rstrip("。")) == hygiene.key(fields["formula"].rstrip("。"))
            for line in page["text"].splitlines()
        ):
            return []
        if not hygiene.matches_topic(quote, topic) and not (
            hygiene.symbolic_formula(quote) and fields["formula"] == quote
            and hygiene.matches_topic(page["topic"], topic)
        ):
            return []
        if payload["exam_points"] and not any(
            hygiene.matches_topic(point, topic) or hygiene.matches_topic(topic, point)
            for point in payload["exam_points"]
        ):
            return []
        source = _reference(db, course, pool, pid, quote)
        if not source["verified"]:
            return []
        items.append(dict(
            topic=topic, chapter=page["chapter"], priority=priority, triggers=triggers,
            location=location, quote=quote, page_id=pid, cite=page["cite"], source=source, **fields,
        ))
    distinct = {}
    for item in sorted(items, key=lambda i: -i["priority"]):
        distinct.setdefault(hygiene.key(item["topic"]), item)
    return list(distinct.values())


def _local_items(db, course, pool, pages, en):
    # A definition outranks a repeated heading or a bare keyword in an exam list.
    # One representative excerpt per chapter/topic keeps both print views short.
    topics = {}
    for p in pages:
        lines = p["text"].splitlines()
        topic = p["topic"] or lines[0]
        chapter = p["chapter"] or ("Topics" if en else "本课考点")
        name = (hygiene.key(chapter), hygiene.key(topic))
        for line in lines:
            if (_FOCUS.fullmatch(line.strip("：: ")) or hygiene.kind(line) != "body"
                    or p["explicit"] and not hygiene.matches_topic(line, topic)):
                continue
            score = (line != topic, hygiene.matches_topic(line, topic), len(line) >= 8)
            if name not in topics or score > topics[name][0]:
                topics[name] = (score, p, chapter, topic, line)
    items, seen = [], set()
    for _, p, chapter, topic, fact in topics.values():
        if len(items) == 60:
            break
        key = hygiene.key(fact.rstrip("。."))
        if key in seen:
            continue
        if fact == chapter == topic:
            chapter = "Topics" if en else "本课考点"
        seen.add(key)
        items.append(dict(
            topic=topic, chapter=chapter,
            triggers=[topic], location=fact, concept=fact,
            page_id=p["page_id"], cite=p["cite"],
            source=_reference(db, course, pool, p["page_id"], fact),
        ))
    return items


def _sections(db, course, mode, en, structured, items, ai, pool):
    """Render the same validated rows in both formats. Keep study history local."""
    sections = defaultdict(list)
    if ai:
        for item in items:
            if mode == "open":
                sections[item["topic"]].append(
                    " → ".join((" / ".join(item["triggers"]), item["cite"], item["location"]))
                )
            else:
                for key, labels in _FIELDS.items():
                    if item[key]:
                        sections[item["topic"]].append(f"{labels[en]} · {item[key]}")
                sections[item["topic"]][-1] += " " + item["cite"]
        return sections
    seen = set()
    for item in structured["pitfalls"]:
        label = item["tag"]
        if item["kind"] == "mock":
            label = ("Mock review" if en else "模拟考回炉") + " · " + label
        detail = " → " + item["correction"] if item["correction"] else ""
        sections["Review" if en else "错题回顾"].append(
            f"{label} × {item['frequency']} · {item['stem']}{detail} {item['cite']}"
        )
        seen.add(hygiene.key(item["stem"]))
    for p in db.execute(
        """SELECT p.*,count(*) n FROM active_pages p JOIN questions q ON q.page_id=p.id
           JOIN attempts a ON a.qid=q.id AND a.course=q.course
           WHERE p.course=? AND q.course=p.course AND a.uncertain GROUP BY p.id""", (course,),
    ):
        if (p["id"] in pool.pages or p["id"] in pool.invalid_pages
                or hygiene.page_state(p["body"], ocr=p["ocr"]) not in ("text", "low_density")):
            continue
        text = hygiene.sheet_text(p["anchor"])
        label = "Uncertain" if en else "蒙对/不确定"
        cite = hygiene.sheet_text(citation(p), keep_filename=True)
        sections["Review" if en else "错题回顾"].append(f"{label} × {p['n']} · {text} {cite}")
        seen.add(hygiene.key(text))
    for item in structured["formulas"][:60]:
        sections[item["chapter"] or ("Formulas" if en else "核心公式")].append(
            f"{item['formula']} {item['cite']}"
        )
        seen.add(hygiene.key(item["formula"]))
    for pair in structured["confusion_matrix"]:
        left, right = pair["left"]["title"], pair["right"]["title"]
        if left and right and left != right:
            sections["Confusable pairs" if en else "易混对照"].append(f"{left} ↔ {right}")
    for item in items:
        fact = item["location"]
        if hygiene.key(fact) in seen:
            continue
        title = item["topic"]
        label = "" if title == item["chapter"] or fact.startswith(title) else title
        parts = (label, item["cite"], fact) if mode == "open" else (label, fact + " " + item["cite"])
        sections[item["chapter"]].append(" → ".join(filter(None, parts)))
    return sections


def local_sections(db, course, mode, en, structured):
    pool = verification.Pool(db, course)
    pages, _, _ = _collect(db, course, pool)
    items = _local_items(db, course, pool, pages, en)
    return _sections(db, course, mode, en, structured, items, False, pool)


def render(sections, mode, fmt, en):
    if mode not in ("open", "closed") or fmt not in ("html", "md"):
        raise ValueError("Unknown sheet format")
    heading = (("Page index" if en else "开卷索引页") if mode == "open"
               else ("Mistakes & recall" if en else "考前速背表"))
    if not sections:
        sections = {heading: ["Check the source page" if en else "暂无可靠要点，请核对原页。"]}
    if fmt == "html":
        return (
            '<!doctype html><meta charset="utf-8"><style>body{font:12pt/1.55 system-ui;overflow-wrap:anywhere}'
            'li{break-inside:avoid}h2{font-size:1.1em;break-after:avoid}@page{size:A4;margin:8mm}'
            '@media print{main{columns:3;column-gap:5mm}}</style><h1>' + heading + '</h1><main>'
            + "".join("<h2>" + escape(title) + "</h2><ul>"
                      + "".join("<li>" + escape(line) + "</li>" for line in dict.fromkeys(lines))
                      + "</ul>" for title, lines in sections.items()) + "</main>"
        )

    def md(text):
        return re.sub(r"([\\*_\x60\[\]])", r"\\\1", escape(text))

    return "# " + heading + "\n\n" + "\n\n".join(
        "## " + md(title) + "\n\n" + "\n".join("- " + md(line) for line in dict.fromkeys(lines))
        for title, lines in sections.items()
    )


def request(db, data, course, args, *, preview=False, cancel=None):
    """Plain reads may reuse approved results. Only an exact preview can start a send."""
    cancel = cancel or Event()
    en = args.get("lang") == "en"
    regenerate = args.get("regenerate", False)
    offline = args.get("offline", False)
    if type(regenerate) is not bool or type(offline) is not bool:
        raise ValueError("Invalid sheet options")
    db.execute("BEGIN")
    sprint.guard(db, course, "cheatsheet", args)
    saved_mode, version = db.execute(
        """SELECT mode,hex(token) FROM courses JOIN course_revisions ON name=course
           WHERE name=?""", (course,),
    ).fetchone()
    mode, fmt = args.get("mode") or saved_mode, args.get("format") or "md"
    if mode not in ("open", "closed") or fmt not in ("html", "md"):
        raise ValueError("Unknown sheet format")
    pool = verification.Pool(db, course)
    pages, focus, revision = _collect(db, course, pool)
    try:
        conf = providers.config(data)
        settings = providers._settings(conf, "cheatsheet")
        route = providers._model_route(data, "cheatsheet", conf=conf, values=settings)
    except (OSError, ValueError, TypeError):
        # Invalid or unavailable provider settings must not block local print.
        settings = dict(cache_enabled=False)
        route = dict(provider="offline", destination="offline", model="", profile="", budget=12_000)
    payload = _material(pages, focus, route["budget"], en)
    policy = providers.request_policy("cheatsheet", payload, _INSTRUCTION)
    identity = ("cheatsheet", route["profile"], digest((course, revision, payload)), digest(policy))
    token = digest((identity, route, version, regenerate, offline, settings["cache_enabled"]))
    enabled = not offline and route["provider"] != "offline" and bool(payload["pages"])
    cache = enabled and settings["cache_enabled"]

    def read():
        if cache and (raw := response_cache._read(data, identity)):
            return _validate(db, course, pool, payload, pages, raw)
        return []

    if preview:
        return dict(
            provider=route["provider"], model=route["model"], destination=route["destination"],
            preview_token=token, source_revision=revision, regenerate=regenerate,
            available=enabled, cache_hit=bool(read()), basis=payload["basis"],
            page_count=len(payload["pages"]), material=payload,
        )
    confirmed = args.get("preview_token")
    if (confirmed is not None or regenerate) and confirmed != token:
        raise providers.RouteChanged()
    items = [] if regenerate else read()
    hit, warning = bool(items), ""
    if enabled and confirmed and not items:
        db.rollback()  # Do not hold a database transaction during admission or inference.

        def recheck():
            if cancel.is_set():
                raise ValueError("Cancelled")
            db.execute("BEGIN")
            sprint.guard(db, course, "cheatsheet", args)
            current = db.execute("SELECT hex(token) FROM course_revisions WHERE course=?", (course,)).fetchone()
            if not current or current[0] != version or providers._model_route(data, "cheatsheet") != route:
                raise providers.RouteChanged()

        with response_cache._flight((Path(data).resolve(), *identity), cancel):
            recheck()
            if not regenerate:
                items = read()
                hit = bool(items)
            if not items:
                db.rollback()
                response = providers.run(
                    data, "cheatsheet", payload, cancel, instruction=_INSTRUCTION,
                    expected_route=route, bypass_cache=True,
                )
                recheck()
                if (response.get("provider") == route["provider"]
                        and not response.get("error") and not response.get("partial")):
                    items = _validate(db, course, pool, payload, pages, response.get("text"))
                if not items:
                    warning = "No verified AI result. Showing local notes." if en else "模型未返回可核对的考点，已使用本机整理。"
                elif cache:
                    operations.begin_commit()
                    response_cache._write(data, identity, json.dumps(dict(items=items), ensure_ascii=False))
    ai = bool(items)
    structured = exports.print_sheet(db, course, reindex=False, en=en, pool=pool)
    if ai:
        # Never mix unselected local topics into an exam-point-specific projection.
        selected = {item["page_id"] for item in items}
        formulas = {(item["page_id"], hygiene.key(item["formula"])) for item in items}
        structured["formulas"] = [
            r for r in structured["formulas"] if (r["page_id"], hygiene.key(r["formula"])) in formulas
        ]
        structured["confusion_matrix"] = [
            pair for pair in structured["confusion_matrix"]
            if all(pair[key]["page_id"] in selected for key in ("left", "right"))
        ]
        structured["pitfalls"] = [r for r in structured["pitfalls"] if r["page_id"] in selected]
    else:
        items = _local_items(db, course, pool, pages, en)
    sections = _sections(db, course, mode, en, structured, items, ai, pool)
    return dict(
        content=render(sections, mode, fmt, en), **structured, items=items,
        provider=route["provider"] if ai else "offline", cache_hit=hit, warning=warning,
        preview_required=enabled and not confirmed and not ai, source_revision=revision,
        basis=payload["basis"] if ai else "local",
    )
