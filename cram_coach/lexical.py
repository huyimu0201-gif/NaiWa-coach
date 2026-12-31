"""A derived FTS5 index. Source pages stay byte-for-byte unchanged.

Unicode61 treats an entire Chinese sentence as a single word. Insert word
boundaries between CJK characters *in the index only*, then match phrases of
two or more adjacent characters. This supports exact two-character terms,
long compounds and mixed scripts without a language-specific dependency.
"""

import json
import re
from collections import defaultdict
from functools import lru_cache
from pathlib import Path
from unicodedata import normalize


_CJK = (
    "\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
    "\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af"
    "\U00020000-\U0002fa1f\U00030000-\U000323af"
)
_RUN = re.compile(f"[{_CJK}]+")
_BOUNDARY = re.compile(rf"(?<=[{_CJK}])\s*[^\w\s][^\w]*(?=[{_CJK}])")
_PAREN = re.compile(r"\(([^()\n]{2,64})\)")
_LATIN = re.compile(r"[a-zA-Z][a-zA-Z0-9_+-]{1,23}")
_PHRASE = re.compile(r"[a-zA-Z][a-zA-Z0-9_+-]*(?: +[a-zA-Z][a-zA-Z0-9_+-]*){0,7}")


def tokenize(text):
    text = normalize("NFKC", text or "").casefold()
    # Unicode61 ignores punctuation. Prevent accidental terms straddling a
    # sentence boundary while still tolerating spaces inserted by PDF tools.
    text = _BOUNDARY.sub(" \ue000 ", text)
    return _RUN.sub(lambda m: " " + " ".join(m[0]) + " ", text)


def _pairs(text):
    """Learn course-specific bilingual and acronym definitions on each page."""
    if "(" not in text and "（" not in text:
        return
    text = normalize("NFKC", text)
    for match in _PAREN.finditer(text):
        right = match[1].strip()
        before = text[max(0, match.start() - 80) : match.start()].rstrip()
        if not before:
            continue
        if _PHRASE.fullmatch(right):
            head = re.search(f"[{_CJK}]{{2,24}}$", before)
            if head:
                left = re.split(r"简称|称为|叫做|又叫|又称|即为|的", head[0])[-1]
                if len(left) >= 2:
                    yield left, right
            elif _LATIN.fullmatch(right) and right.isupper():
                words = re.findall(r"[a-zA-Z][a-zA-Z-]*", before)
                # Do not connect arbitrary parentheses to surrounding prose.
                words = words[-len(right) :]
                if "".join(w[0].upper() for w in words) == right:
                    yield " ".join(words), right
        elif _RUN.fullmatch(right):
            head = re.search(r"[a-zA-Z][a-zA-Z0-9_+-]{1,23}$", before)
            if head:
                yield head[0], right


def _aliases(title, anchor, body):
    pairs = set()
    for text in (title, anchor, body):
        for left, right in _pairs(text or ""):
            left, right = left.casefold(), right.casefold()
            if left != right:
                pairs.add((left, right))
                pairs.add((right, left))
            if len(pairs) >= 128:
                break
    return json.dumps(sorted(pairs), ensure_ascii=False)


EXAM_FOCUS = re.compile(
    r"期末(?:考试|复习)?(?:考点|重点|范围|提纲|大纲)|考(?:试|核)(?:大纲|范围|重点|要点)|"
    r"高频(?:考点|考题|题型|题目|主题)|必考|必背|复习(?:提纲|重点)|老师[划画]?重点|"
    r"(?:final[ _-]*)?exam[ _-]*(?:outline|topics?|focus|scope)|high[ -]frequency[ -](?:questions?|topics?)",
    re.I,
)


def register(db):
    from .source_refs import page_revision

    db.create_function("naiwa_revision", 4, page_revision, deterministic=True)
    db.create_function("naiwa_focus", 1, lambda body: int(bool(EXAM_FOCUS.search(body or ""))), deterministic=True)
    db.create_function("naiwa_tokenize", 1, tokenize, deterministic=True)
    db.create_function("naiwa_aliases", 3, _aliases, deterministic=True)


