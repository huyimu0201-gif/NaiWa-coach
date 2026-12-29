"""Run local job contention checks with an ephemeral scan library and no model."""

from collections import defaultdict
from contextlib import closing
import json
from math import ceil
from pathlib import Path
from queue import Queue
import sys
from tempfile import TemporaryDirectory
from threading import Condition
from types import SimpleNamespace
import time
from unittest.mock import patch

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cram_coach import db, ingest, operations, service, web  # noqa: E402

ROUNDS = 30
SCANS = 300
samples = defaultdict(list)


def record(key, start):
    samples[key].append((time.perf_counter() - start) * 1000)


class TimedCondition(Condition):
    def __enter__(self):
        result = super().__enter__()
        self.started = time.perf_counter()
        return result

    def __exit__(self, *args):
        start = self.started
        result = super().__exit__(*args)
        record("registry_hold", start)
        return result

    def wait(self, timeout=None):
        record("registry_hold", self.started)
        try:
            return super().wait(timeout)
        finally:
            self.started = time.perf_counter()


def seed(data, scans):
    scans.mkdir()
    for n in range(SCANS):
        image = Image.new("RGB", (240, 320), "white")
        draw = ImageDraw.Draw(image)
        draw.text((16, 16), f"Lesson {n}", fill="black")
        for y in range(48, 287, 16):
            draw.line((16, y, 170 + (n + y) % 56, y), fill="black")
        image.save(scans / f"slide-{n:03}.png")
    service.handle(data, "demo")
    topics = []
    with closing(db.connect(data)) as conn, conn:
        conn.executemany(
            "INSERT INTO questions(course,page_id,concept_id,stem,answer) VALUES('Orbit',1,1,?,?)",
            ((f"Compute example {i}", str(i)) for i in range(5500)),
        )
        for n in range(ROUNDS):
            pid = conn.execute(
                """INSERT INTO pages(course,title,anchor,body,filename,num)
                   VALUES ('Orbit','Heat','Heat transfer','Heat moves from hot to cold','heat.md',?)""",
                (n + 10,),
            ).lastrowid
            cid = conn.execute(
                "INSERT INTO concepts(course,chapter,title) VALUES('Orbit','Physics',?)",
                (f"Heat transfer {n}",),
            ).lastrowid
            conn.execute("INSERT INTO concept_pages VALUES(?,?,1)", (cid, pid))
            topics.append(cid)
    return topics


def run(root):
    data, scans = root / "data", root / "scans"
    topics = seed(data, scans)
    jobs = web.Jobs(data)
    jobs.log_path = root / "timing.jsonl"
    jobs.lock = TimedCondition()
    original_end = db._Connection._end
    original_decode = ingest.decode
    decoding, resume, running = Queue(), Queue(), Queue()
    decoded = 0

    def ending(conn, stage):
        if stage == "db_commit" and getattr(conn, "_writing", False):
            label = operations.current().operation_id
            record("scan_write" if label == "scan-work" else "lesson_write", conn._started)
        return original_end(conn, stage)

    def decode(*args, **kwargs):
        nonlocal decoded
        decoded += 1
        if decoded % (SCANS // ROUNDS) == 0:
            decoding.put(decoded)
            resume.get(timeout=10)
        return original_decode(*args, **kwargs)

    def model(data, cancel, on_delta, **kwargs):
        for _ in range(1600):
            on_delta("x")
        running.put(True)
        assert cancel.wait(10)
        return {}

    def settled(key):
        with jobs.lock:
            assert jobs.lock.wait_for(lambda: jobs.table[key].result is not None, timeout=10)
            return jobs.table[key].phase

    with (
        # Older Windows Python versions quantize monotonic to ~16 ms.
        patch.object(db, 'time', SimpleNamespace(monotonic=time.perf_counter)),
        patch.object(db._Connection, "_end", ending),
        patch.object(ingest, "decode", decode),
        patch.object(web, "model", model),
    ):
        for cid in topics:
            op = operations.Operation(f"lesson-{cid}", jobs.log_path, time.monotonic(), lambda: None, None)
            start = time.perf_counter()
            with operations.running(op):
                assert service.handle(data, "tutor_live", "Orbit", id=cid)["session"]
            record("lesson_total", start)
        scan = jobs.start(dict(task="ingest", course="Scans", operation_id="scan-work",
                               path=str(scans), offline=True, recognize_scans=False, index_mode="directory"))["job"]
        for i in range(ROUNDS):
            assert decoding.get(timeout=10) == (i + 1) * (SCANS // ROUNDS)
            try:
                with closing(db.connect(data)) as probe:
                    probe.execute("PRAGMA busy_timeout=0")
                    probe.execute("BEGIN IMMEDIATE")
                    probe.rollback()
                key = jobs.start(dict(task="tutor_live", course="Orbit", operation_id=f"cancel-{i:02}"))["job"]
                running.get(timeout=10)
                before = time.perf_counter()
                status = jobs.poll(key, True)
                record("cancel_receipt", before)
                assert status["state"] == "cancel_requested"
                assert settled(key) == "cancelled"
                record("cancel_settled", before)
            finally:
                resume.put(True)
        assert settled(scan) == "completed"
        assert jobs.table[scan].result["ocr"] == decoded == SCANS
        assert len(samples["lesson_write"]) == ROUNDS
        assert len(samples["scan_write"]) >= SCANS
    operations._records.join()


def summary(values):
    ordered = sorted(values)
    return dict(n=len(values), **{k: round(ordered[ceil(q * len(values)) - 1], 5)
                                 for k, q in (("p50", .5), ("p95", .95), ("max", 1))})


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        run(Path(tmp))
    report = dict(
        bank_extra_questions=5500, first_opens=ROUNDS, png_scan_pages=SCANS, writer_probe_successes=ROUNDS,
        model_fixture_fragments=1600, external_inference=False,
        timing_scope="In-process Jobs API. Cancel while another course is blocked in decode. "
                     "Writes from transaction start through commit, including lock acquisition. "
                     "Registry holds exclude condition waits. Image ingestion only, no OCR inference.",
        milliseconds={k: summary(v) for k, v in samples.items()},
    )
    output = json.dumps(report, indent=2)
    print(output)
    (ROOT / "build/phase1-contention.json").write_text(output, encoding="utf8")
