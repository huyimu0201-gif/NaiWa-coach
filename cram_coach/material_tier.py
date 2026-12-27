"""Local, metadata-first classification with optional index-role review."""

from collections import Counter
from pathlib import PurePosixPath
import re
import heapq
import unicodedata


FINAL = re.compile(
    r"期末|必会|必考|必背|划重点|画重点|老师重点|重点提纲|复习重点|真题|原题|历年卷|"
    r"(?<![a-z])(?:finals?|past[ _-]*papers?|must[ _-]*know)(?![a-z])",
    re.I,
)
PRACTICE = re.compile(
    r"作业|实验|实训|练习|习题|平时|测验|随堂|小测|期中|"
    r"(?<![a-z])(?:labs?|assignments?|homework|hw|quiz(?:zes)?|exercises?|midterms?|practice)(?![a-z])",
    re.I,
)
TIERS = ("T0", "T1", "T2")
LAYERS = ("lecture", "bank", "reference", "ignore")
# Match administrative artifacts by complete path component. In particular
# "notes", a chapter about "progress bars", and a textbook index are useful.
_META = re.compile(
    r"(?:_+index|_*progress(?=$|\.|[ _-]\d)|_*learning[ _-]?log|_*study[ _-]?plan|_*chat[ _-]?history"
    r"|_*学习(?:对话|进度|记录|日志)|_*评分复盘|_*冲刺排期|_*错题复盘|_*备份|_*backup"
    r"|\.DS_Store|desktop\.ini|_*README|_*CHANGELOG)(?:$|[ _.-])",
    re.I,
)
_BANK = re.compile(
    r"题库|历年卷|考试卷|试题|真题|试卷|习题|练习题|模拟卷|"
    r"(?<![a-z])(?:questions?|quizzes|quiz|bank|exams?|mock|exercises?|past[ _-]*papers?)(?![a-z])",
    re.I,
)
_LECTURE = re.compile(
    r"主干|讲义|教材|课件|教案|课本|授课|精讲|"
    r"(?<![a-z])(?:lectures?|textbooks?|slides?|lessons?|pptx?|courseware)(?![a-z])",
    re.I,
)
_REFERENCE = re.compile(
    r"参考|笔记|拓展|辅助|补充|法[条规]|案例|(?<![a-z])(?:notes?|references?|supplements?)(?![a-z])",
    re.I,
)


def _location(path, root):
    # Importing one course via separate PPT and bank roots should produce
    # the same labels as selecting their parent. Never expose the full root.
    folder = PurePosixPath(str(root or "").replace("\\", "/")).name
    return f"{folder}/{path}" if folder else path


def layer(path, root=""):
    """Infer a document's use, independently of its exam priority."""
    value = unicodedata.normalize("NFKC", _location(path, root)).replace("\\", "/")
    parts = PurePosixPath(value).parts
    if any(_META.match(part) for part in parts):
        return "ignore"
    # The most specific label wins. A past paper in a lecture folder is a bank.
    for part in reversed(parts):
        if _BANK.search(part):
            return "bank"
        if _LECTURE.search(part):
            return "lecture"
        if _REFERENCE.search(part):
            return "reference"
    if value.lower().endswith((".ppt", ".pptx", ".pdf", ".doc", ".docx")):
        return "lecture"
    return "reference"


def source_layers(db, course):
    """Classify legacy imports too. Keep excluded files in the source archive."""
    layers = {}
    for fid, path, root, keep in db.execute(
        """SELECT f.id,f.path,f.root,r.include_meta FROM files f
        LEFT JOIN source_roots r ON r.course=f.course AND r.root=f.root
        WHERE f.course=? AND NOT EXISTS (SELECT 1 FROM retired_files t WHERE t.id=f.id)""",
        (course,),
    ):
        role = layer(path or "", root)
        layers[fid] = "reference" if keep and role == "ignore" else role
    return layers