def _index(where):
    visible = f"""{where} AND NOT EXISTS (
        SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)"""
    return (
        f"""INSERT INTO page_fts(rowid,title,anchor,body)
        SELECT p.id,naiwa_tokenize(p.title),naiwa_tokenize(p.anchor),naiwa_tokenize(p.body)
        FROM pages p WHERE {visible}""",
        f"""INSERT INTO page_aliases(page_id,term,alias)
        SELECT p.id,json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]')
        FROM pages p JOIN json_each(naiwa_aliases(p.title,p.anchor,p.body)) j
        WHERE {visible}""",
    )


def _page_signals(db):
    # Only a digest and a candidate bit. Visibility, solution stripping and
    # quotation checks must still run under the reader's current permissions.
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_signals'").fetchone():
        return
    db.execute("""CREATE TABLE page_signals(
        page_id INTEGER PRIMARY KEY, revision TEXT NOT NULL, may_focus INTEGER NOT NULL)""")
    db.execute("""INSERT INTO page_signals
        SELECT id,naiwa_revision(num,ocr,body,anchor),naiwa_focus(body) FROM pages""")
    for event, action in (("insert", "INSERT"), ("delete", "DELETE"),
                          ("update", "UPDATE OF id,num,ocr,body,anchor")):
        remove = "DELETE FROM page_signals WHERE page_id=old.id;" if event != "insert" else ""
        add = """INSERT INTO page_signals VALUES(new.id,
            naiwa_revision(new.num,new.ocr,new.body,new.anchor),naiwa_focus(new.body));""" if event != "delete" else ""
        db.execute(f"""CREATE TRIGGER page_signals_{event} AFTER {action} ON pages
            BEGIN {remove} {add} END""")


def migrate(db):
    """Build once, then cover imports, OCR, paper sealing and snapshot restores."""
    register(db)
    _page_signals(db)
    if db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_fts'"
    ).fetchone():
        return
    db.execute("""CREATE VIRTUAL TABLE page_fts USING fts5(
        title,anchor,body,tokenize="unicode61 remove_diacritics 2 tokenchars '_'")""")
    db.execute("""CREATE TABLE page_aliases(
        page_id INTEGER,term TEXT,alias TEXT,PRIMARY KEY(page_id,term,alias)
    ) WITHOUT ROWID""")
    db.execute("CREATE INDEX alias_by_term ON page_aliases(term,page_id)")
    db.execute(
        "CREATE INDEX IF NOT EXISTS transcript_by_hash ON transcriptions(digest,page_id)"
    )
    for statement in _index("1"):
        db.execute(statement)
    for table, column, fields in (
        ("pages", "id", "title,anchor,body"),
        ("paper_sealed", "page_id", "hidden"),
    ):
        for event in ("INSERT", "UPDATE", "DELETE"):
            ref = ("old" if event == "DELETE" else "new") + "." + column
            statements = [
                f"DELETE FROM page_fts WHERE rowid={ref}",
                f"DELETE FROM page_aliases WHERE page_id={ref}",
            ]
            if table == "pages" and event == "DELETE":
                statements.append("DELETE FROM idx WHERE rowid=old.id")
            if table == "pages" and event == "UPDATE":
                statements.append(
                    "UPDATE idx SET title=new.title,anchor=new.anchor,body=new.body WHERE rowid=new.id"
                )
            if table != "pages" or event != "DELETE":
                statements.extend(_index(f"p.id={ref}"))
            when = f"UPDATE OF {fields}" if event == "UPDATE" else event
            db.execute(f"""CREATE TRIGGER fts_{table}_{event} AFTER {when} ON {table}
                BEGIN {"; ".join(statements)}; END""")


# Optional UTF-8, tab-delimited equivalence groups. Do not let a missing or
# malformed dictionary disable native FTS, and never send a glossary to a model.
_GLOSSARY_LIMIT = 512 * 1024


