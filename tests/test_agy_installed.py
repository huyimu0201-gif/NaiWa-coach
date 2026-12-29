"""Installed transport smoke test. NAIWA_REAL_AGY=1 opts into one network ping."""

import os
import shutil
from threading import Event

import pytest

from cram_coach import service
from cram_coach.providers import cli


@pytest.mark.skipif(not shutil.which("agy"), reason="agy is not installed")
def test_installed_agy_print_contract(tmp_path, monkeypatch):
    # Help runs with a disposable profile. The account and network are only
    # used when the operator explicitly requests the real connection check.
    backend = cli.CliSubprocessProvider("agy", {}, "", 4)
    help_text = backend.probe(["--help"], Event())
    args = cli._agy_args(help_text)
    assert args and args[-2:] == ("--print", "")
    assert args[args.index("--input-format") + 1] == "stream-json"
    assert args[args.index("--output-format") + 1] == "stream-json"
    assert "--sandbox" in args and "--disable-slash-commands" in args
    assert "--print-timeout" in args
    if os.environ.get("NAIWA_REAL_AGY") != "1":
        return

    for key in tuple(os.environ):
        if key.startswith(("CRAM_COACH_", "NAIWA_COACH_")):
            monkeypatch.delenv(key)
    model = "gemini-4-neon-medium"
    (tmp_path / "config.toml").write_text(f'[providers]\ncore="agy"\ncore_model="{model}"\n')
    monkeypatch.setattr(cli, "_probed_levels", {})
    cli._cache_levels(("agy", ""), cli._agy_models(help_text), help_text)
    result = service.model(tmp_path, "test_teacher")
    print("test_teacher", result["latency_ms"], "ms", result.get("diagnostic", ""))
    assert result["provider"] == "agy" and result["model"] == model
    assert result["text"] == "OK"
    assert result["connection"]["protocol_ok"] is True
    assert result["connection"]["connection_reachable"] is True