def coverage(db, course, nodes):
    """Count a page and an original item only once per chapter, never generated variants."""
    roles = source_layers(db, course)
    seen, exercises = {}, {}
    chapters = {node["id"]: node["chapter"] for node in nodes}
    for name in chapters.values():
        seen.setdefault(name, {})
        exercises.setdefault(name, set())
    for cid, pid, fid, stem, options in db.execute(
        """SELECT c.id,p.id,p.file_id,q.stem,q.options
        FROM concepts c JOIN concept_pages m ON m.concept_id=c.id
        JOIN active_pages p ON p.id=m.page_id AND p.course=c.course
        LEFT JOIN active_questions q ON q.page_id=p.id AND q.course=c.course
           AND (q.concept_id IS NULL OR q.concept_id=c.id)
           AND q.label='' AND q.parent IS NULL
        WHERE c.active AND c.course=?""",
        (course,),
    ):
        role = roles.get(fid, "reference")
        if role == "ignore" or cid not in chapters:
            continue
        chapter = chapters[cid]
        seen[chapter][pid] = role
        if stem:
            exercises[chapter].add((stem, options))
    result = []
    for chapter, pages in seen.items():
        counts = Counter(pages.values())
        result.append(
            dict(
                chapter=chapter,
                lecture_pages=counts["lecture"],
                bank_pages=counts["bank"],
                reference_pages=counts["reference"],
                questions=len(exercises[chapter]),
                missing_lecture=not counts["lecture"],
                missing_bank=not exercises[chapter],
            )
        )
    return result


_CONTENTS = re.compile(
    r"目\s*录|章节索引|(?:table\s+of\s+)?\bcontents\b|^\s*chapter\s+\d+.*\.{3}",
    re.I | re.M,
)
_KEY = re.compile(
    r"考点|考核范围|题型|分值|掌握要求|得分|重要公式|复习提纲|exam\s+(?:topics|scope)|\d+\s*(?:分\b|points?\b|marks?\b)",
    re.I,
)
_STRONG = re.compile(
    r"期末(?:考试|复习|重点|必会)|必考|真题|历年卷|老师(?:划|画)?重点|(?:past\s+paper|final\s+exam)\b",
    re.I,
)
_KEYS = re.compile(
    r"(?im)(?:^\s*(?:#{1,6}\s*)?(?:【?(?:参考|正确|标准)?答案】?|\banswer key\b)"
    r"|【(?:(?:参考|正确|标准)?答案|解析)】"
    r"|(?:(?:参考|正确|标准)?答案|解析|解答|\b(?:answers?|solution|explanation|analysis))\s*[:：])"
)
INSTRUCTION = """仅复核资料分级，不作答。T0 期末原题、真题、老师划重点或必会提纲；
T1 作业、实验、平时测验；T2 教材、讲义、参考。根据 path、封面/目录/关键页 samples 和每页题数
question_density 判断，普通文件名也可能是期末资料。只返回 JSON：
{"files":[{"file_id":1,"tier":"T0","confidence":0.95,"reason":"期末必会提纲"}]}。
按输入 file_id 逐项输出，理由简短且不得引用题目、答案或路径。"""


def predict(path, paper_role=None, *, root=""):
    from . import papers

    location = _location(path, root)
    if FINAL.search(location) or paper_role == "paper":
        decision = ("T0", 0.97, "期末重点或原题")
    elif PRACTICE.search(location):
        decision = ("T1", 0.92, "平时练习或测验")
    elif (
        paper_role == "candidate"
        or papers.detect(PurePosixPath(path).name, []) == "candidate"
    ):
        decision = ("T0", 0.82, "疑似试卷")
    elif re.search(r"题库|questions?|bank", location, re.I):
        decision = ("T1", 0.72, "普通题库")
    else:
        decision = ("T2", 0.65, "常规资料")
    tier, confidence, reason = decision
    return dict(
        path=path,
        tier=tier,
        confidence=confidence,
        reason=reason,
        source="rule",
        layer=layer(location),
    )


