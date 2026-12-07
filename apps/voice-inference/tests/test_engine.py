"""ChatterboxEngine tests against fake chatterbox, perth and torch packages."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

from voice_inference.assemble import CROSSFADE_SECONDS
from voice_inference.config import Settings
from voice_inference.engine import (
    T3_MODEL_FILE,
    ChatterboxEngine,
    CloneRequest,
    EngineNotReadyError,
    cpu_limit,
)

from .conftest import FakeChatterboxTTS, write_model_files


@pytest.fixture
def model_settings(tmp_path: Path) -> Settings:
    settings = Settings.from_env({"MODEL_DIR": str(tmp_path / "models")})
    write_model_files(settings)
    return settings


def sample(tmp_path: Path) -> Path:
    path = tmp_path / "sample.wav"
    path.write_bytes(b"audio")
    return path


def loaded(settings: Settings) -> ChatterboxEngine:
    engine = ChatterboxEngine(settings)
    engine.load()
    return engine


def test_loads_multilingual_v3_from_local_files_on_cpu(model_settings, fake_chatterbox):
    engine = ChatterboxEngine(model_settings)
    assert not engine.ready

    engine.load()

    assert engine.ready
    [tts] = FakeChatterboxTTS.instances
    assert tts.ckpt_dir == model_settings.chatterbox_dir
    assert tts.device == "cpu"
    assert tts.t3_model == T3_MODEL_FILE == "t3_mtl23ls_v3.safetensors"


def test_load_fails_clearly_when_files_are_missing(tmp_path, fake_chatterbox):
    engine = ChatterboxEngine(Settings.from_env({"MODEL_DIR": str(tmp_path)}))
    with pytest.raises(FileNotFoundError, match="t3_mtl23ls_v3.safetensors"):
        engine.load()
    assert not engine.ready


def test_load_refuses_to_run_without_the_perth_watermark(
    model_settings, fake_chatterbox, monkeypatch
):
    original = FakeChatterboxTTS.__init__

    def without_watermark(self, *args, **kwargs):
        original(self, *args, **kwargs)
        self.watermarker = object()  # e.g. perth.DummyWatermarker

    monkeypatch.setattr(FakeChatterboxTTS, "__init__", without_watermark)

    engine = ChatterboxEngine(model_settings)
    with pytest.raises(RuntimeError, match="Perth watermarker"):
        engine.load()
    assert not engine.ready


def test_load_fails_when_perth_could_not_load_its_model(
    model_settings, fake_chatterbox, monkeypatch
):
    import sys

    monkeypatch.setattr(sys.modules["perth"], "PerthImplicitWatermarker", None)
    with pytest.raises(RuntimeError, match="Perth watermarker"):
        ChatterboxEngine(model_settings).load()


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("word2cj", {}, "Cangjie5_TC.json"),
        ("segmenter", None, "pkuseg"),
    ],
)
def test_load_fails_when_chinese_support_is_missing(
    model_settings, fake_chatterbox, monkeypatch, field, value, message
):
    original = FakeChatterboxTTS.__init__

    def without_chinese(self, *args, **kwargs):
        original(self, *args, **kwargs)
        setattr(self.tokenizer.cangjie_converter, field, value)

    monkeypatch.setattr(FakeChatterboxTTS, "__init__", without_chinese)
    with pytest.raises(RuntimeError, match=message):
        ChatterboxEngine(model_settings).load()


def test_clone_before_load_raises(model_settings, tmp_path):
    with pytest.raises(EngineNotReadyError):
        ChatterboxEngine(model_settings).clone(CloneRequest(sample_path=sample(tmp_path), text="hi"))


def test_clone_passes_the_reference_and_both_sliders(model_settings, fake_chatterbox, tmp_path):
    engine = loaded(model_settings)

    result = engine.clone(
        CloneRequest(
            sample_path=sample(tmp_path),
            text="Hello there.",
            language="zh",
            exaggeration=1.25,
            cfg_weight=0.0,
        )
    )

    tts = FakeChatterboxTTS.instances[0]
    # The clip conditions the model once, with the expressiveness setting.
    assert tts.conditionals == [(str(tmp_path / "sample.wav"), 1.25)]
    assert tts.calls == [
        {"text": "Hello there.", "language_id": "zh", "exaggeration": 1.25, "cfg_weight": 0.0}
    ]
    assert result.sample_rate == 24000
    assert result.audio.dtype == np.float32
    assert result.audio.shape == (4800,)


def test_defaults_are_english_and_half_strength(model_settings, fake_chatterbox, tmp_path):
    engine = loaded(model_settings)

    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="Hello."))

    call = FakeChatterboxTTS.instances[0].calls[0]
    assert call["language_id"] == "en"
    assert call["exaggeration"] == 0.5
    assert call["cfg_weight"] == 0.5


def test_long_text_is_generated_in_pieces_and_crossfaded(model_settings, fake_chatterbox, tmp_path):
    engine = loaded(replace(model_settings, chunk_max_chars=20))
    progress: list[tuple[int, int]] = []

    result = engine.clone(
        CloneRequest(
            sample_path=sample(tmp_path),
            text="The first sentence. The second one! A third?",
            progress=lambda done, total: progress.append((done, total)),
        )
    )

    tts = FakeChatterboxTTS.instances[0]
    assert [call["text"] for call in tts.calls] == [
        "The first sentence.",
        "The second one!",
        "A third?",
    ]
    # Conditioning happens once for the whole clone, not once per piece.
    assert len(tts.conditionals) == 1
    # Finished pieces only (#132): 0 before the first, n/n at the end.
    assert progress == [(0, 3), (1, 3), (2, 3), (3, 3)]
    fade = round(24000 * CROSSFADE_SECONDS)
    assert result.audio.shape == (3 * 4800 - 2 * fade,)


def test_a_sentence_cut_between_words_is_read_on_with_commas(
    model_settings, fake_chatterbox, tmp_path
):
    engine = loaded(replace(model_settings, chunk_max_chars=12))

    engine.clone(
        CloneRequest(sample_path=sample(tmp_path), text="one two three four five six seven.")
    )

    tts = FakeChatterboxTTS.instances[0]
    # Without the commas Chatterbox would add "." to each cut piece.
    assert [call["text"] for call in tts.calls] == [
        "one two,",
        "three four,",
        "five six,",
        "seven.",
    ]


def test_a_failing_progress_callback_stops_between_pieces(model_settings, fake_chatterbox, tmp_path):
    engine = loaded(replace(model_settings, chunk_max_chars=5))

    def cancel_after_first(done: int, _total: int) -> None:
        if done == 1:
            raise RuntimeError("job failed elsewhere")

    with pytest.raises(RuntimeError, match="failed elsewhere"):
        engine.clone(
            CloneRequest(
                sample_path=sample(tmp_path), text="One. Two. Three.", progress=cancel_after_first
            )
        )
    assert [call["text"] for call in FakeChatterboxTTS.instances[0].calls] == ["One."]
    # The lock is released, so the next clone runs.
    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="Again."))


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"language": "ja"}, "Unsupported language"),
        ({"language": "xx"}, "Unsupported language"),
        ({"exaggeration": 0.2}, "exaggeration"),
        ({"exaggeration": 2.5}, "exaggeration"),
        ({"cfg_weight": -0.1}, "cfg_weight"),
        ({"cfg_weight": 1.5}, "cfg_weight"),
    ],
)
def test_out_of_range_settings_are_refused_before_generating(
    model_settings, fake_chatterbox, tmp_path, changes, message
):
    engine = loaded(model_settings)
    request = replace(CloneRequest(sample_path=sample(tmp_path), text="Hello."), **changes)

    with pytest.raises(ValueError, match=message):
        engine.clone(request)
    assert FakeChatterboxTTS.instances[0].calls == []


def test_empty_text_is_refused(model_settings, fake_chatterbox, tmp_path):
    engine = loaded(model_settings)
    with pytest.raises(ValueError, match="empty"):
        engine.clone(CloneRequest(sample_path=sample(tmp_path), text="   "))


def test_keeps_request_text_out_of_stdout(model_settings, fake_chatterbox, tmp_path, capsys):
    engine = loaded(model_settings)
    capsys.readouterr()

    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="secret words"))

    output = capsys.readouterr()
    assert "secret words" not in output.out + output.err


def test_load_bounds_torch_threads(model_settings, fake_chatterbox, monkeypatch):
    monkeypatch.setenv("TORCH_NUM_THREADS", "3")
    loaded(model_settings)

    assert fake_chatterbox.threads == [3]


def test_loads_on_cuda_when_a_gpu_is_visible(model_settings, fake_chatterbox, monkeypatch):
    monkeypatch.setattr(fake_chatterbox.cuda, "is_available", lambda: True)
    loaded(replace(model_settings, device="cuda"))
    assert FakeChatterboxTTS.instances[0].device == "cuda"


def test_cuda_without_a_gpu_fails_instead_of_running_on_cpu(model_settings, fake_chatterbox):
    engine = ChatterboxEngine(replace(model_settings, device="cuda"))
    with pytest.raises(RuntimeError, match="no CUDA GPU is visible"):
        engine.load()
    assert not engine.ready
    assert FakeChatterboxTTS.instances == []


def test_unknown_device_is_refused(model_settings, fake_chatterbox):
    with pytest.raises(ValueError, match="VOICE_DEVICE"):
        ChatterboxEngine(replace(model_settings, device="mps")).load()


class TestCpuLimit:
    @pytest.fixture(autouse=True)
    def many_cores(self, monkeypatch):
        monkeypatch.delenv("TORCH_NUM_THREADS", raising=False)
        monkeypatch.setattr(os, "cpu_count", lambda: 14)

    def test_reads_cgroup_v2_quota(self, tmp_path):
        (tmp_path / "cpu.max").write_text("400000 100000\n")
        assert cpu_limit(tmp_path) == 4

    def test_unlimited_cgroup_v2_uses_core_count(self, tmp_path):
        (tmp_path / "cpu.max").write_text("max 100000\n")
        assert cpu_limit(tmp_path) == 14

    def test_reads_cgroup_v1_quota(self, tmp_path):
        (tmp_path / "cpu").mkdir()
        (tmp_path / "cpu" / "cpu.cfs_quota_us").write_text("200000\n")
        (tmp_path / "cpu" / "cpu.cfs_period_us").write_text("100000\n")
        assert cpu_limit(tmp_path) == 2

    def test_fractional_quota_rounds_to_at_least_one(self, tmp_path):
        (tmp_path / "cpu.max").write_text("25000 100000\n")
        assert cpu_limit(tmp_path) == 1

    def test_without_cgroup_files_uses_core_count(self, tmp_path):
        assert cpu_limit(tmp_path) == 14

    def test_environment_overrides(self, tmp_path, monkeypatch):
        (tmp_path / "cpu.max").write_text("400000 100000\n")
        monkeypatch.setenv("TORCH_NUM_THREADS", "6")
        assert cpu_limit(tmp_path) == 6
