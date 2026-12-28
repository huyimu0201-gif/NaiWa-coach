"""Short, ungraded recall of a real miss, scoped to the student's concept."""

from datetime import UTC, datetime

from . import adaptive_checks, engine, learning_evidence


def record(
    db,
    course,
    cid,
    lesson,
    check,
    message,
    tag,
    cue,
    *,
    attempt_id=None,
    assisted=False,
):
    now = datetime.now(UTC)
    learning_evidence.record(
        db,
        course,
        cid,
        "assisted" if assisted else "miss",
        tag=tag,
        attempt_id=attempt_id,
        now=now,
    )
    # Keep the point and the actual obstacle even for tests that have no qid.
    # The answer remains private in the same lesson, not in the public turn.
    lesson.setdefault("mistakes", []).append(
        dict(
            occurred_at=now.isoformat(),
            check_id=check["check_id"],
            tag=tag,
            point=check["stem"][:600],
            response=message[:240],
            sticking_point=cue[:320],
        )
    )


def _card(db, course, cid, lesson, state=None):
    if (state or learning_evidence.states(db, course).get(cid, {})).get(
        "verified_mastery"
    ):
        return
    row = db.execute(
        """SELECT id,tag,occurred_at,attempt_id,review_log_id FROM error_causes
           WHERE course=? AND concept_id=? AND tag!='' AND occurred_at>?
           ORDER BY id DESC LIMIT 1""",
        (course, cid, lesson.get("recalled_at", "")),
    ).fetchone()
    if not row:
        return
    missed = next(
        (
            m
            for m in reversed(lesson.get("mistakes", []))
            if m["occurred_at"] == row["occurred_at"]
        ),
        None,
    )
    if missed:
        item = next(
            (c for c in lesson["checks"] if c["check_id"] == missed["check_id"]), None
        )
        if not item:
            return
        item = item.get("recall", item)
        stem, options, answer = item["stem"], item["options"], item.get("answer")
        if qid := item.get("question_id"):
            q = db.execute(
                "SELECT * FROM active_questions WHERE course=? AND id=?", (course, qid)
            ).fetchone()
            if not q:
                return
            answer = engine.reference(q)[0]
        cue = missed["sticking_point"]
    else:
        # Use the same disclosure rules as the mistake notebook. This includes
        # submitted practice, mock and verification questions, never sealed keys.
        try:
            context = learning_evidence.error_context(db, course, {"id": row["id"]})
        except LookupError:
            return
        stem = context["question"]
        options = "\n".join(context.get("options", []))
        answer = context.get("reference")
        cue = learning_evidence.TAGS.get(row["tag"], ("", ""))[1]
    if not answer:
        return
    # A long rubric is not an exact-match exercise. Ask for recognition
    # of one necessary point rather than a verbatim essay.
    if not options and (len(answer) > 22 or len(engine.points(answer)) > 1):
        point = engine.points(answer)[0]
        stem = f"{stem[:120]}\n「{point[:160]}」是否属于本题的得分要点？"
        options, answer = "A. 是\nB. 否", "A"
    return dict(
        id=row["id"],
        tag=row["tag"],
        stem=stem,
        options=options,
        cue=cue,
        label=learning_evidence.TAGS.get(row["tag"], ("", ""))[0],
        occurred_at=row["occurred_at"],
        answer=answer,
    )


def pending(db, course, cid, lesson, state=None):
    card = _card(db, course, cid, lesson, state)
    if card:
        return {k: v for k, v in card.items() if k not in ("answer", "occurred_at")}


def respond(db, course, cid, lesson, args):
    card = _card(db, course, cid, lesson)
    if (
        not card
        or type(args.get("recall_id")) is not int
        or args["recall_id"] != card["id"]
    ):
        raise ValueError("Refresh stale recall")
    skipped = args["intent"] == "recall_skip"
    if not skipped and not adaptive_checks.matches(
        dict(format="term", answer=card["answer"]), engine.required(args.get("message"))
    ):
        return False
    lesson["recalled_at"] = card["occurred_at"]
    return True