@lru_cache(maxsize=8)
def _parse(raw):
    values = defaultdict(dict)
    for line in raw.decode("utf-8-sig").splitlines()[:4096]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = line.split("\t")
        if not 2 <= len(parts) <= 12:
            continue
        group = [normalize("NFKC", word.strip()).casefold() for word in parts]
        if any(not 1 <= len(word) <= 96 or not word.isprintable() for word in group):
            continue
        for word in group:
            if len(values[word]) < 32:
                values[word].update(dict.fromkeys(w for w in group if w != word))
    return {term: tuple(synonyms)[:32] for term, synonyms in values.items()}


def _load(path):
    try:
        if not path.is_file() or path.is_symlink() or path.resolve() != path:
            return {}
        with path.open("rb") as stream:
            raw = stream.read(_GLOSSARY_LIMIT + 1)
        if len(raw) <= _GLOSSARY_LIMIT:
            return _parse(raw)
    except (OSError, UnicodeError, RuntimeError):
        pass
    return {}


_DEFAULT_GLOSSARY = _load(Path(__file__).resolve().with_name("glossary.tsv"))
_BREAK = re.compile(
    r"为什么|是什么|什么是|怎么|如何|请问|请解释|请说明|的区别|是什么意思|"
    r"有哪些|有什么|之间|以及|分别|这个|那些|[的吗呢]|(?<=..)[和与及](?=..)"
)
_WORDS = re.compile(r"\w+", re.UNICODE)
_FILLER = {"the", "what", "which", "how", "are", "is", "of", "and", "in", "or", "as"}
# The sum of all normalized FTS tiers is < 30. Only an actual match in
# the original text can cross this threshold (FTS folds accents and signs).
EXACT_WEIGHT = 100.0

# Extract literal operands from ordinary follow-ups before NFKC or Unicode61
# can fold x² into x2, or turn C#, C++ and C into the same token.
_ATOM = r"(?:\\?[a-zA-Z_α-ωΑ-Ω][a-zA-Z_α-ωΑ-Ω0-9]*|\d+(?:\.\d+)?)"
_OPERATOR = r"[=><≥≤≠≈±+\-−*/×÷·^→∝]"
_TECHNICAL = re.compile(
    rf"(?<![a-zA-Z0-9_α-ωΑ-Ω])(?:{_ATOM}(?:\+\+|#)"
    rf"|{_ATOM}(?:[ \t]*{_OPERATOR}{{1,3}}[ \t]*{_ATOM})+"
    rf"|{_ATOM}[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]+"
    r"|\d+\.\d+|\\[A-Za-z]+|[a-zA-Z]+_[a-zA-Z0-9_]+)"
)
_QUOTED = re.compile(r"""[“"「‘'\x60]([^”"」’'\x60\n]{1,500})[”"」’'\x60]""")
_FORMULA = re.compile(r"公式|算式|\b(?:formulas?|equations?)\b", re.I)
_SYMBOL = re.compile(r"[∑∏∫∂∇∆∞≈≠≤≥√±∈⊂∪∩∀∃⇒⇔→ℏ]|(?<![a-zA-Z0-9_])[α-ωΑ-Ω](?![a-zA-Z0-9_])")


def formula_hit(text):
    """Find an actual expression when a reader asks about 'the formula'."""
    for match in _TECHNICAL.finditer(text):
        if re.search(r"[=≈≤≥<>±×÷*/^]|\\(?:frac|sum|int|sqrt)", match[0]):
            return match.span()
    return None


def literals(query):
    """Preserve technical fragments even in a long, mixed-script question."""
    parts = [m[1] for m in _QUOTED.finditer(query)]
    parts.extend(m[0] for m in _TECHNICAL.finditer(query))
    stripped = query.strip()
    if not parts and 0 < len(stripped) <= 500 and not _WORDS.search(stripped):
        parts.append(stripped)
    if not parts:
        parts.extend(_SYMBOL.findall(query))
        if _RUN.search(query) or re.search(r"\b(?:symbol|variable)\b", query, re.I):
            parts.extend(re.findall(r"(?<![a-zA-Z0-9_])[a-zA-Z](?![a-zA-Z0-9_])", query))
    return _unique(parts)


