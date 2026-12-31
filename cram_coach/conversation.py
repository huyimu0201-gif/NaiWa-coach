"""Read the original discussion and evidence once, across outline revisions."""

import json
from types import SimpleNamespace

from . import retrieval, source_refs, study_cards, verification


# UNION (not UNION ALL) keeps a shared ancestor of two merged halves unique.
# Split/merged history is for the learner only. It is not evidence that either
# successor has been independently verified or permission to resend the text.
_LINEAGE = """
WITH RECURSIVE sources(owner,id) AS (
    SELECT id,id FROM concepts WHERE course=:course
      AND ((:cid IS NULL AND active) OR id=:cid)
    UNION
    SELECT s.owner,c.id FROM sources s CROSS JOIN concept_lineage l
        ON l.concept_id=s.id AND l.course=:course
    JOIN concepts c ON c.id=l.source_concept_id AND c.course=l.course
    WHERE NOT :for_model OR l.kind='rename'
)
"""


def summaries(db, course, scope_id, cid=None, *, for_model=False):
    """Aggregate once for an entire graph, without fetching anyone's prose."""
    params = dict(course=course, cid=cid, for_model=for_model)
    nodes = {}
    for owner, kind, n, latest, tag in db.execute(
        _LINEAGE + """
        SELECT s.owner,'legacy',sum(m.role='user'),max(m.id),NULL FROM sources s
        CROSS JOIN concept_messages m ON m.concept_id=s.id
        GROUP BY s.owner
        UNION ALL
        SELECT s.owner,'tutor',sum(t.role='user'),max(t.id),NULL FROM sources s
        CROSS JOIN tutor_sessions ts ON ts.course=:course AND ts.concept_id=s.id
        CROSS JOIN tutor_turns t ON t.session_id=ts.id
        GROUP BY s.owner
        UNION ALL
        SELECT s.owner,'error',count(*),NULL,e.tag FROM sources s
        CROSS JOIN error_causes e ON e.course=:course AND e.concept_id=s.id AND e.tag!=''
        GROUP BY s.owner,e.tag""",
        params,
    ):
        item = nodes.setdefault(owner, empty(scope_id, owner))
        if kind == "error":
            item["error_causes"][tag] = n
        else:
            item["rounds"] += n or 0
            item["revision"][kind] = latest
    return nodes


def empty(scope_id, cid):
    return dict(conversation_id=f"{scope_id}:{cid}", rounds=0, error_causes={}, revision={})


def prompt_turn(turn, *, parent_turn_id=None):
    """Discussion only. Side branches require an explicit matching parent."""
    meta = turn["meta"]
    if not turn["content"] or meta.get("plan") or meta.get("media_id") or meta.get("solution_id"):
        return False
    if meta.get("parent_turn_id") and meta["parent_turn_id"] != parent_turn_id:
        return False
    if meta.get("phase") in (
        "recall", "retired", "skip", "answer", "image", "retest", "retest_submit", "solution",
    ):
        return False
    return turn["kind"] in ("legacy", "teach", "followup") or (
        turn["kind"] == "student_reply" and bool(meta.get("followup"))
    )


def messages(db, course, cid, *, limit=-1, for_model=False, exclude_session_id=None):
    """Legacy rows have no clock. Keep their own order, never guess timestamps."""
    params = dict(course=course, cid=cid, for_model=for_model, limit=limit, exclude=exclude_session_id)
    rows = db.execute(
        _LINEAGE + """
        SELECT 'concept_messages' source,m.id source_id,s.id concept_id,m.role,m.content,
               NULL session_id,NULL created_at,'legacy' kind,NULL step,'{}' meta_json
        FROM sources s CROSS JOIN concept_messages m ON m.concept_id=s.id
        UNION ALL
        SELECT 'tutor_turns',t.id,s.id,t.role,t.content,t.session_id,t.created_at,
               t.kind,t.step,t.meta_json
        FROM sources s CROSS JOIN tutor_sessions ts ON ts.course=:course AND ts.concept_id=s.id
        CROSS JOIN tutor_turns t ON t.session_id=ts.id
        WHERE ts.id IS NOT :exclude
        ORDER BY source DESC,source_id DESC LIMIT :limit""",
        params,
    )
    history = []
    for row in rows:
        item = dict(row)
        meta = json.loads(item.pop("meta_json"))
        if for_model:
            # Keep assessment, hints, selected answers and any private metadata
            # out of general discussion summaries and follow-up prompts.
            if not prompt_turn(dict(item, meta=meta)):
                continue
            history.append(dict(role=item["role"], content=item["content"]))
            continue
        item["meta"] = {k: v for k, v in meta.items() if not k.startswith("_")}
        item["citations"] = meta.get("citations", [])
        history.append(item)
    return history[::-1]


def _page_label(numbers):
    ranges = []
    for number in numbers:
        if ranges and ranges[-1][1] + 1 == number:
            ranges[-1][1] = number
        else:
            ranges.append([number, number])
    return ", ".join(str(a) if a == b else f"{a}–{b}" for a, b in ranges)


