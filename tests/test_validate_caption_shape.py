"""Captions the editor cannot read are refused on save; an empty captions object means "no captions" and passes."""
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(REPO_ROOT / "lib"))
sys.path.insert(0, str(REPO_ROOT / "engine"))
sys.path.insert(0, str(REPO_ROOT))

import validate as v  # noqa: E402

BASE = {"version": "0.2", "id": "abc", "status": "draft", "workflow": "default", "editingPrompt": "t",
        "settings": {"resolution": [1080, 1920], "fps": 30}, "tracks": [[]], "assets": [], "audio": {}}


def _project(tmp_path, captions):
    p = tmp_path / "project.json"
    p.write_text(json.dumps({**BASE, "captions": captions}))
    return str(p)


@pytest.mark.parametrize("captions", [None, {}, [], {"style": "clean"}, {"segments": None}, {"segments": []},
                                      {"segments": [{"text": "hi", "start": 0, "end": 1}]}])
def test_no_captions_and_plain_captions_pass(tmp_path, captions):
    v.validate_project(_project(tmp_path, captions))


@pytest.mark.parametrize("captions,said", [([{}], "captions must be an object"), ("captions.json", "captions must be an object"),
                                           ({"segments": {}}, "segments must be a list"), ({"segments": "a"}, "segments must be a list"),
                                           ({"segments": [None]}, "segments[0] must be an object")])
def test_captions_the_editor_cannot_read_are_refused(tmp_path, captions, said, capsys):
    with pytest.raises(SystemExit):
        v.validate_project(_project(tmp_path, captions))
    assert said in capsys.readouterr().err
