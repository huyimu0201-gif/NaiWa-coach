"""A local preview and the immutable source snapshot used for AI re-outlining."""

from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
from pathlib import PurePosixPath
from threading import Event


PARSER_VERSION = 2
_active = ContextVar("index_scope", default=None)


def _has_baseline(db, course):
    return db.execute(
        """SELECT 1 FROM pages p JOIN outline_sources s ON s.page_id=p.id
           WHERE p.course=? LIMIT 1""", (course,)
    ).fetchone() is not None


def mark_existing(db, course):
    """Freeze the pre-append outline once, never absorb earlier pending files."""
    if _has_baseline(db, course):
        return
    db.execute(
        """INSERT OR IGNORE INTO outline_sources
           SELECT cp.page_id FROM concepts c JOIN concept_pages cp ON cp.concept_id=c.id
           JOIN active_pages p ON p.id=cp.page_id AND p.course=c.course
           WHERE c.course=? AND c.active""", (course,)
    )


def select_pages(db, course, force):
    """Select identities before fetching bodies or question text, even for previews."""
    from . import material_tier

    layers = material_tier.source_layers(db, course)
    files = {
        pid: fid for pid, fid in db.execute(
            "SELECT id,file_id FROM active_pages WHERE course=? ORDER BY id", (course,)
        ) if layers.get(fid) != "ignore"
    }
    if force:
        return files, None
    covered = {row[0] for row in db.execute(
        """SELECT p.id FROM pages p JOIN outline_sources s ON s.page_id=p.id
           WHERE p.course=?""", (course,)
    )}
    if not covered and db.execute(
        """SELECT 1 FROM concepts WHERE course=? AND active AND origin='model'
           UNION ALL SELECT 1 FROM ai_batches WHERE course=? AND stage NOT LIKE 'pending-%'
           LIMIT 1""", (course, course)
    ).fetchone():
        # Legacy publications have no per-page ledger. Conservatively include
        # locked topics and their prerequisites, even when origin stayed local.
        covered = {r[0] for r in db.execute(
            """SELECT cp.page_id FROM concepts c JOIN concept_pages cp ON cp.concept_id=c.id
               WHERE c.course=? AND c.active""", (course,)
        )}
    return files, [pid for pid in files if pid not in covered] if covered else None


def _skeleton(db, course, covered):
    """Expose just the published subject labels, never directory names or notes."""
    from . import indexing

    result = {}
    for cid, chapter, title, origin, pid, filename in db.execute(
        """SELECT c.id,c.chapter,c.title,c.origin,cp.page_id,p.filename FROM concepts c
           JOIN concept_pages cp ON cp.concept_id=c.id JOIN active_pages p ON p.id=cp.page_id
           WHERE c.course=? AND c.active ORDER BY c.id""", (course,)
    ):
        if pid not in covered or cid in result:
            continue
        if origin in ("directory", "source"):
            chapter = "课程导读"
        if origin != "model" and filename:
            stem = PurePosixPath(filename).stem
            if title in (filename, stem, indexing.subject_label(stem)):
                continue
        if any(not v or "://" in v or "\\" in v or v.startswith("/") for v in (chapter, title)):
            continue
        result[cid] = [chapter, title]
    return result


class Changed(ValueError):
    def __init__(self):
        super().__init__("Sources changed while indexing. 请重新确认分章范围和模型。")


def current():
    return _active.get()


def _fields(value, path=""):
    if isinstance(value, dict):
        for name, child in value.items():
            yield from _fields(child, path + "." + name if path else name)
    elif isinstance(value, list) and value and isinstance(value[0], dict):
        for row in value:
            yield from _fields(row, path + "[]")
    else:
        yield path


def _version(db, course):
    row = db.execute("SELECT hex(source_token) FROM course_revisions WHERE course=?", (course,)).fetchone()
    if not row:
        raise LookupError("Unknown course")
    return row[0]