@lru_cache(maxsize=256)
def _pattern(term):
    # Tolerate layout spaces around an operator, never another operator.
    pieces = re.split(rf"[ \t]*({_OPERATOR}+)[ \t]*", term)
    expression = r"[ \t]*".join(map(re.escape, pieces))
    if term[:1].isascii() and term[:1].isalnum():
        expression = r"(?<![a-zA-Z0-9_])" + expression
    if term[-1:].isascii() and term[-1:].isalnum():
        expression += r"(?![a-zA-Z0-9_])"
    if term[-1:].isdigit():
        expression += r"(?!\.\d)"
    return re.compile(expression)


def exact_span(text, terms):
    """Return original code-point offsets, including layout spaces."""
    for term in sorted(terms, key=len, reverse=True):
        if term and (match := _pattern(term).search(text)):
            return match.span()
    return None


def locate(text, terms):
    ordered = sorted(terms, key=len, reverse=True)
    technical = [t for t in ordered if _TECHNICAL.fullmatch(t) or not _WORDS.search(t)]
    if technical:
        if hit := exact_span(text, technical):
            return hit
    elif any(_FORMULA.search(t) for t in terms):
        if hit := formula_hit(text):
            return hit
    for term in ordered:
        if term and (pos := text.find(term)) >= 0:
            return pos, pos + len(term)
    for term in ordered:
        if term and (match := re.search(re.escape(term), text, re.I)):
            return match.span()
    return None


