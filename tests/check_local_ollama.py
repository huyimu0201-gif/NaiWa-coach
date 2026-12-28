"""Explicit local integration test. Run python -m pytest -s tests/check_local_ollama.py.

Requires an already installed bge-m3 on the default loopback service. Does not pull
models, access a user library, or contact a configured API.
"""

from contextlib import closing
import json
import os
import sqlite3
from time import monotonic

from cram_coach import db, embeddings, providers, service


def test_local_bge_m3_semantic_search(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("NAIWA_COACH_", "CRAM_COACH_")):
            monkeypatch.delenv(key)
    url = providers.DEFAULTS["local_url"]
    name = "bge-m3:latest"
    initial = service.handle(tmp_path, "local_tools")["ollama"]
    refreshed = service.model(tmp_path, "doctor", provider="local")["ollama"]
    for entry in (initial, refreshed):
        assert entry["running"] and name in entry["embedding_models"]
        assert entry["default_model"] != name
    pages = ["植物如何将阳光转化为能量？", "物体做匀速直线运动。"]
    query = "How do plants convert sunlight into energy?"
    service.handle(
        tmp_path,
        "save",
        values={"embedding_provider": "local", "embedding_model": name},
    )
    with closing(db.connect(tmp_path)) as conn, conn:
        conn.execute("INSERT INTO courses(name) VALUES('Synthetic')")
        for i, page in enumerate(pages, 1):
            pid = conn.execute(
                """INSERT INTO pages(course,filename,num,title,body,ocr,anchor)
                VALUES('Synthetic','notes.md',?,'',?,0,'')""",
                (i, page),
            ).lastrowid
            conn.execute(
                "INSERT INTO idx(rowid,title,anchor,body) VALUES(?,'','',?)",
                (pid, page),
            )

    def search(**kwargs):
        result = service.handle(
            tmp_path,
            "search_evidence",
            "Synthetic",
            query=query,
            embedding_destination="",
            **kwargs,
        )
        return [row["id"] for row in result["results"]]

    assert not search(offline=True)
    # Never pre-warm the runner. This catches interactive cold-start regressions.
    running = providers._probe_json(providers.endpoint(url, True), "/api/ps", 2)
    cold = not any(model.get("name") == name for model in running["models"])
    route = embeddings._route(tmp_path)
    assert route.model == name and route.url == url and route.provider == "local"
    start = monotonic()
    assert search() == [1]
    latency = round((monotonic() - start) * 1000)
    with closing(db.connect(tmp_path)) as conn:
        scores = embeddings.rank(conn, "Synthetic", query)
        assert scores[1] >= 0.74
    with closing(sqlite3.connect(tmp_path / "cache" / "embeddings.sqlite")) as cache:
        count, dims = cache.execute(
            "SELECT count(*), max(length(value))/4 FROM vectors"
        ).fetchone()
        assert (count, dims) == (3, 1024)
    assert search() == [1]
    print(
        json.dumps(
            dict(
                model=name,
                cold=cold,
                search_ms=latency,
                dimensions=dims,
                cosine=round(scores[1], 4),
                hits=[1],
                lexical_hits=[],
            )
        )
    )