def _source_key(db, course):
    """Stable across snapshot ID translation, sensitive to non-sampled edits."""
    from . import material_tier, indexing
    from .providers.response_cache import digest

    layers = material_tier.source_layers(db, course)
    tiers = dict(db.execute("SELECT file_id,tier FROM file_tiers WHERE course=?", (course,)))
    key = sha256()
    privacy = db.execute(
        """SELECT include_meta,count(*) FROM source_roots WHERE course=?
           GROUP BY include_meta ORDER BY include_meta""",
        (course,),
    )
    key.update(digest([tuple(row) for row in privacy]).encode())
    for row in indexing._rows(db, course):
        fid = row["file_id"]
        role = layers.get(fid, "reference")
        if role != "ignore":
            key.update(digest((role, tiers.get(fid), row["num"], row["title"],
                               row["anchor"], row["body"])).encode())
    return key.hexdigest()


class Scope:
    def __init__(self, db, data, course, args, cancel, *, preview=False):
        from . import ai_index, course_compiler as compiler, indexing, providers
        from .providers.response_cache import digest

        self.db, self.data, self.course = db, data, course
        self.revision = _version(db, course)
        self.force = args.get("force_recompute", False)
        if type(self.force) is not bool:
            raise ValueError("Invalid force_recompute")
        self.confirmed = "preview_token" in args
        self.route = providers.index_route(data)
        files, pending = select_pages(db, course, self.force)
        self.covered_count = len(files) - len(pending) if pending is not None else 0
        self.kind = "full" if pending is None else "incremental" if pending else "empty"
        self.targets = _skeleton(db, course, files.keys() - set(pending)) if pending else {}
        self.skeleton = list(self.targets.values())
        self.file_count = len({files[p] for p in (files if pending is None else pending)})
        self.large = pending is not None or compiler.needed(db, course)
        self.protocol = "course-v1" if self.large else "summary"
        self.instructions = (compiler.PLAN, compiler.ASSIGN) if self.large else (ai_index.MAP, ai_index.REDUCE)
        self.source = (compiler._collect(db, course, cancel, page_ids=pending) if self.large
                       else ai_index._summaries(db, course))
        self.budget = self.route["budget"]
        self.plan = None
        self.map_rows = {}
        self.reduce_rows = {}
        self.fields = set()
        self.samples = []
        self.question_count = 0
        if self.large:
            # Scan-only and otherwise unusable pages can be linked locally
            # without their contents ever appearing in the request.
            sent = {pid for unit in self.source.units.values() for pid in unit.pages}
            self.page_count = len(sent)
            self.file_count = len({files[pid] for pid in sent})
            self.question_count = sum(len(u.questions) for u in self.source.units.values())
        if pending is not None:
            self.protocol = "merge-v1"
            self.instructions = (compiler.MERGE,)
            self.requests = list(compiler.merge_requests(self.source, self.skeleton, self.budget))
            self.approved = {digest(request) for request in self.requests}
            for request in self.requests:
                self.fields.update(_fields(request))
                self.samples.extend(row["text"] for row in request["pages"][:3 - len(self.samples)])
        elif self.large:
            units = list(self.source.units.values())
            # The reducer's catalog is generated by the planner. It can only
            # shorten these excerpts or eliminate already assigned sources.
            if units and (preview or self.confirmed):
                self.plan = compiler._plan_request(units, self.budget)
                self.map_rows = {row["id"]: row for row in self.plan["pages"]}
                self.fields.update(_fields(self.plan))
                for batch in compiler._batches(units, [], self.budget, {}):
                    self.fields.update(_fields(batch))
                    self.reduce_rows.update((row["id"], row) for row in batch["pages"])
                self.samples = [row["text"] for row in self.plan["pages"][:3]]
        else:
            self.page_count = len(self.source)
            self.map_rows = {row["id"]: row for row in self.source}
            for row in self.source:
                self.fields.update(_fields(ai_index.short_request("map", [row], [])))
            self.fields.update(("stage", "pages[].id", "pages[].topics", "catalog"))
            self.samples = [" · ".join(row["summary"]) or row.get("title", "") for row in self.source[:3]]
        if not self.page_count:
            self.kind = "empty"
            self.skeleton = []
            self.fields.clear()
            self.file_count = 0
        # Course revisions include learning history, so use source content for
        # reusable caches and the stricter revision for confirmation only.
        policies = tuple(providers.request_policy("index", {"pages": []}, x) for x in self.instructions)
        identity = _source_key(db, course) if pending is None else sorted(self.approved)
        self.parser = digest((PARSER_VERSION, self.protocol, policies,
                              identity, tuple(self.source.units) if self.large else (),
                              indexing.BATCH, compiler.MAX_BATCH))
        self.cache = digest((self.parser, self.route["profile"], self.budget))
        self.token = digest((course, self.revision, self.cache, self.force, self.kind,
                             self.plan, self.map_rows, self.reduce_rows))
        if self.confirmed and args["preview_token"] != self.token:
            raise Changed()
        if self.confirmed:
            # A request may share data with the snapshot. Remember the approved
            # value separately so in-place edits cannot change the comparison.
            self.plan_hash = digest(self.plan)
            self.row_hashes = {i: digest(row) for i, row in self.map_rows.items()}

    def preview(self):
        return dict(
            preview_token=self.token, protocol=self.protocol,
            scope=self.kind, file_count=self.file_count, skeleton=self.skeleton,
            skeleton_count=len(self.skeleton),
            provider=self.route["provider"], model=self.route["model"],
            destination=self.route["destination"], fields=sorted(self.fields),
            question_count=self.question_count, page_count=self.page_count,
            samples=self.samples, force_recompute=self.force,
        )

    def check(self, *, route=True):
        from . import providers, sprint

        # Starting an exam changes access, not the course source revision.
        sprint.guard(self.db, self.course, "index", {})
        if _version(self.db, self.course) != self.revision:
            raise Changed()
        if route and providers.index_route(self.data) != self.route:
            raise Changed()

    def check_request(self, payload, instruction):
        """Validate every retry and split, including after an in-flight edit."""
        from .providers.response_cache import digest

        self.check()
        stage = payload.get("stage")
        if self.kind == "empty":
            raise Changed()
        if self.kind != "full":
            if instruction != self.instructions[0] or digest(payload) not in self.approved:
                raise Changed()
            return
        if stage not in ("map", "reduce") or instruction != self.instructions[stage == "reduce"]:
            raise Changed()
        if not self.confirmed:
            return
        if stage == "map":
            if self.large:
                if digest(payload) != self.plan_hash:
                    raise Changed()
            elif set(payload) != {"stage", "pages"} or any(
                digest(row) != self.row_hashes.get(row.get("id")) for row in payload["pages"]
            ):
                raise Changed()
        elif self.large:
            if set(payload) != {"protocol", "stage", "catalog", "pages"} or payload["protocol"] != self.protocol:
                raise Changed()
            if any(
                not isinstance(item, list) or len(item) != 3 or item[0] != i
                or not all(isinstance(label, str) for label in item[1:])
                for i, item in enumerate(payload["catalog"], 1)
            ):
                raise Changed()
            for row in payload["pages"]:
                source = self.reduce_rows.get(row["id"])
                if (not source or not source["text"].startswith(row["text"])
                        or row != dict(source, text=row["text"])):
                    raise Changed()
        else:
            if set(payload) != {"stage", "catalog", "pages"} or any(
                set(item) != {"chapter", "title"} for item in payload["catalog"]
            ):
                raise Changed()
            for row in payload["pages"]:
                if set(row) != {"id", "topics"} or row["id"] not in self.map_rows:
                    raise Changed()
                if any(set(t) != {"title", "section", "chapter", "stars", "prereqs"} for t in row["topics"]):
                    raise Changed()


def preview(db, data, course, args):
    return Scope(db, data, course, args, Event(), preview=True).preview()


@contextmanager
def bind(db, data, course, args, cancel):
    if not db.in_transaction:
        db.execute("BEGIN")
    scope = Scope(db, data, course, args, cancel)
    db.commit()
    token = _active.set(scope)
    try:
        yield scope
    finally:
        _active.reset(token)
