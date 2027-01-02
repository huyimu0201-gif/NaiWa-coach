"""Read-only import. Paths stored for subsequent page verification are root-relative."""

from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import re
import stat
from zipfile import ZipFile

from . import content_hygiene, grading, material_tier, public_text
from .content_hygiene import OCR_LABEL as OCR_LABEL

SNIPPETS = {".http", ".log", ".sql", ".sh", ".py", ".c"}
TEXT = {".md", ".txt", ".csv", ".json"} | SNIPPETS
IMAGES = {".png", ".jpg", ".jpeg", ".webp"}
DOCUMENT = {".pdf", ".pptx", ".docx", ".doc", ".ppt"} | IMAGES
BLOCKED = set(
    """
    .iso .zip .rar .db .sqlite .sqlite3 .7z .tar .gz .img .raw .dmg .dd .aff .e01
    .vmdk .vmem .vmsn .vmss .vmsd .vmx .vdi .vhd .vhdx .qcow .qcow2 .ova .ovf
    .exe .dll .msi .bin .sys .com .scr .so .o .a .obj .dylib .wasm .elf
    .apk .apks .aab .dex .odex .smali .pyc .pyo .pyd .class .jar .war .aar
    .pcap .pcapng .dmp .mem .zst .xz .bz2
    """.split()
)
SKIP_FILES = {"package-lock.json", "composer.lock", "thumbs.db"}
SKIP_DIRS = {
    ".git",
    ".svn",
    ".hg",
    ".venv",
    "venv",
    "node_modules",
    "site-packages",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".gradle",
    ".idea",
    ".vscode",
    "__macosx",
    "smali",
    "apktool",
}
ROLES = {
    "question_bank": re.compile(
        r"题库|试卷|真题|习题|练习|试题|questions?|bank|papers?|exams?(?![a-z])|quizzes|quiz|exercise",
        re.I,
    ),
    "review": re.compile(r"复习|冲刺|提纲|考点|总结|review|revision|summary", re.I),
    "lab": re.compile(
        r"实训|实验|实操|实务|案例|上机|实践|(?<![a-z])labs?|cases?|workshop", re.I
    ),
    "lecture": re.compile(
        r"讲义|课件|教材|教案|授课|lecture|slides?|lessons?|ppt|courseware", re.I
    ),
}
OLE = bytes.fromhex("D0CF11E0A1B11AE1")
PAGE = r"^##[ \t]+(?:第[ \t]*(\d+)[ \t]*页|Page[ \t]+(\d+))[^\n]*$"
RULES = {
    "question": r"^(?:(?:题干|题目|问题|Q(?:uestion)?\b)\s*[:：]|(?:第\s*)?\d{1,5}(?:题|[.．](?!\d)|[、)）]))\s*[:：]?\s*(.*)",
    "option": r"^([A-H])\s*[.、．)）:：]\s*(.+)",
    "answer": r"^(?:【?(?:参考|标准|正确)?答案】?|Answer)\s*[:：]?\s*(.*)",
    "analysis": r"^(?:【?(?:答案)?解析】?|【?解答】?|Explanation|Analysis|Solution)\s*[:：]?\s*(.*)",
}


class Notice(Exception):
    """Reason code safe to expose without including exception text."""


def pdf(blob, *, probe=False):
    if re.search(rb"/Encrypt\b", blob):
        raise Notice("encrypted")
    if b"%%EOF" not in blob or not re.match(rb"%PDF-\d\.\d", blob):
        raise Notice("damaged")
    from .documents import pdf as extract

    return extract(blob, probe=True) if probe else extract(blob)


def word(blob):
    from .documents import word as extract

    return extract(blob)


def slides(blob):
    from .documents import slides as extract

    return extract(blob)


ADAPTERS = {"pdf": pdf, "word/document.xml": word, "ppt/presentation.xml": slides}


def decode(blob, ext, *, source=None):
    if ext in IMAGES:
        from . import media
        from .documents import Page

        # Reject malformed images and archive files renamed as pictures. The
        # regular media pipeline strips metadata before storage and model use.
        media._normalize(blob, None)
        return [Page("", [blob], ocr=True)]
    if blob.startswith(OLE):
        if "EncryptedPackage".encode("utf-16le") in blob:
            raise Notice("encrypted")
        if ext in (".doc", ".ppt"):
            from .documents import legacy_office

            return legacy_office(blob, ext, source)
        raise Notice("unsupported")
    if ext in SNIPPETS and blob.startswith((b"%PDF-", b"PK\x03\x04", b"\x7fELF")):
        raise Notice("blocked")
    if blob.startswith(b"%PDF-"):
        kind = "pdf"
    elif blob.startswith(b"PK\x03\x04"):
        with ZipFile(BytesIO(blob)) as z:
            entries = z.infolist()
            if any(e.flag_bits & 1 for e in entries):
                raise Notice("encrypted")
            if sum(e.file_size for e in entries) > 128 * 1024**2:
                raise Notice("oversize")
            kind = next((k for k in ADAPTERS if k in z.namelist() and "/" in k), None)
            if not kind:
                raise Notice("damaged")
    elif ext in TEXT:
        if blob.startswith((b"\xff\xfe", b"\xfe\xff")):
            text = blob.decode("utf-16")
        elif b"\x00" in blob:
            raise Notice("damaged")
        else:
            try:
                text = blob.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = blob.decode("gb18030")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        if ext in SNIPPETS:
            from .documents import snippets

            return snippets(text)
        return [text]
    else:
        raise Notice("damaged")
    return ADAPTERS[kind](blob)


