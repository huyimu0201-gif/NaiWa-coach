"""One solution boundary for slide notes, imported questions, and legacy pages."""
import json
from pathlib import Path
import re

NOTES = "【演讲者备注】"
SOLUTION = re.compile(
    r"(?i)【(?:(?:参考|标准|正确)?答案|(?:答案)?解析|解答)】|"
    r"(?:(?:参考|标准|正确)?答案(?:解析)?|解析|解答|\b(?:answer|explanation|analysis|solution))\s*[:：]"
)


def visible(text):
    """Conservatively keep only what preceded a marked solution."""
    if not text:
        return text
    marker = SOLUTION.search(text)
    return text[:marker.start()].rstrip() if marker else text


def split_inline(line):
    # Keep a whole field label, e.g. 答案解析, together even when markers touch.
    cursor = 0
    for match in SOLUTION.finditer(line):
        if match.start() > cursor:
            yield line[cursor:match.start()].rstrip()
        cursor = match.start()
    yield line[cursor:]


def protect_legacy(db, course=None, *, rebuilding=False):
    """Keep original text privately and repair derived search/index fields in place."""
    from .ingest import SNIPPETS

    rows = db.execute(
        """SELECT id,course,title,anchor,body,filename FROM pages
           WHERE (? IS NULL OR course=?) AND NOT EXISTS (
              SELECT 1 FROM paper_sealed WHERE page_id=pages.id)
           AND (instr(body,?) OR EXISTS (
              SELECT 1 FROM questions q WHERE q.page_id=pages.id AND q.course=pages.course
              AND (q.stem LIKE '%答案%' OR q.options LIKE '%答案%' OR q.stem LIKE '%answer%'
                OR q.options LIKE '%answer%' OR q.stem LIKE '%解析%' OR q.options LIKE '%解析%'
                OR q.stem LIKE '%解答%' OR q.options LIKE '%解答%'
                OR q.stem LIKE '%solution%' OR q.options LIKE '%solution%'
                OR q.stem LIKE '%analysis%' OR q.options LIKE '%analysis%'
                OR q.stem LIKE '%explanation%' OR q.options LIKE '%explanation%')))""",
        (course, course, NOTES),
    )
    for row in rows:
        if Path(row["filename"] or "").suffix.lower() in SNIPPETS:
            continue
        pid = row["id"]
        questions = list(db.execute(
            "SELECT id,stem,options,answer,analysis FROM questions WHERE course=? AND page_id=?",
            (row["course"], pid),
        ))
        body = row["body"] or ""
        main, marker, notes = body.partition(NOTES)
        private = bool(marker and SOLUTION.search(notes))
        changed = []
        for q in questions:
            for field in ("stem", "options"):
                raw = q[field] or ""
                clean = visible(raw)
                if clean == raw:
                    continue
                changed.append(dict(q))
                main = main.replace(raw, clean)
                db.execute(f"UPDATE questions SET {field}=? WHERE id=?", (clean, q["id"]))
                db.execute(
                    "UPDATE srs_cards SET front=replace(front,?,?) WHERE question_id=?",
                    (raw, clean, q["id"]),
                )
        if not private and not changed:
            continue
        db.execute(
            "INSERT OR IGNORE INTO private_page_text VALUES(?,?)",
            (pid, json.dumps(dict(page=dict(row), questions=changed), ensure_ascii=False)),
        )
        title = visible(row["title"]) or "Page"
        # A legacy anchor may be an unlabelled line following the answer.
        anchor = title if private and (row["anchor"] or "") not in main else visible(row["anchor"]) or title
        text = main.rstrip() if private else main + marker + notes
        if changed:
            text = visible(text)
        db.execute("UPDATE pages SET title=?,body=?,anchor=? WHERE id=?", (title, text, anchor, pid))
        db.execute("DELETE FROM page_maps WHERE page_id=?", (pid,))
        if not rebuilding:
            db.execute("DELETE FROM idx WHERE rowid=?", (pid,))
            db.execute("INSERT INTO idx(rowid,title,anchor,body) VALUES(?,?,?,?)", (pid, title, anchor, text))