def _excerpt(text, pos, size):
    start = max(0, min(pos - size // 3, len(text) - size))
    return text[start : start + size].strip()


def public_text(text):
    """Some legacy pages predate separation of question text from answer keys."""
    from .ingest import OCR_LABEL

    return _KEYS.split((text or "").partition(OCR_LABEL)[0], maxsplit=1)[0].strip()


def sample(db, course, fid):
    """Stream visible folios, retaining only a bounded set of distinct passages."""
    middle = db.execute(
        "SELECT 1 + count(*) / 2 FROM active_pages WHERE file_id=? AND course=?",
        (fid, course),
    ).fetchone()[0]
    sources = db.execute(
        """SELECT p.num,p.body,
            (SELECT count(*) FROM questions q WHERE q.page_id=p.id AND q.course=p.course)
        FROM active_pages p WHERE p.file_id=? AND p.course=? ORDER BY p.num,p.id""",
        (fid, course),
    )
    fixed, priority = {}, []
    pages = questions = 0
    for number, body, count in sources:
        pages += 1
        questions += count
        text = " ".join(public_text(body).split())
        if not text:
            continue
        fixed.setdefault("cover", (number, text[:160]))
        fixed["end"] = (number, text[-160:])
        if pages >= middle:
            fixed.setdefault("middle", (number, _excerpt(text, len(text) // 2, 160)))
        if toc := _CONTENTS.search(text):
            fixed.setdefault("contents", (number, _excerpt(text, toc.start(), 160)))
        strong = _STRONG.search(text)
        signal = strong or FINAL.search(text)
        focus = signal or _KEY.search(text) or PRACTICE.search(text)
        if not focus and not count:
            continue
        score = 8 * bool(signal) + 3 * bool(focus) + min(5, count) + 6 * bool(strong)
        item = (
            score,
            -pages,
            number,
            _excerpt(text, focus.start() if focus else 0, 180),
        )
        if len(priority) < 3:
            heapq.heappush(priority, item)
        else:
            heapq.heappushpop(priority, item)
    picks = []
    if "cover" in fixed:
        picks.append(("cover", *fixed["cover"]))
    if "contents" in fixed:
        picks.append(("contents", *fixed["contents"]))
    if priority:
        picks.extend(
            ("key", number, text)
            for _, _, number, text in sorted(priority, reverse=True)
        )
    elif "middle" in fixed:
        picks.append(("middle", *fixed["middle"]))
    if "end" in fixed:
        picks.append(("end", *fixed["end"]))
    samples, seen = [], set()
    for kind, number, text in picks:
        if (number, text) not in seen:
            samples.append(dict(section=kind, page=number, text=text))
            seen.add((number, text))
    summary = []
    # Preserve the v5 summary-size contract, sharing it across all sections.
    width = min(60, (301 // max(1, len(samples))) - 1)
    for entry in samples:
        text = entry["text"]
        cue = _STRONG.search(text) or FINAL.search(text) or _KEY.search(text)
        summary.append(_excerpt(text, cue.start() if cue else 0, width))
    return dict(
        samples=samples,
        # Older providers use summary instead of the structured sample list.
        summary="\n".join(summary),
        question_density=round(questions / max(1, pages), 3),
    )


def backfill(db):
    for fid, course, path, role, root in db.execute("""
        SELECT f.id,f.course,f.path,s.role,f.root FROM files f
        LEFT JOIN paper_sources s ON s.file_id=f.id
        WHERE NOT EXISTS (SELECT 1 FROM file_tiers t WHERE t.file_id=f.id)"""):
        record(db, course, fid, path or "", role, root=root)


def record(db, course, fid, path, role, previous=None, batch=None, *, root=""):
    if previous and previous != fid:
        db.execute(
            """INSERT INTO file_tiers
            SELECT ?,course,tier,source,confidence,reason,1 FROM file_tiers
            WHERE file_id=? AND course=? AND manual_override=1
            ON CONFLICT(file_id) DO UPDATE SET tier=excluded.tier,source=excluded.source,
            confidence=excluded.confidence,reason=excluded.reason,manual_override=1
            WHERE file_tiers.manual_override=0 OR EXISTS (
                SELECT 1 FROM retired_files WHERE id=excluded.file_id)""",
            (fid, previous, course),
        )
    row = predict(path, role, root=root)
    if row["tier"] == "T2" and path.lower().endswith(".pdf") and not role:
        samples = sample(db, course, fid)["samples"]
        if any(_STRONG.search(s["text"]) for s in samples):
            row.update(tier="T0", confidence=0.86, reason="正文含真题或重点考试要求")
    added = db.execute(
        """INSERT OR IGNORE INTO file_tiers
        (file_id,course,tier,source,confidence,reason)
        VALUES(:id,:course,:tier,:source,:confidence,:reason)""",
        dict(row, id=fid, course=course),
    ).rowcount
    if role == "paper" and not added:
        db.execute(
            """UPDATE file_tiers SET tier='T0',source='rule',
            confidence=0.97,reason='指定试卷' WHERE file_id=? AND manual_override=0""",
            (fid,),
        )
    if batch is not None and added:
        batch.append((fid, path))


def review(db, data, course, batch, cancel=None):
    """Send one batch after ingest commits; never send sealed pages or answers."""
    from . import cards, providers

    if not batch or (cancel and cancel.is_set()):
        return
    # This optional second opinion must never cost one invocation per dozen
    # files. Spend at most one call on ambiguous sources. The full collection
    # retains its local classification and feeds the global compiler.
    if len(batch) > 12:
        batch = heapq.nsmallest(
            12, batch, key=lambda pair: predict(pair[1])["confidence"]
        )
    files = [
        dict(file_id=fid, path=path, **sample(db, course, fid)) for fid, path in batch
    ]
    files = [f for f in files if not providers.suspicious(f)]
    if not files:
        return
    allowed = {f["file_id"] for f in files}
    updates = []
    try:
        result = providers.run(
            data,
            "index",
            dict(stage="material_tier", files=files),
            cancel,
            instruction=INSTRUCTION,
        )
        if result["provider"] == "offline":
            return
        for item in cards.parse_json(result["text"])["files"]:
            fid, tier, score, reason = (
                item[k] for k in ("file_id", "tier", "confidence", "reason")
            )
            if (
                type(fid) is not int
                or fid not in allowed
                or tier not in TIERS
                or type(score) not in (float, int)
                or not 0 <= score <= 1
                or not isinstance(reason, str)
                or not reason.strip()
                or not reason.isprintable()
            ):
                return
            allowed.remove(fid)
            updates.append((tier, score, reason.strip()[:120], fid, course))
    except Exception:
        # A failed or malformed review leaves the committed local result intact.
        return
    if cancel and cancel.is_set():
        return
    with db:
        db.executemany(
            """UPDATE file_tiers SET tier=?,confidence=?,reason=?,source='ai'
            WHERE file_id=? AND course=? AND manual_override=0
            AND NOT EXISTS (SELECT 1 FROM paper_sources s WHERE s.file_id=file_tiers.file_id
                            AND s.role='paper')""",
            updates,
        )


def list_tiers(db, course):
    return dict(
        files=[
            dict(r)
            for r in db.execute(
                """SELECT t.*,f.path FROM file_tiers t
        JOIN files f ON t.file_id=f.id AND t.course=f.course WHERE t.course=?
        AND NOT EXISTS (SELECT 1 FROM retired_files r WHERE r.id=f.id)
        ORDER BY t.file_id""",
                (course,),
            )
        ]
    )


def set_tier(db, course, args):
    from . import srs

    fid, tier = args.get("file_id"), args.get("tier")
    if type(fid) is not int or not 0 < fid < 2**63 or tier not in TIERS:
        raise ValueError("Expected file_id and tier T0/T1/T2")
    row = db.execute(
        """INSERT INTO file_tiers
        SELECT id,course,?,'manual',1,'手动指定',1 FROM files
        WHERE id=? AND course=? AND NOT EXISTS (SELECT 1 FROM retired_files WHERE id=?)
        ON CONFLICT(file_id) DO UPDATE SET tier=excluded.tier,source='manual',
        confidence=1,reason=excluded.reason,manual_override=1 RETURNING *""",
        (tier, fid, course, fid),
    ).fetchone()
    if not row:
        raise LookupError("Unknown active file")
    srs.reschedule(db, course)
    return dict(row)