def split_pages(parts, cfg):
    """Read scalar front matter and preserve explicit (possibly nonconsecutive) folios."""
    if not parts:
        raise Notice("damaged")
    if hasattr(parts[0], "images"):
        return dict(title="", ocr="", source=""), enumerate(parts, 1)
    meta = {}
    m = re.match(r"\A---[ \t]*\n(.*?)\n---[ \t]*(?:\n|$)", parts[0], re.S)
    if m:
        for line in m[1].splitlines():
            key, sep, value = line.partition(":")
            if sep:
                meta[key.strip()] = value.strip().strip("\"'")
        parts[0] = parts[0][m.end() :]
    mapped = {
        k: meta.get(cfg.get("keys", {}).get(k, k), "")
        for k in ("title", "ocr", "source")
    }
    if len(parts) == 1:
        text = parts[0]
        marks = list(re.finditer(cfg.get("page_pattern", PAGE), text, re.M | re.I))
        if marks:
            pages = [
                (
                    int(next(g for g in mark.groups() if g)),
                    text[mark.end() : nxt.start() if nxt else None],
                )
                for mark, nxt in zip(marks, marks[1:] + [None])
            ]
            prefix = text[:marks[0].start()].strip()
            if prefix:
                if pages[0][0] > 1:
                    pages.insert(0, (1, prefix))
                else:
                    # An unnumbered preamble shares the first folio. Avoid a
                    # fake page zero or two ambiguous copies of page one.
                    pages[0] = (pages[0][0], prefix + "\n" + pages[0][1].lstrip("\n"))
            return mapped, pages
    return mapped, enumerate(parts, 1)


def _unbold(text):
    # Only unwrap paired Markdown emphasis, not Python's power operator.
    return re.sub(r"(?<![\w*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![\w*])", r"\1", text)


def cells(line):
    return [
        _unbold(v.strip()) for v in re.split(r"(?<!\\)\|", line.strip("|"))
    ]


_ANSWER_COLUMN = re.compile(r"(?:标准|正确|参考)?答案|Answers?(?: key)?", re.I)
_STEM_COLUMN = re.compile(r"题干|题目|问题|question|stem", re.I)
_ANALYSIS_COLUMN = re.compile(r"解析|解释|说明|analysis|explanation", re.I)


def question_header(row):
    return any(_ANSWER_COLUMN.fullmatch(x) for x in row) or (
        any(_STEM_COLUMN.fullmatch(x) for x in row)
        and any(
            _ANALYSIS_COLUMN.fullmatch(x) or re.fullmatch("(?:选项)?A|选项", x, re.I)
            for x in row
        )
    )


def question_row(header, row):
    if len(row) != len(header) or all(re.fullmatch(r"[-: ]*", x) for x in row):
        return None
    stem = answer = analysis = ""
    options = []
    for name, value in zip(header, row):
        if _STEM_COLUMN.search(name):
            stem = value
        elif _ANSWER_COLUMN.fullmatch(name):
            answer = value
        elif _ANALYSIS_COLUMN.search(name):
            analysis = value
        elif match := re.fullmatch(r"(?:选项)?([A-H])(?:选项)?", name, re.I):
            if value:
                options.append(match[1] + ". " + value)
        elif name == "选项":
            options.append(value)
    if not stem and len(row) > 3 and "答案" in header[3]:
        stem = row[2]
    return stem, "\n".join(options), answer, analysis


def _marked_lines(body):
    """Keep fenced examples literal, even when they contain bank syntax."""
    lines = body.splitlines()
    start, fence = 0, ""
    for index, line in enumerate(lines):
        if fence:
            marker = line.strip()
            if marker.startswith(fence) and not marker.strip(fence[0]):
                for i in range(start, index + 1):
                    yield lines[i], True
                fence = ""
        elif marker := re.match(r"^\s*(```+|~~~+)", line):
            start, fence = index, marker[1]
        else:
            yield line, False
    if fence:
        # Never allow an unmatched opener to absorb a later answer into the stem.
        for i in range(start, len(lines)):
            yield lines[i], False


