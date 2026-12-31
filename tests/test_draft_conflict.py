import json
from urllib.error import HTTPError

import pytest

from test_v5_platform import local_server


def test_stale_draft_conflicts_without_reviving_cleared_text(tmp_path):
    with local_server(tmp_path) as api:
        state = api(action="sample_trial")
        key = dict(
            action="tutor_draft", course="Atlas", scope_id=state["scope_id"],
            session_id=state["session"]["id"], check_id=state["live"]["check"]["check_id"],
            attempt=0, purpose="ask",
        )
        saved = api(**key, text="问🪐", cursor=2, revision=0)["draft"]
        assert saved["revision"] == 1 and saved["cursor"] == 2
        for revision, status in [(0, 409), (False, 400), (None, 400)]:
            with pytest.raises(HTTPError) as error:
                api(**key, text="late", revision=revision)
            assert error.value.code == status
            if status == 409:
                assert json.load(error.value)["error"] == "stale_draft"
        assert api(**key)["draft"] == saved
        cleared = api(**key, text="", cursor=0, revision=1)["draft"]
        with pytest.raises(HTTPError) as error:
            api(**key, text="stale", revision=1)
        assert error.value.code == 409
        assert cleared["text"] == "" and cleared["revision"] == 2
        assert api(**key)["draft"] == cleared
