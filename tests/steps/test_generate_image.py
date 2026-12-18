"""Step-level tests for steps/generate/generate_image.py — FQ1.1 T10.

Covers the same invalid_api_key mapping as test_analyze_media.py for a
second Gemini-calling step, and confirms the openai provider path (whose
ConnectorError never carries reason="invalid_api_key") still falls through
to the generic api_error code unaffected.
"""
import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).parent.parent.parent
sys.path.insert(0, str(REPO_ROOT))

from connectors import ConnectorError
import connectors.gemini as gemini_mod
import connectors.openai as openai_mod
import connectors.kinovi as kinovi_mod

_STEP_PATH = REPO_ROOT / "steps" / "generate" / "generate_image.py"


@pytest.fixture
def step_module():
    """Import steps/generate/generate_image.py as a module (no subprocess)."""
    spec = importlib.util.spec_from_file_location("generate_image_step", _STEP_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestGenerateImageConnectorErrorMapping:
    def test_gemini_invalid_key_reason_maps_to_fail_code(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        def boom(**kwargs):
            raise ConnectorError(
                "Gemini image generation failed: Permission denied.",
                reason="invalid_api_key",
            )

        monkeypatch.setattr(gemini_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "gemini",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "invalid_api_key"
        assert "Connectors" in err["message"]

    def test_gemini_invalid_key_keeps_the_charge_the_connector_set(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        def boom(**kwargs):
            raise ConnectorError("denied", reason="invalid_api_key", charged=False)

        monkeypatch.setattr(gemini_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a cat",
                                          "--out", str(tmp_path / "out.png"), "--provider", "gemini"])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "invalid_api_key" and err["charged"] is False

    @pytest.mark.parametrize("provider,mod", [("gemini", gemini_mod), ("openai", openai_mod), ("kinovi", kinovi_mod)])
    def test_a_missing_key_is_known_not_charged(self, step_module, monkeypatch, capsys, tmp_path, provider, mod):
        from lib.credentials import MissingCredentialError

        def boom(**kwargs):
            raise MissingCredentialError("no key", provider, "api_key")

        monkeypatch.setattr(mod, "generate_image_result" if provider == "kinovi" else "generate_image", boom)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a cat",
                                          "--out", str(tmp_path / "out.png"), "--provider", provider])
        with pytest.raises(SystemExit):
            step_module.main()
        assert json.loads(capsys.readouterr().err)["charged"] is False

    def test_a_missing_reference_file_is_known_not_charged(self, step_module, monkeypatch, capsys, tmp_path):
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a cat", "--out", str(tmp_path / "o.png"),
                                          "--ref-image", str(tmp_path / "nope.png")])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "file_not_found" and err["charged"] is False

    def test_gemini_invalid_key_appends_google_detail(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        """`.google_detail` (set by `_wrap_sdk_error` — FQ1 #21) gets
        appended to the operator-facing message as "Google said: ..."."""
        def boom(**kwargs):
            err = ConnectorError(
                "Gemini image generation failed: Permission denied.",
                reason="invalid_api_key",
            )
            err.google_detail = "API key expired. Please renew the API key."
            raise err

        monkeypatch.setattr(gemini_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "gemini",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "invalid_api_key"
        assert "Google said: API key expired. Please renew the API key." in err["message"]

    def test_openai_provider_error_keeps_api_error_code(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        """openai's ConnectorError has no reason at all — must not be
        mistaken for a Gemini key rejection."""
        def boom(**kwargs):
            raise ConnectorError("OpenAI image generation failed: bad request")

        monkeypatch.setattr(openai_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "openai",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "api_error"
        assert "bad request" in err["message"]

    def test_openai_insufficient_credit_no_longer_swallowed_into_api_error(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        """PV29 T7 fix: the old code mapped every OpenAI reason but
        invalid_api_key straight to api_error, discarding insufficient_credit
        and model_retired. fail_for restores the real code."""
        def boom(**kwargs):
            raise ConnectorError("OpenAI image generation failed: exceeded quota",
                                  reason="insufficient_credit")

        monkeypatch.setattr(openai_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "openai",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "insufficient_credit"
        assert err["message"] == "OpenAI image generation failed: exceeded quota"

    def test_openai_model_retired_maps_through(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        def boom(**kwargs):
            raise ConnectorError("model retired", reason="model_retired")

        monkeypatch.setattr(openai_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "openai",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "model_retired"
        # "model retired" doesn't name OpenAI — fail_for prefixes it.
        assert err["message"] == "OpenAI: model retired"

    def test_gemini_insufficient_credit_no_longer_forced_to_api_error(
        self, step_module, monkeypatch, capsys, tmp_path
    ):
        """Gemini's own connector can raise reasons other than
        invalid_api_key too (e.g. a billing issue) — those must not be
        forced through the api_error fallback either."""
        def boom(**kwargs):
            raise ConnectorError("Gemini image generation failed: no credit",
                                  reason="insufficient_credit")

        monkeypatch.setattr(gemini_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", [
            "generate_image.py",
            "--prompt", "a cat",
            "--out", str(tmp_path / "out.png"),
            "--provider", "gemini",
        ])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "insufficient_credit"


class TestKinoviProvider:
    """§227: --provider kinovi routes to connectors.kinovi.generate_image."""

    def _run(self, step_module, monkeypatch, tmp_path, extra, credits=None):
        seen = {}

        def capture(**kw):
            seen.update(kw)
            return {"path": kw["out_path"], "creditsUsed": credits}
        monkeypatch.setattr(kinovi_mod, "generate_image_result", capture)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a fox",
                                          "--out", str(tmp_path / "fox.png"), "--provider", "kinovi", *extra])
        step_module.main()
        return seen

    def test_defaults_to_kinovis_default_image_model(self, step_module, monkeypatch, capsys, tmp_path):
        seen = self._run(step_module, monkeypatch, tmp_path, [])
        assert seen["model"] == kinovi_mod.DEFAULT_IMAGE_MODEL
        assert seen["resolution"] is None and seen["quality"] is None
        assert capsys.readouterr().out.strip() == str(tmp_path / "fox.png")

    def test_model_resolution_quality_and_aspect_pass_through(self, step_module, monkeypatch, tmp_path):
        seen = self._run(step_module, monkeypatch, tmp_path,
                         ["--model", "gpt-image-2", "--resolution", "2k", "--quality", "high", "--aspect-ratio", "9:16"])
        assert (seen["model"], seen["resolution"], seen["quality"], seen["aspect_ratio"]) == ("gpt-image-2", "2k", "high", "9:16")

    def test_size_is_ignored_with_a_warning(self, step_module, monkeypatch, capsys, tmp_path):
        self._run(step_module, monkeypatch, tmp_path, ["--size", "512x512"])
        assert "use --resolution" in capsys.readouterr().err

    def test_a_refusal_is_content_refused(self, step_module, monkeypatch, capsys, tmp_path):
        from connectors import CONTENT_REFUSED

        def boom(**kw):
            raise ConnectorError("Kinovi's content review refused the prompt", reason=CONTENT_REFUSED)
        monkeypatch.setattr(kinovi_mod, "generate_image_result", boom)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a fox",
                                          "--out", str(tmp_path / "fox.png"), "--provider", "kinovi"])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "content_refused"


    def test_credits_used_rides_in_the_result_with_the_path_unchanged(self, step_module, monkeypatch, capsys, tmp_path):
        self._run(step_module, monkeypatch, tmp_path, [], credits=12.5)
        out = json.loads(capsys.readouterr().out)
        assert out == {"path": str(tmp_path / "fox.png"), "type": "image", "creditsUsed": 12.5}

    def test_charged_false_reaches_the_failure_json(self, step_module, monkeypatch, capsys, tmp_path):
        def boom(**kw):
            raise ConnectorError("Kinovi: not enough credits.", reason="insufficient_credit", charged=False)
        monkeypatch.setattr(kinovi_mod, "generate_image_result", boom)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a fox",
                                          "--out", str(tmp_path / "fox.png"), "--provider", "kinovi"])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["charged"] is False and "creditsUsed" not in err

    def test_gemini_picture_refusals_are_content_refused(self, step_module, monkeypatch, capsys, tmp_path):
        def boom(**kw):
            raise ConnectorError("Gemini returned no image in response", reason="content_refused")
        monkeypatch.setattr(gemini_mod, "generate_image", boom)
        monkeypatch.setattr(sys, "argv", ["generate_image.py", "--prompt", "a fox", "--out", str(tmp_path / "f.png")])
        with pytest.raises(SystemExit):
            step_module.main()
        err = json.loads(capsys.readouterr().err)
        assert err["error"] == "content_refused" and "charged" not in err
