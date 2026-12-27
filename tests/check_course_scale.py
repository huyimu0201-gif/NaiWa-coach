"""Optional real subprocess load check, using a deterministic local CLI.

Validates batching and routing across folders. There are no model accounts,
user files or remote calls involved. Run with the backend interpreter.
"""

import json
import os
import sys
import time
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from collections import Counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cram_coach import service, db  # noqa: E402


def main():
    for key in list(os.environ):
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            del os.environ[key]
    os.environ.update(
        NAIWA_COACH_EMBEDDING_PROVIDER="offline",
        NAIWA_COACH_INDEX_PROVIDER="cli",
        NAIWA_COACH_CONTEXT_LIMIT="12000",
    )
    with TemporaryDirectory(prefix="coach-scale-") as tmp:
        root = Path(tmp)
        data = root / "db"
        src = root / "input"
        data.mkdir()
        cli = root / "stand_in.py"
        cli.write_text(
            r"""import json, sys, pathlib
body=sys.stdin.buffer.read().decode("utf8").split("<<<MATERIAL ",1)[1].split("\n",1)[1].split("\nMATERIAL ",1)[0]
payload=json.loads(body)
stage=payload["stage"]
if stage=="material_tier":
    result={"files":[]}
elif stage=="map":
    result={"concepts":[dict(chapter="Geometry",title="Area",stars=3,prereqs=[]),dict(chapter="Geometry", title="Perimeter",stars=2,prereqs=[])]}
else:
    assert not any(word in body for word in ("PPT/","notes/","PRIVATE","学习对话"))
    result={"assign":[[p["id"],2 if "perimeter" in json.dumps(p).lower() else 1] for p in payload["pages"]]}
text=json.dumps(result,ensure_ascii=False,separators=(",",":"))
with pathlib.Path(__file__).with_suffix(".log").open("a") as f:
    print(stage,len(body),len(payload.get("pages",[])),len(text),file=f)
print(text)
""",
            encoding="utf8",
        )
        (data / "config.toml").write_text(
            f"[cli]\ncommand={json.dumps(sys.executable)}\nargs=[{json.dumps(str(cli))}]\n",
            encoding="utf8",
        )
        for name in ("PPT", "notes", "讲义"):
            (src / name).mkdir(parents=True)
        for i in range(2001):
            term = "perimeter" if i % 2 else "area"
            file = src / ("PPT", "notes", "讲义")[i % 3] / f"{i}.md"
            file.write_text(
                f"Rectangular tiles and {term}. An application numbered {i}.",
                encoding="utf8",
            )
        for name in ("_index", "progress", "_学习对话", "评分复盘", "冲刺排期"):
            (src / f"{name}.md").write_text("PRIVATE", encoding="utf8")
        t = time.monotonic()
        result = service.handle(data, "ingest", "C", path=src, index_mode="ai")
        duration = time.monotonic() - t
        counts = result["index"]
        calls = [
            row.split() for row in cli.with_suffix(".log").read_text().splitlines()
        ]
        stages = Counter(r[0] for r in calls)
        print(
            "wall",
            round(duration, 2),
            "calls",
            len(calls),
            "stages",
            stages,
            "max_input_chars",
            max(int(r[1]) for r in calls),
            "max_items",
            max(int(r[2]) for r in calls),
            "max_output_chars",
            max(int(r[3]) for r in calls),
        )
        print(
            {
                k: v
                for k, v in counts.items()
                if k not in ("trace", "nodes", "tree", "coverage")
                and isinstance(v, (str, int, float))
            }
        )
        with closing(db.connect(data)) as c:
            stat = [
                tuple(x)
                for x in c.execute("""SELECT c.title,count(*),count(DISTINCT p.file_id), sum(instr(lower(p.body),lower(c.title))>0)
                FROM concepts c JOIN concept_pages m ON m.concept_id=c.id JOIN pages p ON p.id=m.page_id WHERE c.course='C' AND c.active GROUP BY c.title""")
            ]
            print("topic, pages, files, correct assignments:", stat)
            assert sum(x[-1] for x in stat) == 2001
        assert (
            counts["published"]
            and counts["pages"] == 2001
            and not counts["paused"]
            and len(calls) <= 19
        )
        assert stages["map"] == 1 and max(int(r[2]) for r in calls) <= 128
        before = len(calls)
        rerun = service.handle(data, "index", "C", index_mode="ai")["index"]
        extra = len(cli.with_suffix(".log").read_text().splitlines()) - before
        print("rerun new calls", extra, "reused", rerun["reused_batches"])
        assert extra == 0 and rerun["reused_batches"] == counts["batches"]


if __name__ == "__main__":
    main()