_HEADING = re.compile(
    r"^\s*(?:#{1,6}\s+|第[一二三四五六七八九十百零〇\d]+\s*[章节篇部]|chapter\s+\d+\b)", re.I
)


def questions(body, rules, bank, *, public_lines=None):
    """Project stems and adjacent lecture blocks in order, omitting private fields."""
    rows = []
    item = None
    field = 0
    header = None
    public = [] if public_lines is None else public_lines

    def finish():
        if item:
            public.extend(item[0])
            public.extend(item[1])
        if item and item[0] and (bank or item[1] or item[2]):
            rows.append(tuple("\n".join(lines).strip() for lines in item))

    for raw, code in _marked_lines(body):
        if code:
            (item[field] if item else public).append(raw)
            continue
        line = re.sub(r"^#+\s+", "", _unbold(raw.strip()))
        bullet = re.match(r"^[-*]\s+(.+)", line)
        if bullet and any(pattern.match(bullet[1]) for pattern in rules.values()):
            line = bullet[1]
        if "|" in line:
            cells_in_row = cells(line)
            if question_header(cells_in_row):
                finish()
                item, header = None, cells_in_row
                continue
            if header:
                row = question_row(header, cells_in_row)
                if row and row[0]:
                    rows.append(row)
                    public.extend(value for value in row[:2] if value)
                continue
        header = None
        if _HEADING.match(raw) and not any(
            rules[key].match(line) for key in ("analysis", "answer", "option", "question")
        ):
            finish()
            item = None
        if not (item or rules["question"].match(line)):
            if not re.match(r"(?i)^\s*(?:Anchor|锚点)\s*[:：]", line):
                public.append(raw)
            continue
        for fragment in public_text.split_inline(line):
            line = fragment.strip()
            if not line:
                continue
            for name in ("analysis", "answer", "option", "question"):
                if match := rules[name].match(line):
                    break
            else:
                if item:
                    item[field].append(line)
                continue
            if name == "question":
                finish()
                item = [[match[1]] if match[1] else [], [], [], []]
                field = 0
            elif item:
                field = {"option": 1, "answer": 2, "analysis": 3}[name]
                value = line if field == 1 else match[1]
                item[field].append(value)
    finish()
    result = []
    for stem, options, answer, analysis in rows:
        if content_hygiene.missing_page_text(answer):
            answer = ""
        key = grading.answer_key(answer)
        if key != answer:
            analysis = "\n".join(filter(None, (answer[len(key):].strip(), analysis)))
            answer = key
        match = re.fullmatch(r"([A-H]{1,8})[、.．:：)）\s]+(.+)", answer, re.S)
        if match and (options or len(match[1]) == 1):
            analysis = "\n".join(filter(None, (analysis, answer)))
            answer = match[1]
        result.append((stem, options, answer, analysis))
    return result


def transcript(text):
    """Separate photographed questions from any printed solution before FTS."""
    rules = {key: re.compile(pattern, re.I) for key, pattern in RULES.items()}
    # Consume the entire marker once. A zero-width lookahead can split
    # 参考答案 into overlapping fragments and publish the prefix as a stem.
    text = public_text.SOLUTION.sub(r"\n\g<0>", text).strip()
    quiz = questions(text, rules, True)
    prefix = []
    for line in text.splitlines():
        clean = line.strip().lstrip("#* ")
        if rules["answer"].match(clean) or rules["analysis"].match(clean):
            if not quiz and any(line.strip() for line in prefix):
                # A photographed standalone problem may have no question
                # number. Preserve the solution separately and quarantine the
                # original picture via the same reveal guard as numbered items.
                quiz = questions("Q: " + text, rules, True)
                if quiz:
                    prefix.clear()
            break
        if quiz and (rules["question"].match(clean) or "|" in clean):
            break
        prefix.append(line)
    return "\n".join(prefix + [f"Q: {q[0]}\n{q[1]}" for q in quiz]).strip(), quiz


def anchor_for(body, template, title, cfg):
    defaults = {
        "stem_formula": r"=|公式|定理|theorem|∑|≈",
        "domain_anchor": r"第.{1,8}条|GB[-/ ]|步骤|命令|→|流程|rule|command",
        "cybersec_ops": r"核心流程|链路|流程|步骤|原理|特征|防护|第.{1,8}条|→|HTTP/\d|^#",
    }
    pattern = cfg.get("anchors", {}).get(template, defaults.get(template, r"^#"))
    for line in body.splitlines():
        if re.search(pattern, line, re.I):
            return line.strip()[:240]
    return title


def linked(path):
    return _link_info(path.lstat())


