"""Separate teaching material from one-shot, locally graded transfer checks.

Reservations are a projection of the active bank. Exposure is durable, scoped
by course and normalized stem, so reindexing or a duplicate page cannot make
a previously displayed question new again.
"""

from collections import defaultdict
from datetime import UTC, datetime
from hashlib import sha256
import json
import re
import secrets
from types import SimpleNamespace
from unicodedata import normalize

from . import engine, learning_evidence as evidence, mastery, question_quality, rubric


class StaleCheck(ValueError):
    """A changed source invalidates the ticket without grading the learner."""


class ConsumedCheck(LookupError):
    """Never disclose whether a supplied ticket belongs to another course."""


ACTIONS = {
    "verification_start",
    "verification_submit",
    "blind_test",
    "remediation_queue",
    "error_profile",
    "error_context",
    "correct_error",
    "lesson_skip",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS question_views(
    course TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(course,fingerprint));
CREATE TABLE IF NOT EXISTS verification_trials(
    token TEXT PRIMARY KEY, course TEXT NOT NULL, concept_id INTEGER NOT NULL,
    question_id INTEGER NOT NULL, fingerprint TEXT NOT NULL, signature TEXT NOT NULL,
    kind TEXT NOT NULL, blind INTEGER NOT NULL, issued_at TEXT NOT NULL,
    outcome TEXT, attempt_id INTEGER, first_step TEXT,
    UNIQUE(course,fingerprint));
CREATE INDEX IF NOT EXISTS trial_topic ON verification_trials(course,concept_id);
"""


def ensure_schema(db):
    from .db import apply_schema

    first_run = not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_views'"
    ).fetchone()
    apply_schema(db, evidence.SCHEMA + SCHEMA)
    db.execute("""CREATE TRIGGER IF NOT EXISTS forget_learning AFTER DELETE ON concepts BEGIN
        DELETE FROM learning_state WHERE concept_id=old.id;
        DELETE FROM error_causes WHERE concept_id=old.id;
        DELETE FROM verification_trials WHERE concept_id=old.id;
    END""")
    if first_run:
        backfill(db)


def backfill(db, course=None):
    """Old lessons can disclose an example before the first graded attempt."""
    rows = db.execute(
        "SELECT course,lesson_json FROM tutor_sessions WHERE (? IS NULL OR course=?)",
        (course, course),
    )
    for name, payload in rows:
        try:
            lesson = json.loads(payload)
        except (ValueError, TypeError, RecursionError):
            continue
        if not isinstance(lesson, dict):
            continue
        examples = [lesson.get("question"), lesson.get("variant")]
        if isinstance(lesson.get("checks"), list):
            examples.extend(lesson["checks"])
        stems = [
            item["stem"]
            for item in examples
            if isinstance(item, dict) and isinstance(item.get("stem"), str)
        ]
        qid = lesson.get("question_id")
        if type(qid) is int and 0 < qid < 2**63:
            stems.extend(
                r[0]
                for r in db.execute(
                    "SELECT stem FROM questions WHERE course=? AND id=?", (name, qid)
                )
            )
        expose(db, name, stems)


# The probe is an internal design cue for the single active classroom check.
# Only a separate unseen holdout/variant can establish independent mastery.
STRATEGIES = {
    "fact": (
        "事实记忆型",
        "用时间线或分组建立提取线索，遮住关键词后主动回忆。",
        "合上资料复述关键事实，再说出最易混淆的一项。",
    ),
    "concept": (
        "概念理解型",
        "从精确定义和适用边界出发，按需用例子或反例辅助理解。",
        "这个概念在什么条件下不再适用？给出一个反例。",
    ),
    "procedure": (
        "程序计算型",
        "示范列式、代入与回验，逐步撤去中间步骤和公式提示。",
        "不看例题独立列出第一步，并说明如何验算。",
    ),
    "rule": (
        "规则判断型",
        "构造只差一个条件的最小差异边界案例，比较适用与例外。",
        "只改变哪个条件会让判断翻转？",
    ),
    "reasoning": (
        "推理论证型",
        "区分前提和结论，逐步解释每次推导的依据，检查反例。",
        "删去一个前提，指出首先失效的推导。",
    ),
    "application": (
        "综合应用型",
        "先拆任务，再选工具、连接子问题，换情境验证迁移。",
        "先解决哪个子问题？它的结果如何进入下一步？",
    ),
}
_PATTERNS = [
    ("application", r"综合|案例分析|方案设计|建模|跨学科|case study|synthesis"),
    ("reasoning", r"推理|论证|推导|证明|因果|反证|prove|proof|derive"),
    ("rule", r"规则|判断|适用|例外|法条|合法|要件|条例|rule|exception"),
    (
        "procedure",
        r"程序|计算|运算|算法|步骤|公式|求解|[=＝×÷]|\d\s*[-+*/]\s*\d|calculat|procedure|formula",
    ),
    (
        "fact",
        r"事实|记忆|背诵|年份|年代|人名|词汇|单词|时间线|日期|vocab|dates?|facts?",
    ),
    ("concept", r"概念|理解|定义|原理|区别|含义|concept|definition"),
]


def knowledge_type(title: str, text: str = "") -> str:
    for part in (title, text[:1200]):
        for kind, pattern in _PATTERNS:
            if re.search(pattern, part, re.I):
                return kind
    return "concept"


def strategy(node, text=""):
    kind = node.get("knowledge_type") or knowledge_type(node["title"], text)
    label, teaching, probe = STRATEGIES[kind]
    return dict(knowledge_type=kind, label=label, teaching=teaching, probe=probe)


def stage(method, step):
    """Choose the design cue for this stage. Never append it to the lecture."""
    followups = {
        "fact": (
            "只看线索，按顺序补出被遮住的两项。",
            "打乱顺序后，逐项说出容易记反的对应关系。",
        ),
        "concept": (
            "逐项说明类比中的对象分别对应定义中的什么。",
            "给一个看似符合定义、实际缺少必要条件的新例子。",
        ),
        "procedure": (
            "只给出公式，独立补全代入步骤并核对单位。",
            "从空白开始列式，再用另一种方法检查结果。",
        ),
        "rule": (
            "并排比较两个仅差一个条件的案例，各自适用哪条规则？",
            "提出一个例外，并指出让它回到一般规则的最小改动。",
        ),
        "reasoning": (
            "省去中间一步，补出它所用的前提和依据。",
            "换一个前提，构造使原结论失效的反例。",
        ),
        "application": (
            "列出各子任务的输入和输出，指出前后依赖。",
            "换一个场景，独立选择工具并解释取舍。",
        ),
    }
    if step <= 1:
        return method
    return dict(method, probe=followups[method["knowledge_type"]][min(3, step) - 2])


def _sample(db, cid):
    from .ingest import OCR_LABEL

    row = db.execute(
        """SELECT substr(p.body,1,1200) FROM concept_pages m
           JOIN active_pages p ON p.id=m.page_id WHERE m.concept_id=?
           ORDER BY m.position,p.id LIMIT 1""",
        (cid,),
    ).fetchone()
    return (row[0] or "").partition(OCR_LABEL)[0] if row else ""


def teaching_context(db, node):
    return dict(
        strategy=strategy(node, _sample(db, node["id"])),
        error_profile=evidence.context(db, node["course"], node["id"]),
    )


def _digest(value):
    return sha256(value.encode()).hexdigest()


def fingerprint(stem):
    # Preserve decimals and operators. Numbering and cosmetic spacing may vary
    # between a paper, its answer booklet and another edition of the same PDF.
    text = normalize("NFKC", stem).casefold()
    text = re.sub(
        r"^\s*(?:(?:第\s*)?\d+\s*(?:题|、|\.(?!\d))|q(?:uestion)?\s*:)\s*", "", text
    )
    text = re.sub(r"\s+", "", text).replace("×", "*").replace("÷", "/").rstrip("?。")
    # Equivalent arithmetic prompts can be printed with or without "= ?".
    return _digest(text.removesuffix("=") if engine.EXPR.fullmatch(text) else text)


def expose(db, course, stems):
    db.executemany(
        "INSERT OR IGNORE INTO question_views(course,fingerprint) VALUES(?,?)",
        [(course, fingerprint(s)) for s in stems if s],
    )


def expose_page(db, course, pid):
    expose(
        db,
        course,
        (
            r[0]
            for r in db.execute(
                "SELECT stem FROM active_questions WHERE course=? AND page_id=?",
                (course, pid),
            )
        ),
    )


def _known(db, course):
    """Include pre-upgrade evidence and unsubmitted mocks, not only correct attempts."""
    known = {
        r[0]
        for r in db.execute(
            "SELECT fingerprint FROM question_views WHERE course=?", (course,)
        )
    }
    known.update(
        fingerprint(r[0])
        for r in db.execute(
            """WITH seen(id) AS (
          SELECT qid FROM attempts WHERE course=:c
          UNION SELECT id FROM questions WHERE course=:c AND parent IS NOT NULL
          UNION SELECT question_id FROM srs_cards WHERE course=:c
          UNION SELECT current FROM courses WHERE name=:c
          UNION SELECT qid FROM t0_events WHERE course=:c
          UNION SELECT i.question_id FROM mock_items i JOIN mock_exams e ON e.id=i.exam_id WHERE e.course=:c
          UNION SELECT r.question_id FROM paper_reveals r JOIN questions q ON q.id=r.question_id WHERE q.course=:c
          UNION SELECT q.id FROM card_anchors a JOIN questions q ON q.page_id=a.page_id WHERE q.course=:c
        ) SELECT q.stem FROM seen JOIN questions q ON q.id=seen.id WHERE q.course=:c""",
            {"c": course},
        )
        if r[0]
    )
    return known


def _format(row):
    if row["options"]:
        return "choice"
    if engine.arithmetic(row["stem"]):
        return "arithmetic"
    return "short"


def teaching_pool(db, course):
    """Cache only visibility metadata. Never retain student text or answer keys."""
    from . import course_cache

    def project():
        bank = Pool(db, course)
        return dict(
            held=sorted(bank.held), rejected=sorted(bank.rejected), pages=sorted(bank.pages),
            conflicts=sorted(bank.conflicts), ambiguous=sorted(bank.ambiguous),
            protected=sorted(bank.protected), types=list(bank.types.items()),
            invalid_pages=sorted(bank.invalid_pages),
            counts=[(cid, len(items)) for cid, items in bank.available.items()],
        )

    projection = course_cache.snapshot(db, course, "bank.teaching", (), project)
    return SimpleNamespace(
        course=course, types=dict(projection["types"]), counts=dict(projection["counts"]),
        **{k: frozenset(v) for k, v in projection.items() if k not in ("types", "counts")},
    )


class Pool:
    """Never expose a reserved stem through a duplicate, another topic or a mixed page."""

    def __init__(self, db, course):
        self.course = course
        self.by_topic = defaultdict(dict)
        self.held = set()
        self.rejected = set()
        self.invalid_pages = set()
        self.protected = set()
        self._previews = None
        self.pages = set()
        self.conflicts = set()
        self.available = defaultdict(list)
        self.types = {}
        groups = defaultdict(list)
        answers = defaultdict(set)
        samples = {}
        # Keep unmapped copies in the exposure set. Only a question with an
        # active, unambiguous owner can issue a verification trial.
        for row in db.execute(
            """SELECT q.id,q.course,q.page_id,q.stem,q.options,q.answer,q.concept_id,q.label,q.parent,
                 c.id cid,c.title,c.chapter,p.anchor,p.filename,p.num,q.analysis,
                 EXISTS(SELECT 1 FROM paper_items i WHERE i.question_id=q.id) paper,q.frequency
               FROM active_questions q JOIN pages p ON p.id=q.page_id
               LEFT JOIN concept_pages m ON m.page_id=q.page_id
                 AND (q.concept_id IS NULL OR q.concept_id=m.concept_id)
               LEFT JOIN concepts c ON c.id=m.concept_id AND c.course=q.course AND c.active
               WHERE q.course=? ORDER BY q.id""",
            (course,),
        ):
            key = fingerprint(row["stem"] or "")
            groups[key].append(row)
            if row["label"] or row["parent"] is not None:
                continue
            if not question_quality.valid(row):
                self.rejected.add(row["id"])
                self.invalid_pages.add(row["page_id"])
                continue
            answer = (row["answer"] or "").strip()
            if not answer:
                continue
            calc = engine.arithmetic(row["stem"])
            if calc and not engine.matches(answer, calc[1]):
                self.conflicts.add(key)
            answers[key].add((row["options"], normalize("NFKC", answer).strip()))
            if row["cid"] is None:
                continue
            self.by_topic[row["cid"]].setdefault(key, row)
            samples.setdefault(row["cid"], row)
        self.conflicts.update(k for k, values in answers.items() if len(values) > 1)
        self.keys = set(groups)
        self.ambiguous = {
            k for k, rows in groups.items() if len({r["cid"] for r in rows if r["cid"] is not None}) > 1
        }
        self.known = _known(db, course)
        self.issued = {
            r[0]: r[1]
            for r in db.execute(
                "SELECT fingerprint,outcome FROM verification_trials WHERE course=?",
                (course,),
            )
        }
        reserved = set()
        for cid, bank in self.by_topic.items():
            sample = samples[cid]
            self.types[cid] = knowledge_type(sample["title"], sample["stem"])
            # A shared page with no explicit owner cannot establish a specific
            # skill. Preserve representative paper examples in the training set.
            usable = [
                k for k in bank if k not in self.conflicts and k not in self.ambiguous
            ]
            usable.sort(key=lambda k: (-bank[k]["paper"], -bank[k]["frequency"]))
            if len(usable) < 2:
                continue
            # With only two complementary formats, keep both examples only
            # when each supports an independently checkable transfer variant.
            if len(usable) == 2 and len({_format(bank[k]) for k in usable}) == 2:
                try:
                    for k in usable:
                        engine.change_condition(db, bank[k], False, {})
                    continue
                except ValueError:
                    pass
            reserved.update(usable[-max(1, len(usable) // 4) :])
        reserved.update(k for k, outcome in self.issued.items() if outcome is None)
        for key in sorted(reserved):
            if key in self.known or self.issued.get(key) is not None:
                continue
            self.protected.add(key)
            for row in groups[key]:
                self.held.add(row["id"])
                self.pages.add(row["page_id"])
                if row["cid"] is not None and key not in self.issued and self.by_topic[row["cid"]].get(key) is row:
                    self.available[row["cid"]].append(row)

    def previews(self, db):
        """T0 suggestions are read-only. Exclude possible previews from checks."""
        if self._previews is None:
            self._previews = set()
            for row in db.execute(f"SELECT q.* {mastery.SOURCE}", (self.course,)):
                if row["id"] in self.held or row["id"] in self.rejected:
                    continue
                try:
                    item = engine.change_condition(
                        db, row, False, {}, protected=self.protected
                    )
                except ValueError:
                    continue
                self._previews.add(fingerprint(item["stem"]))
        return self._previews

    def sanitize(self, db, pages):
        return sanitize(self, db, pages)


def sanitize(pool, db, pages):
    """A protected page may contain mixed answer keys. Rebuild from allowed stems."""
    from .ingest import OCR_LABEL

    for p in pages:
        p["body"] = (p["body"] or "").partition(OCR_LABEL)[0]
        if p["id"] in pool.pages or p["id"] in pool.invalid_pages:
            stems = [
                r["stem"]
                for r in db.execute(
                    """SELECT id,stem FROM active_questions WHERE course=? AND page_id=?
                   AND parent IS NULL AND label='' ORDER BY id""",
                    (pool.course, p["id"]),
                )
                if r["id"] not in pool.held and r["id"] not in pool.rejected
            ]
            p["body"] = "\n".join(stems)[: len(p["body"])]
            p["anchor"] = ""
            p["partial"] = True
            if "media" in p:
                p["media"] = []
    return pages


def enrich(db, course, nodes, pool=None, *, states=None):
    pool = pool or Pool(db, course)
    if states is None:
        states = evidence.states(db, course)
    from .ingest import OCR_LABEL
    missing = [n["id"] for n in nodes if not pool.types.get(n["id"])]
    samples = {}
    if missing:
        samples = {
            cid: (body or "").partition(OCR_LABEL)[0]
            for cid, body in db.execute(
                """SELECT j.value, substr(p.body,1,1200) FROM json_each(?) j
                   CROSS JOIN active_pages p ON p.id=(
                       SELECT m.page_id FROM concept_pages m CROSS JOIN active_pages a ON a.id=m.page_id
                       WHERE m.concept_id=j.value ORDER BY m.position,m.page_id LIMIT 1)""",
                (json.dumps(missing),),
            )
        }
    for node in nodes:
        cid = node["id"]
        node.update(states.get(cid, evidence.EMPTY_STATE))
        if node.get("pending_verification"):
            node["verified_mastery"] = False
            if node.get("mastery_level") == 5:
                node["mastery_level"] = 4
        node.update(
            knowledge_type=pool.types.get(cid)
            or knowledge_type(node["title"], samples.get(cid, "")),
            holdout_remaining=(pool.counts.get(cid, 0) if hasattr(pool, "counts") else len(pool.available[cid])),
        )
        node["study_state"] = (
            "verified"
            if node["verified_mastery"]
            else "remedial"
            if node["in_remediation"]
            else "learned"
            if node["lesson_passed"]
            else "unseen"
        )
    return pool


def _variants(db, row):
    """Prefer a new operand to the +1 transfer example built into practice."""
    if calc := engine.arithmetic(row["stem"]):
        m = calc[0]
        stride = int(m[3]) if m[2] in "/÷" else 1
        for delta in range(7, 23):
            after = str(int(m[1]) + delta * stride)
            stem = row["stem"][: m.start(1)] + after + row["stem"][m.end(1) :]
            result = engine.arithmetic(stem)
            if result and not engine.matches(result[1], calc[1]):
                yield dict(
                    stem=stem,
                    options="",
                    answer=result[1],
                    change=dict(before=m[1], after=after),
                )
    else:
        try:
            yield engine.change_condition(db, row, False, {})
        except ValueError:
            return


def _signature(row, item):
    values = [row[k] for k in ("stem", "options", "answer", "analysis", "anchor")]
    return _digest(json.dumps([*values, item], sort_keys=True, ensure_ascii=False))


def _pick(db, pool, cid, taken):
    for row in pool.available[cid]:
        if fingerprint(row["stem"]) not in taken:
            return row, None
    for key, row in pool.by_topic[cid].items():
        if row["id"] in pool.held or key in pool.conflicts or key in pool.ambiguous:
            continue
        for item in _variants(db, row):
            fp = fingerprint(item["stem"])
            if (
                fp not in pool.keys
                and fp not in pool.known
                and fp not in pool.issued
                and fp not in taken
                and fp not in pool.previews(db)
            ):
                return row, item
    return None


def _issue(db, pool, choice, blind):
    row, item = choice
    prompt = item or row
    kind = "verified_variant" if item else "holdout"
    token = secrets.token_urlsafe(24)
    db.execute(
        """INSERT INTO verification_trials(token,course,concept_id,question_id,fingerprint,
            signature,kind,blind,issued_at) VALUES(?,?,?,?,?,?,?,?,?)""",
        (
            token,
            pool.course,
            row["cid"],
            row["id"],
            fingerprint(prompt["stem"]),
            _signature(row, item),
            kind,
            blind,
            datetime.now(UTC).isoformat(),
        ),
    )
    return dict(token=token, stem=prompt["stem"], options=prompt["options"], kind=kind)


def _blind(db, pool, args):
    count = args.get("count", 5)
    if type(count) is not int or not 2 <= count <= 30:
        raise ValueError("Expected count 2..30")
    # Randomize chapters and concepts, then draw round-robin before issuing
    # anything. A failed request must not burn the only remaining exercise.
    chapters = defaultdict(list)
    for cid, chapter in db.execute(
        "SELECT id,chapter FROM concepts WHERE course=? AND active", (pool.course,)
    ):
        if cid in pool.by_topic:
            chapters[chapter].append(cid)
    rng = secrets.SystemRandom()
    decks = list(chapters.values())
    rng.shuffle(decks)
    for deck in decks:
        rng.shuffle(deck)
    selected, taken, covered = [], set(), set()
    while decks and len(selected) < count:
        for deck in decks:
            while deck:
                choice = _pick(db, pool, deck.pop(), taken)
                if not choice:
                    continue
                row, item = choice
                prompt = item or row
                # Do not reveal an embedded chapter heading or a source filename.
                if any(
                    x and len(x) >= 2 and x in (prompt["stem"] + prompt["options"])
                    for x in (row["chapter"], row["filename"])
                ):
                    continue
                selected.append(choice)
                taken.add(fingerprint(prompt["stem"]))
                covered.add(row["chapter"])
                break
            if len(selected) == count:
                break
        decks = [d for d in decks if d]
    if len(covered) < 2:
        return dict(available=False, reason="need_two_chapters", items=[])
    rng.shuffle(selected)
    return dict(available=True, items=[_issue(db, pool, x, True) for x in selected])


def _blind_start(question, rule, response):
    from . import stepwise

    return stepwise.verified_start(dict(question), rule or "", response)


def coverage_gaps(db, course, cid, source, question, *, before_attempt=None):
    """Return uncovered rubric positions, never disclose hidden reference text.

    A single-point variant can exercise a gap but cannot verify all the
    conditions on its parent. Also keep the last unresolved multi-part checks
    on this topic until their missing conditions are independently reproduced.
    """
    def points(row):
        return rubric.exam_points(engine.points(row["answer"] or ""))

    demonstrated = {p["reference"] for p in points(question)}
    gaps = set()
    required = points(source)
    if len(required) > 1:
        for p in required:
            if p["reference"] not in demonstrated:
                gaps.add((source["id"], p["number"]))
    previous = db.execute(
        """WITH latest AS (
            SELECT a.qid, max(a.id) aid FROM attempts a
            JOIN active_questions q ON q.course=a.course AND q.id=a.qid
            JOIN concept_pages cp ON cp.page_id=q.page_id
            WHERE a.course=? AND cp.concept_id=? AND (q.concept_id IS NULL OR q.concept_id=?)
              AND (? IS NULL OR a.id<?)
            GROUP BY a.qid
        )
        SELECT q.id,q.answer,a.response,a.uncertain,a.assisted
        FROM latest l JOIN attempts a ON a.id=l.aid JOIN questions q ON q.id=l.qid
        WHERE a.score<100 OR a.assisted OR a.uncertain""",
        (course, cid, cid, before_attempt, before_attempt),
    )
    for row in previous:
        parts = engine.points(row["answer"] or "")
        if len(parts) <= 1:
            continue
        marks = rubric.checkpoints(parts, row["response"] or "", "")["rubric"]
        for p in marks:
            if (not p["hit"] or row["assisted"] or row["uncertain"]) and p["reference"] not in demonstrated:
                gaps.add((row["id"], p["number"]))
    return [dict(question_id=qid, point=number) for qid, number in sorted(gaps)]


def _submit(db, course, args):
    from . import learning_path

    token = args["token"]
    if not isinstance(token, str):
        raise ValueError("Invalid verification token")
    trial = db.execute(
        "SELECT * FROM verification_trials WHERE course=? AND token=? AND outcome IS NULL",
        (course, token),
    ).fetchone()
    if not trial:
        raise ConsumedCheck("invalid_or_consumed")
    cid = trial["concept_id"]
    pool = Pool(db, course)
    row = next(
        (
            q
            for k, q in pool.by_topic[cid].items()
            if q["id"] == trial["question_id"]
            and k not in pool.conflicts
            and k not in pool.ambiguous
        ),
        None,
    )
    if row is None:
        raise StaleCheck("question_changed")
    variant = None
    if trial["kind"] == "verified_variant":
        variant = next(
            (
                x
                for x in _variants(db, row)
                if fingerprint(x["stem"]) == trial["fingerprint"]
            ),
            None,
        )
        if not variant or trial["fingerprint"] in pool.keys:
            raise StaleCheck("variant_changed")
    if _signature(row, variant) != trial["signature"]:
        raise StaleCheck("source_changed")
    skipped = mastery.flag(args, "skip")
    first_step, aid, grade, started = "", None, None, None
    if skipped:
        outcome = "skipped"
        evidence.record(db, course, cid, "skipped")
    else:
        response = engine.required(args.get("answer"))
        q = dict(row)
        if variant:
            q.update(
                variant,
                id=engine.insert_variant(db, row, variant),
                label=engine.ADAPTED,
                parent=row["id"],
                analysis="",
            )
        if trial["blind"]:
            first_step = engine.required(args.get("first_step"))
            started = _blind_start(q, row["anchor"], first_step)
        grade = engine.mark_lines(q, response)
        if started is False:
            grade["pending_verification"] = True
            grade["feedback"].append("起步依据无法核实，结论单独计分。")
        gaps = coverage_gaps(db, course, cid, row, q)
        if gaps:
            grade.update(pending_verification=True, uncovered_points=gaps)
            grade["feedback"].append(f"仍有 {len(gaps)} 个采分点待核，需用完整新题独立复现。")
        pending = bool(grade.get("pending_verification") or grade["score"] is None)
        uncertain = (
            mastery.flag(args, "uncertain")
            or mastery.flag(args, "guessed")
            or (
                args.get("mistake_tag") == "guessed"
                or args.get("mastery_level") in (0, 1, 2, 3)
            )
        )
        exposed = trial["fingerprint"] in pool.known
        flags = dict(
            used_hint=mastery.flag(args, "used_hint"),
            peeked_answer=mastery.flag(args, "peeked_answer") or exposed,
            closed_book=mastery.flag(args, "closed_book", True),
            timezone=args.get("timezone"),
            uncertain=uncertain,
        )
        aid = engine.save_attempt(
            db, q, response, grade, uncertain=uncertain or pending or started is False, flags=flags
        )
        assisted = db.execute(
            "SELECT assisted FROM attempts WHERE id=?", (aid,)
        ).fetchone()[0]
        correct = bool(grade["passed"] and grade["score"] == 100)
        outcome = (
            "assisted"
            if assisted
            else "uncertain"
            if uncertain
            else "start_unverified"
            if started is False
            else "pending_verification"
            if pending
            else "passed"
            if correct
            else "miss"
        )
        if started is False or pending:
            flags["uncertain"] = True
        if assisted:
            flags["used_hint"] = True
        mastery.record(db, course, q["id"], correct, flags, kind="grade", source_id=aid)
        if outcome != "passed":
            tag = (
                "recognition"
                if started is False or uncertain
                else evidence.infer(grade["mistake_tag"], response, hinted=assisted)
            )
            evidence.record(db, course, cid, outcome, tag=tag, attempt_id=aid)
        engine.record_attempt(db, q, cid, flags)
        if outcome == "passed":
            learning_path.complete(db, course, cid, timezone=args.get("timezone"))
            evidence.passed(db, course, cid, trial["kind"])
    db.execute(
        "INSERT OR IGNORE INTO question_views(course,fingerprint) VALUES(?,?)",
        (course, trial["fingerprint"]),
    )
    db.execute(
        """UPDATE verification_trials SET outcome=?,attempt_id=?,first_step=?
           WHERE course=? AND token=?""",
        (outcome, aid, first_step, course, token),
    )
    return dict(
        concept_id=cid,
        kind=trial["kind"],
        outcome=outcome,
        pending_verification=outcome in {"assisted", "uncertain", "start_unverified", "pending_verification"},
        verified_mastery=outcome == "passed",
        first_step_matched=started,
        grade=grade,
        cite=engine.citation(row),
        chapter=row["chapter"],
        title=row["title"],
    )


def dispatch(db, course, action, args):
    if action == "remediation_queue":
        return evidence.queue(db, course, args)
    if action == "error_profile":
        return evidence.profile(db, course, args)
    if action == "error_context":
        return evidence.error_context(db, course, args)
    if action == "correct_error":
        return evidence.correct(db, course, args)
    if action == "verification_submit":
        return _submit(db, course, args)
    if action == "blind_test":
        return _blind(db, Pool(db, course), args)
    cid = evidence.topic(db, course, args.get("concept_id", args.get("id")))["id"]
    if action == "lesson_skip":
        evidence.record(db, course, cid, "skipped")
        return dict(ok=True, concept_id=cid, in_remediation=True)
    pool = Pool(db, course)
    choice = _pick(db, pool, cid, set())
    if not choice:
        return dict(available=False, reason="no_unseen_verifiable_question", check=None)
    return dict(available=True, check=_issue(db, pool, choice, False))