def _unique(values, maximum=64):
    distinct = list(dict.fromkeys(values))
    if len(distinct) <= maximum:
        return distinct
    return [distinct[i * (len(distinct) - 1) // (maximum - 1)] for i in range(maximum)]


def terms(query):
    """Prefer whole phrases and terms, back off to overlapping CJK pairs."""
    text = " ".join(normalize("NFKC", query).casefold().split())[:500]
    if not text:
        return [], []
    words = [
        w
        for w in _WORDS.findall(_RUN.sub(" ", text))
        if len(w) > 1 and w not in _FILLER
    ]
    pairs = []
    for run in _RUN.findall(text):
        words.append(run)
        for piece in _BREAK.split(run):
            if len(piece) < 2:
                continue
            words.append(piece)
            if len(piece) > 2:
                pairs.extend(piece[i : i + 2] for i in range(len(piece) - 1))
    # An isolated single symbol is meaningful. Common one-letter fragments of
    # a formula or answer number must not expand to unrelated pages.
    words = _unique([text, *words])
    return words, _unique(p for p in pairs if p not in words)


def _expand(db, course, terms):
    if not terms:
        return []
    database = db.execute("PRAGMA database_list").fetchone()[2]
    custom = _load(Path(database).with_name("glossary.tsv")) if database else {}
    variants = [word for term in terms for word in custom.get(term, ())]
    learned = db.execute(
        """SELECT a.alias FROM page_aliases a CROSS JOIN active_pages p ON p.id=a.page_id
        WHERE a.term IN (SELECT value FROM json_each(?)) AND p.course=?
        GROUP BY a.alias ORDER BY count(*) DESC,a.alias LIMIT 24""",
        (json.dumps(terms, ensure_ascii=False), course),
    )
    variants.extend(word for (word,) in learned)
    variants.extend(word for term in terms for word in _DEFAULT_GLOSSARY.get(term, ()))
    return _unique((word for word in variants if word not in terms), 32)


def _fts(db, course, parts):
    phrases = {
        '"' + " ".join(tokenize(part).split()).replace('"', '""') + '"'
        for part in parts
        if _WORDS.search(part)
    }
    if not phrases:
        return {}
    # Pin the posting-list scan before page lookups. SQLite may otherwise
    # perform a fresh MATCH and recompute IDF once for *every* course page.
    return {
        pid: -rank
        for pid, rank in db.execute(
            """SELECT p.id,bm25(page_fts,7,4,1)
            FROM page_fts CROSS JOIN active_pages p ON p.id=page_fts.rowid
            WHERE page_fts MATCH ? AND p.course=?""",
            (" OR ".join(sorted(phrases)), course),
        )
    }


def _literal(db, course, text):
    """Keep exact technical punctuation and legacy v5 phrase-index entries."""
    if len(text) < 3:
        return {}
    literal = re.escape(text)
    if re.fullmatch("[a-z0-9_]+", text):
        literal = r"(?<![a-z0-9_])" + literal + r"(?![a-z0-9_])"
    pattern = re.compile(literal, re.I)
    hits = {}
    for pid, rank, title, anchor, body in db.execute(
        """SELECT p.id,bm25(idx,7,4,1),idx.title,idx.anchor,idx.body
        FROM idx CROSS JOIN active_pages p ON p.id=idx.rowid
        WHERE idx MATCH ? AND p.course=? AND NOT EXISTS(
            SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)""",
        ('"' + text.replace('"', '""') + '"', course),
    ):
        if any(pattern.search(field or "") for field in (title, anchor, body)):
            hits[pid] = -rank
    return hits


def _verbatim(db, course, term, candidates):
    """Verify postings against source text. Very short signs have no postings."""
    if _WORDS.search(term):
        if not candidates:
            return
        rows = db.execute(
            """SELECT p.id,p.title,p.anchor,p.body
               FROM json_each(?) h CROSS JOIN active_pages p ON p.id=h.value
               WHERE p.course=?""", (json.dumps(list(candidates)), course),
        )
    else:
        # Trigram FTS cannot represent one- and two-character symbols.
        rows = db.execute(
            """SELECT id,title,anchor,body FROM active_pages p WHERE course=?
               AND NOT EXISTS (SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)
               AND (instr(body,?) OR instr(title,?) OR instr(anchor,?))""",
            (course, term, term, term),
        )
    pattern = _pattern(term)
    for pid, *fields in rows:
        if any(pattern.search(field or "") for field in fields):
            yield pid


def matches(db, course, query):
    words, pairs = terms(query)
    if not words:
        return {}, []
    if len(words) == 1 and re.fullmatch(r"\d+[.)、]\s*[a-h]", words[0]):
        return _literal(db, course, words[0]), words
    precise = literals(query)
    aliases = _expand(db, course, words + pairs)
    # Keep a whole-term hit stronger than unrelated matching fragments,
    # irrespective of their corpus frequencies. BM25 breaks ties within a tier.
    scores = defaultdict(float)
    for parts, weight in (
        (words[:1], 10.0),
        (words[1:], 2.0),
        (pairs, 0.75),
        (aliases, 1.25),
    ):
        ranking = _fts(db, course, parts)
        scale = max(ranking.values(), default=0.0) or 1
        for pid, rank in ranking.items():
            scores[pid] += weight * (1 + rank / scale)
    if not scores:
        scores.update(_literal(db, course, words[0]))
    # Include the original expression even if the question surrounding it did
    # not match. Search the whole active course before any caller applies LIMIT.
    whole = query.strip()
    formula_request = _FORMULA.search(query) and not precise
    if len(whole) <= 500 and whole not in precise and not _FORMULA.fullmatch(whole):
        precise.append(whole)
    for term in precise:
        candidates = scores if term == whole else _fts(db, course, [term])
        for pid in _verbatim(db, course, term, candidates):
            scores[pid] += EXACT_WEIGHT
    if formula_request:
        # Formula-only slides often contain no word for "formula". Do this
        # additional local pass only for an explicit request without a formula.
        for pid, body in db.execute(
            r"""SELECT id,body FROM active_pages p WHERE course=?
                AND body GLOB '*[=≈≤≥<>±×÷*/^\]*'
                AND NOT EXISTS (SELECT 1 FROM paper_sealed s WHERE s.page_id=p.id AND s.hidden)""",
            (course,),
        ):
            if formula_hit(body):
                scores[pid] += EXACT_WEIGHT / 2
    return dict(scores), list(dict.fromkeys(precise + words + pairs + aliases))