def citation_groups(pages):
    """Compact per-file summaries. Indexes address the sibling array of locators."""
    groups = {}
    for index, ref in enumerate(pages):
        name, num = source_refs.display_page(ref)
        fid = ref.get("file_id")
        key = fid or name.casefold() or ("page", ref.get("page_id"))
        group = groups.setdefault(key, dict(file_id=fid, filename=name, pages=set(), indexes=[]))
        group["indexes"].append(index)
        if num:
            group["pages"].add(num)
    for group in groups.values():
        group["pages"] = sorted(group["pages"])
        group["page_label"] = _page_label(group["pages"])
    return list(groups.values())


class Citations:
    """Read-only projection shared by live sessions and their historical threads."""

    def __init__(self, db, course, *, pool=None):
        self.db, self.course = db, course
        self.pool = pool
        self.checked = {}

    def _scope(self, ref):
        if self.pool is None:
            pid = ref.get("page_id")
            # A lecture without a question cannot contain a reserved bank item.
            # A label-only historical pointer still requires full validation.
            if type(pid) is int and 0 < pid < 2**63 and not self.db.execute(
                "SELECT 1 FROM questions WHERE course=? AND page_id=? LIMIT 1", (self.course, pid)
            ).fetchone():
                return SimpleNamespace(pages=(), held=(), rejected=())
            self.pool = verification.teaching_pool(self.db, self.course)
        return self.pool

    def _check(self, sources):
        if isinstance(sources, (str, dict)):
            sources = [sources]
        for source in sources:
            if isinstance(source, str):
                source = dict(cite=source)
            if not isinstance(source, dict):
                continue
            for ref in source.get("references") or [source]:
                if not isinstance(ref, dict):
                    continue
                ref = {k: v for k, v in ref.items() if k not in ("body_evidence", "references")}
                key = json.dumps(ref, sort_keys=True, ensure_ascii=False)
                if key not in self.checked:
                    self.checked[key] = source_refs.history(self.db, self.course, ref, pool=self._scope(ref))
                yield self.checked[key]

    def _excerpt(self, refs):
        """A handout may join adjacent lines. Never bridge omitted material."""
        first = refs[0]
        field = first["span"].get("field", "body")
        if any(not r["verified"] or r["page_id"] != first["page_id"]
               or r["span"].get("field", "body") != field for r in refs):
            return first
        start = first["span"]["start"]
        end = refs[-1]["span"]["end"]
        span = dict(first["span"], end=end)
        locator = {k: first[k] for k in ("page_id", "file_id", "source_revision")}
        try:
            full = source_refs.resolve(self.db, self.course, dict(locator, span=span), pool=self._scope(first))
        except ValueError:
            return first
        for a, b in zip(refs, refs[1:]):
            left, right = a["span"]["end"], b["span"]["start"]
            if right < left or full["quote"][left - start:right - start].strip():
                return first
        return full

    def pages(self, sources=None, *, handout=False):
        refs = self._check(sources) if sources is not None else self.checked.values()
        pages, display = {}, {}
        for ref in retrieval.passages(refs):
            name, num = source_refs.display_page(ref)
            fid, pid, revision = ref["file_id"], ref.get("page_id"), ref["source_revision"]
            label = (fid, name.casefold(), num, revision)
            key = (fid, pid, revision) if pid else label
            # Equal display labels can describe different files or editions.
            # Preserve every distinct locator even for repeated folio numbers.
            if name and num:
                key = display.setdefault(label, key)
            pages.setdefault(key, []).append(ref)
        result = []
        for parts in pages.values():
            primary = next((r for r in parts if r["verified"]), parts[0])
            if len(parts) > 1:
                if handout and parts[0]["verified"]:
                    primary = self._excerpt(parts)
                primary = dict(primary, references=parts)
            result.append(primary)
        return result

    def turn(self, meta):
        if "citations" not in meta and not meta.get("page_id"):
            return []
        # Bare page pointers have no evidence of the historical wording.
        fields = ("page_id", "file_id", "filename", "num", "quote", "cite", "source_revision", "span")
        refs = meta.get("citations", [{k: meta[k] for k in fields if k in meta}])
        pages = self.pages(refs or [])
        meta.update(citations=pages, citation_groups=citation_groups(pages))
        return pages


def project(db, course, cid, *, compact=False, for_model=False, exclude_session_id=None):
    scope_id = study_cards.scope(db, course)
    counts = summaries(db, course, scope_id, cid, for_model=for_model)
    # Counts describe the entire discussion. Only load and verify rows the client still needs.
    history = [] if compact else messages(
        db, course, cid, for_model=for_model, exclude_session_id=exclude_session_id,
    )
    citations = Citations(db, course)
    for message in history:
        if for_model:
            continue
        meta = message["meta"]
        message["citations"] = citations.turn(meta)
        message["citation_groups"] = meta.get("citation_groups", [])
    pages = citations.pages()
    return dict(
        counts.get(cid, empty(scope_id, cid)),
        collapsed=True,
        messages=history,
        citations=pages,
        citation_groups=citation_groups(pages),
    )