def _link_info(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def roots(db, course):
    return db.execute(
        """SELECT r.*,count(b.path) AS files FROM source_roots r
        LEFT JOIN bindings b ON b.root_id=r.id WHERE r.course=? GROUP BY r.id ORDER BY r.id""",
        (course,),
    ).fetchall()


def source_dir(db, root):
    data = Path(db.execute("pragma database_list").fetchone()[2]).parent
    return _source_path(data, root)


def _source_path(data, root):
    from . import material_uploads

    if not isinstance(root, (str, Path)) or not str(root).strip():
        raise ValueError("Expected a source directory")
    data = Path(data).expanduser().resolve()
    if isinstance(root, str) and root.startswith(material_uploads.PREFIX):
        root = material_uploads.folder(data, root[len(material_uploads.PREFIX) :])
    path = Path(root).expanduser().absolute()
    if not path.is_dir() or any(linked(item) for item in (path, *path.parents)):
        raise ValueError("Expected a regular source directory")
    path = path.resolve()
    if material_uploads.managed(data, root) and root == path:
        return path
    if data.is_relative_to(path) or path.is_relative_to(data):
        raise ValueError("Keep sources separate from study data")
    return path


def _skip_dir(name):
    return name in SKIP_DIRS or name.startswith("smali_classes")


def _entries(folder):
    """Prune noise before stat, per-file progress, hashing, or converter lookup."""
    if _skip_dir(folder.name.lower()) or linked(folder):
        return [], [], ["."]
    directories, files, blocked = [], [], []
    with os.scandir(folder) as entries:
        for entry in entries:
            name = entry.name
            key = name.lower()
            try:
                if entry.is_dir(follow_symlinks=False):
                    if not _skip_dir(key) and not _link_info(
                        entry.stat(follow_symlinks=False)
                    ):
                        directories.append(entry)
                        continue
                elif not entry.is_symlink():
                    ext = os.path.splitext(key)[1]
                    if (
                        ext not in BLOCKED
                        and not re.fullmatch(r"\.(?:ex?|lx?)\d{2,3}", ext)
                        and not key.startswith("~$")
                        and key not in SKIP_FILES
                    ):
                        files.append((entry, ext))
                        continue
            except OSError:
                pass
            blocked.append(name)
    return directories, files, blocked


def _scan(root, safe, limit):
    """One metadata-only walker for previews, imports and incremental sync."""
    from . import papers

    pending = [root]
    while pending:
        base = pending.pop()
        try:
            directories, files, blocked = _entries(base)
        except OSError:
            yield base, [], ["."], []
            continue
        pending.extend(sorted((base / d.name for d in directories), reverse=True))
        prefix = (Path(root.name) / base.relative_to(root)).as_posix() + "/"
        documents, oversize = [], []
        for entry, ext in files:
            name = entry.name
            relative = prefix + name
            bank = "题库" in relative or "question" in relative.lower()
            try:
                info = entry.stat(follow_symlinks=False)
                if _link_info(info) or not stat.S_ISREG(info.st_mode):
                    blocked.append(name)
                elif info.st_size > limit:
                    oversize.append(name)
                elif ext not in TEXT and ext not in DOCUMENT:
                    blocked.append(name)
                elif ext in IMAGES and (
                    re.search(r"\.p[0-9]+\.[^.]+$", name, re.I)
                    or papers.detect(name, []) == "answer"
                ):
                    # Previews belong to the referenced page. A standalone
                    # import could otherwise expose a sealed paper sidecar.
                    blocked.append(name)
                elif safe and (
                    ext not in {".md", ".txt"} or not (bank or "_知识库md" in relative)
                ):
                    blocked.append(name)
                else:
                    # Restricted mode keeps its original allow-list. In normal
                    # mode an unanswered stem in a past paper is also a quiz.
                    documents.append(
                        (name, bank or material_tier.layer(relative) == "bank")
                    )
            except OSError:
                blocked.append(name)
        yield base, documents, blocked, oversize


def _role(folder):
    for part in reversed(folder.parts):
        for role, pattern in ROLES.items():
            if pattern.search(part):
                return role
    return "other"


def _preview(root, safe, limit):
    item = dict(
        documents=0,
        skipped_noise=0,
        oversize=0,
        roles=[],
        files=[],
        layers=dict.fromkeys(material_tier.LAYERS, 0),
    )
    for base, files, skipped, large in _scan(root, safe, limit):
        item["documents"] += len(files)
        item["skipped_noise"] += len(skipped)
        item["oversize"] += len(large)
        if files:
            folder = base.relative_to(root)
            for filename, _ in sorted(files):
                detail = material_tier.predict(
                    (folder / filename).as_posix(), root=root.name
                )
                item["files"].append(detail)
                item["layers"][detail["layer"]] += 1
            item["roles"].append(
                dict(name=folder.as_posix(), role=_role(folder), documents=len(files))
            )
    return item


def material_preview(data_dir, path, safe=False, config=None):
    """Read directory metadata only, including materials directly at the root."""
    if type(safe) is not bool:
        raise ValueError("Expected boolean safe")
    root = _source_path(data_dir, path)
    limit = int((config or {}).get("ingest", {}).get("max_mb", 50) * 1024**2)
    return _preview(root, safe, limit)


def ingest_preview(data_dir, path, safe=False, config=None):
    """Inspect first-level courses without opening materials or modifying the DB."""
    if type(safe) is not bool:
        raise ValueError("Expected boolean safe")
    root = _source_path(data_dir, path)
    cfg = (config or {}).get("ingest", {})
    limit = int(cfg.get("max_mb", 50) * 1024**2)
    folders, _, blocked = _entries(root)
    totals = dict(courses=[], documents=0, skipped_noise=len(blocked), oversize=0)
    for entry in sorted(folders, key=lambda item: item.name.casefold()):
        name = entry.name
        if not name.strip() or len(name) > 120 or not name.isprintable():
            totals["skipped_noise"] += 1
            continue
        attrs = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
        hidden = (
            name.startswith(("_", "."))
            or attrs & stat.FILE_ATTRIBUTE_HIDDEN
            or re.search(r"备份|运维|backup|maintenance", name, re.I)
        )
        item = dict(_preview(root / name, safe, limit), course=name)
        item["selected"] = not hidden and item["documents"] > item["layers"]["ignore"]
        totals["courses"].append(item)
        for metric in ("documents", "skipped_noise", "oversize"):
            totals[metric] += item[metric]
    return totals


def _stamp(info):
    return f"{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def _relink(db, previous, current):
    """Versions are immutable. Preserve old sources for previous exams and cards."""
    if (
        not previous
        or previous == current
        or db.execute("SELECT 1 FROM bindings WHERE file_id=?", (previous,)).fetchone()
    ):
        return
    db.execute("INSERT OR IGNORE INTO retired_files VALUES(?)", (previous,))
    rows = db.execute(
        "SELECT id,num,anchor,body FROM pages WHERE file_id=?", (current,)
    ).fetchall()
    # Pair unchanged pages first so an inserted page cannot steal a saved topic.
    old = db.execute(
        "SELECT id,num,anchor,body FROM pages WHERE file_id=?", (previous,)
    ).fetchall()
    unmatched = {p["id"]: p for p in rows}
    pairs = {}
    for fields in (("body", "anchor"), ("anchor", "num"), ("anchor",), ("num",)):
        lookup = {}
        for p in unmatched.values():
            key = tuple(p[k] for k in fields)
            lookup[key] = p["id"] if key not in lookup else None
        for p in old:
            if p["id"] in pairs:
                continue
            pid = lookup.get(tuple(p[k] for k in fields))
            if pid in unmatched:
                pairs[p["id"]] = pid
                del unmatched[pid]
    for before, after in pairs.items():
        # A folio number alone does not identify a skill. If an automatic topic
        # changed, let the reducer match the new topic across all live files.
        db.execute(
            """INSERT OR IGNORE INTO concept_pages(concept_id,page_id,position)
            SELECT m.concept_id,?,m.position FROM concept_pages m JOIN concepts c
            ON c.id=m.concept_id JOIN pages old ON old.id=m.page_id
            JOIN pages fresh ON fresh.id=?
            WHERE m.page_id=? AND c.active AND (c.locked OR c.origin='model'
              OR (old.anchor=fresh.anchor AND (old.anchor!=old.title OR old.body=fresh.body)))""",
            (after, after, before),
        )


def _prepare_pages(path, parts, template, cfg, bank, rules):
    from . import media

    issues = []
    prepared = []
    meta, pages = split_pages(parts, cfg)
    title = meta["title"] or Path(meta["source"].replace("\\", "/")).stem or path.stem
    ocr = meta["ocr"].lower() not in {"", "false", "0", "no", "否", "none", "null"}
    literal = path.suffix.lower() in SNIPPETS
    for num, page in pages:
        text = page.rstrip("\n") if literal else page.strip()
        scan = bool(ocr or getattr(page, "ocr", False))
        # A repeated option doesn't establish that a whole question was
        # duplicated. Even a perfectly periodic layer is only a warning.
        if not literal and len(text) >= 40:
            block = text + "\n" if "\n" in text else text
            if block in (block + block)[1:-1]:
                issues.append("repeated_layer")
        main, marker, notes = text.partition(public_text.NOTES)
        private = None
        if not literal and marker and public_text.SOLUTION.search(notes):
            private = text
            text = main.rstrip()
            marker = ""
        explicit = re.search(r"(?im)^\s*(?:Anchor|锚点)\s*[:：]\s*(.+)$", text)
        public = []
        quiz = [] if literal else questions(main, rules, bank, public_lines=public)
        if private:
            # Only attach a note key to a single unambiguous, unkeyed question.
            marked = public_text.SOLUTION.search(notes)
            candidates = questions(main + "\n" + notes[marked.start():], rules, True)
            if len(candidates) == 1 and (not quiz or not quiz[0][2]):
                quiz = candidates
        if quiz:
            text = "\n".join(public)
            if marker:
                text += "\n" + marker + notes
        state = content_hygiene.page_state(text, ocr=scan)
        if not literal:
            issues.extend(content_hygiene.page_warnings(text))
        if state == "empty":
            text = ""
            quiz = []
        if state in ("scan", "empty", "low_density"):
            issues.append(state)
        if scan and len("".join(text.split())) < 40 and text:
            issues.append("low_density")
        caption = getattr(page, "heading", "") or title
        if quiz or private:
            caption = public_text.visible(caption) or path.stem
        anchor = (
            explicit[1][:240] if explicit else anchor_for(text, template, caption, cfg)
        )
        images = []
        for raw in getattr(page, "images", ()):
            try:
                images.append(media._normalize(raw, None))
            except (ValueError, ImportError):
                issues.append("unreadable_image")
        if quiz or private:
            anchor = public_text.visible(anchor) or caption
        prepared.append((num, caption, text, int(scan), anchor, quiz, images, private))
    return prepared, issues


def _save_pages(db, course, fid, path, prepared, issue, stats):
    from . import media

    pages, issues = prepared
    for reason in issues:
        issue(reason)
    for num, caption, text, ocr, anchor, quiz, images, private in pages:
        stats["ocr"] += ocr
        pid = db.execute(
            """INSERT INTO pages(course,file_id,filename,num,title,body,ocr,anchor)
            VALUES (?,?,?,?,?,?,?,?)""",
            (course, fid, path.name, num, caption, text, ocr, anchor),
        ).lastrowid
        if private:
            db.execute("INSERT INTO private_page_text VALUES(?,?)", (pid, private))
        db.execute(
            "INSERT INTO idx(rowid,title,anchor,body) VALUES (?,?,?,?)",
            (pid, caption, anchor, text),
        )
        db.executemany(
            """INSERT INTO questions(course,page_id,stem,options,answer,analysis,label)
               VALUES (?,?,?,?,?,?,?)""",
            [(course, pid, *q, OCR_LABEL if ocr else "") for q in quiz],
        )
        for image in images:
            stored = media.store_normalized(db, course, image)
            db.execute("INSERT OR IGNORE INTO page_media VALUES(?,?)", (pid, stored["id"]))
        stats["pages"] += 1
        stats["questions"] += len(quiz)


def empty_stats():
    return dict.fromkeys(
        (
            "files",
            "pages",
            "questions",
            "duplicates",
            "oversize",
            "blocked",
            "skipped_noise",
            "missing_adapter",
            "issues",
            "ocr",
            "unchanged",
            "updated",
            "ignored_meta",
        ),
        0,
    )


def ingest(
    db,
    root,
    course,
    config=None,
    *,
    safe=None,
    verify_hash=False,
    progress=None,
    paper_source=False,
    tier_batch=None,
    include_meta=None,
    check_publish=None,
    appended_files=None,
):
    from . import index_scope, papers

    root = source_dir(db, root)
    if (
        safe is not None
        and type(safe) is not bool
        or type(verify_hash) is not bool
        or type(paper_source) is not bool
        or include_meta is not None
        and type(include_meta) is not bool
    ):
        raise ValueError("Expected boolean flags")
    cfg = (config or {}).get("ingest", {})
    limit = int(cfg.get("max_mb", 50) * 1024**2)
    rules = {k: re.compile(cfg.get(k + "_pattern", v), re.I) for k, v in RULES.items()}
    if check_publish:
        if not db.in_transaction:
            db.execute("BEGIN IMMEDIATE")
        check_publish()
    template = db.execute(
        "SELECT template FROM courses WHERE name=?", (course,)
    ).fetchone()[0]
    db.execute(
        "INSERT OR IGNORE INTO source_roots(course,root,safe) VALUES(?,?,?)",
        (course, str(root), int(bool(safe))),
    )
    rid, restricted, keep_meta = db.execute(
        "SELECT id,safe,include_meta FROM source_roots WHERE course=? AND root=?",
        (course, str(root)),
    ).fetchone()
    if safe is None:
        safe = bool(restricted)
    elif safe != restricted:
        db.execute("UPDATE source_roots SET safe=? WHERE id=?", (safe, rid))
        db.execute("UPDATE bindings SET stamp='' WHERE root_id=?", (rid,))
    if include_meta is None:
        include_meta = bool(keep_meta)
    elif include_meta != keep_meta:
        db.execute(
            "UPDATE source_roots SET include_meta=? WHERE id=?", (include_meta, rid)
        )
    stats = empty_stats()
    # Direct library callers may supply their own all-or-nothing transaction.
    # The service and progress-aware callers publish validated files separately.
    managed = check_publish is not None or progress is not None
    version_sql = "SELECT source_token FROM course_revisions WHERE course=?"
    version = None

    def before_io():
        nonlocal version
        if managed:
            db.commit()
            version = db.execute(version_sql, (course,)).fetchone()

    def publish():
        if not managed or db.in_transaction:
            return
        db.execute("BEGIN IMMEDIATE")
        if check_publish:
            check_publish()
        if (not version or db.execute(version_sql, (course,)).fetchone() != version
                or not db.execute(
                    """SELECT 1 FROM source_roots r JOIN courses c ON c.name=r.course
                    WHERE r.id=? AND r.root=? AND r.course=? AND r.safe=?
                        AND r.include_meta=? AND c.template=?""",
                    (rid, str(root), course, safe, include_meta, template),
                ).fetchone()):
            raise ValueError("Sources changed while importing")

    def directories():
        before_io()
        for entry in _scan(root, safe, limit):
            yield entry
            before_io()

    def issue(reason):
        publish()
        if not db.execute(
            "SELECT 1 FROM issues WHERE course=? AND path=? AND reason=?",
            (course, rel, reason),
        ).fetchone():
            db.execute("INSERT INTO issues VALUES (?,?,?)", (course, rel, reason))
        stats["issues"] += 1
        if reason.startswith("duplicate_"):
            stats["duplicates"] += 1
        if reason in ("oversize", "blocked", "missing_adapter"):
            stats[reason] += 1
        if reason == "blocked":
            stats["skipped_noise"] += 1

    scanned = 0
    rejected = set()
    for base, files, blocked, oversize in directories():
        if blocked:
            publish()
            # Keep the existing issues ledger without committing once per noise file.
            prefix = base.relative_to(root).as_posix() + "/" if base != root else ""
            db.executemany(
                """INSERT INTO issues SELECT :course,:path,'blocked'
                WHERE NOT EXISTS (
                    SELECT 1 FROM issues
                    WHERE course=:course AND path=:path AND reason='blocked'
                )""",
                (dict(course=course, path=prefix + name) for name in blocked),
            )
            for k in ("issues", "blocked", "skipped_noise"):
                stats[k] += len(blocked)
        for name in oversize:
            rel = (base / name).relative_to(root).as_posix()
            issue("oversize")
        for name, bank in sorted(files):
            path = base / name
            rel = path.relative_to(root).as_posix()
            if not include_meta and material_tier.layer(rel, root.name) == "ignore":
                stats["ignored_meta"] += 1
                stats["skipped_noise"] += 1
                continue
            before_io()
            if progress:
                progress("scan", scanned, 0, name)
            scanned += 1
            ext = path.suffix.lower()
            try:
                if (
                    linked(path)
                    or not path.is_file()
                    or not path.resolve().is_relative_to(root)
                ):
                    raise Notice("blocked")
                info = path.stat()
                if info.st_size > limit:
                    raise Notice("oversize")
                prior = db.execute(
                    "SELECT file_id,stamp FROM bindings WHERE root_id=? AND path=?",
                    (rid, rel),
                ).fetchone()
                previous = prior["file_id"] if prior else None
                role = None
                stamp = _stamp(info)
                if prior and prior["stamp"] == stamp and not verify_hash:
                    if (
                        paper_source
                        and ext == ".pdf"
                        and not papers.is_answer(db, prior["file_id"])
                    ):
                        publish()
                        papers.seal_source(db, prior["file_id"], "paper")
                        material_tier.record(db, course, prior["file_id"], rel, "paper")
                    stats["unchanged"] += 1
                    continue
                with path.open("rb") as stream:
                    head = stream.read(8)
                    if safe and head.startswith((b"PK\x03\x04", b"%PDF-", OLE)):
                        raise Notice("blocked")
                    # Do not ask BufferedReader to reserve the entire 50 MiB
                    # policy limit for each tiny note in a large directory.
                    blob = head + stream.read(max(0, info.st_size + 1 - len(head)))
                if len(blob) > limit:
                    raise Notice("oversize")
                if len(blob) != info.st_size or _stamp(path.stat()) != stamp:
                    raise Notice("changed_during_read")
                digest = sha256(blob).hexdigest()
                if digest in rejected:
                    raise Notice("duplicate_same")
                matches = dict(
                    db.execute("SELECT course,id FROM files WHERE hash=?", (digest,))
                )
                fid = matches.get(course)
                if not fid:
                    # For an identified paper only probe the header and folio
                    # count here. PDF extraction itself belongs to the resumable
                    # split task, not a second full pass at folder-scan time.
                    if (
                        ext == ".pdf"
                        and blob.startswith(b"%PDF-")
                        and papers.detect(name, [], paper_source)
                    ):
                        parts = pdf(blob, probe=True)
                    elif ext in (".doc", ".ppt"):
                        parts = decode(blob, ext, source=root)
                    else:
                        parts = decode(blob, ext)
                    if not parts:
                        raise Notice("damaged")
                    if ext == ".log" or re.search(
                        r"日志|(?:^|[-_. ])log(?:[-_. ]|$)", name, re.I
                    ):
                        # Keep even a single structured log record; a bare word
                        # is still a fragment under the historical size limit.
                        line = parts[0].strip()
                        if len(line) < cfg.get("min_log_chars", 300) and not (
                            ext in SNIPPETS and re.search(r"[\s=:\[\],{}]", line)
                        ):
                            raise Notice("fragment")
                    if ext == ".pdf" and blob.startswith(b"%PDF-"):
                        old = db.execute(
                            "SELECT role FROM paper_sources WHERE file_id=?", (previous,)
                        ).fetchone()
                        role = papers.detect(name, parts, paper_source or (old and old[0] == "paper"))
                    if not role:
                        prepared = _prepare_pages(path, parts, template, cfg, bank, rules)
                    if _stamp(path.stat()) != stamp:
                        raise Notice("changed_during_read")
            except Notice as ex:
                issue(str(ex))
                continue
            except ImportError:
                issue("missing_adapter")
                continue
            except Exception:
                if managed and db.in_transaction:
                    raise
                issue("damaged")
                continue

            publish()
            if fid == previous and fid:
                stats["unchanged"] += 1
                if not paper_source:
                    if stamp != prior["stamp"]:
                        db.execute(
                            "UPDATE bindings SET stamp=? WHERE root_id=? AND path=?",
                            (stamp, rid, rel),
                        )
                    continue
            elif fid:
                issue("duplicate_same")
            else:
                if matches:
                    issue("duplicate_cross")
                db.execute("SAVEPOINT imported_file")
                before_file = stats.copy()
                if appended_files == [] and (role or prepared[0]):
                    # Capture the pre-append outline atomically with the first
                    # new source, never on an unchanged sync or duplicate upload.
                    index_scope.mark_existing(db, course)
                fid = db.execute(
                    "INSERT INTO files(course,root,path,hash) VALUES(?,?,?,?)",
                    (course, str(root), rel, digest),
                ).lastrowid
                if safe:
                    db.execute("INSERT INTO text_only VALUES (?)", (fid,))
                before = stats["pages"]
                try:
                    if role:
                        # Do not pass unredacted pages through the lecture parser.
                        papers.register(db, course, fid, path, role, len(parts))
                        stats["pages"] += len(parts)
                    else:
                        _save_pages(db, course, fid, path, prepared, issue, stats)
                except (ValueError, OverflowError, OSError, Notice):
                    # A malformed page marker or damaged media must not leave
                    # a half-indexed file, nor roll back the previous good one.
                    db.execute("ROLLBACK TO imported_file")
                    db.execute("RELEASE imported_file")
                    stats.update(before_file)
                    issue("damaged")
                    continue
                db.execute("RELEASE imported_file")
                if stats["pages"] == before:
                    rejected.add(digest)
                    db.execute("DELETE FROM files WHERE id=?", (fid,))
                    db.execute("DELETE FROM text_only WHERE file_id=?", (fid,))
                    continue
                stats["files"] += 1
                if appended_files is not None:
                    appended_files.append(fid)
            if paper_source and ext == ".pdf" and not papers.is_answer(db, fid):
                papers.seal_source(db, fid, "paper")
                role = "paper"
            material_tier.record(
                db, course, fid, rel, role, previous, tier_batch, root=root.name
            )
            if previous and previous != fid:
                stats["updated"] += 1
            db.execute(
                """INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(root_id,path)
                        DO UPDATE SET file_id=excluded.file_id,stamp=excluded.stamp""",
                (rid, rel, fid, stamp),
            )
            if db.execute("DELETE FROM retired_files WHERE id=?", (fid,)).rowcount:
                if appended_files == []:
                    # A previously indexed hash can be the first item of a
                    # mixed upload. Include its surviving links in the baseline.
                    index_scope.mark_existing(db, course)
                if appended_files is not None:
                    appended_files.append(fid)
                db.execute(
                    """UPDATE page_maps SET applied=0
                    WHERE page_id IN (SELECT id FROM pages WHERE file_id=?)""",
                    (fid,),
                )
            _relink(db, previous, fid)
    if stats["questions"] or stats["updated"]:
        publish()
        refresh_frequency(db, course)
    return stats


def refresh_frequency(db, course):
    db.execute(
        """WITH counts AS MATERIALIZED (
                SELECT id, count(*) OVER (PARTITION BY stem,options) AS appearances
                FROM active_questions WHERE course=? AND parent IS NULL AND label=''
            ) UPDATE questions SET frequency=appearances
            FROM counts WHERE questions.id=counts.id AND frequency!=appearances""",
        (course,),
    )
