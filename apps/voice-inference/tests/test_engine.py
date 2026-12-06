"""F5Engine tests against a fake f5_tts package."""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pytest

from voice_inference.config import Settings
from voice_inference.engine import (
    CloneRequest,
    EngineNotReadyError,
    F5Engine,
    cpu_limit,
    transcript_for_reference,
)

from .conftest import FakeF5TTS


@pytest.fixture
def model_settings(tmp_path: Path) -> Settings:
    settings = Settings.from_env({"MODEL_DIR": str(tmp_path)})
    settings.ckpt_file.parent.mkdir(parents=True)
    settings.ckpt_file.write_bytes(b"weights")
    settings.vocab_file.write_text("a\nb\n")
    settings.vocoder_dir.mkdir()
    return settings


def sample(tmp_path: Path) -> Path:
    path = tmp_path / "sample.wav"
    path.write_bytes(b"audio")
    return path


def test_loads_model_from_local_files_on_cpu(model_settings, fake_f5_tts, monkeypatch):
    monkeypatch.delenv("HF_HOME", raising=False)
    engine = F5Engine(model_settings)
    assert not engine.ready

    engine.load()

    assert engine.ready
    assert FakeF5TTS.instances[0].kwargs == {
        "model": "F5TTS_v1_Base",
        "ckpt_file": str(model_settings.ckpt_file),
        "vocab_file": str(model_settings.vocab_file),
        "vocoder_local_path": str(model_settings.vocoder_dir),
        "device": "cpu",
    }
    assert os.environ["HF_HOME"] == str(model_settings.hf_home)


def test_load_fails_clearly_when_files_are_missing(tmp_path, fake_f5_tts):
    engine = F5Engine(Settings.from_env({"MODEL_DIR": str(tmp_path)}))
    with pytest.raises(FileNotFoundError, match="model.safetensors"):
        engine.load()
    assert not engine.ready


def test_clone_before_load_raises(model_settings, tmp_path):
    with pytest.raises(EngineNotReadyError):
        F5Engine(model_settings).clone(CloneRequest(sample_path=sample(tmp_path), text="hi"))


def test_clone_passes_transcript_and_returns_audio(model_settings, fake_f5_tts, tmp_path):
    engine = F5Engine(model_settings)
    engine.load()

    result = engine.clone(
        CloneRequest(sample_path=sample(tmp_path), text="Hello", sample_transcript="My voice.", speed=0.9)
    )

    call = FakeF5TTS.instances[0].calls[0]
    assert call["ref_file"] == str(tmp_path / "sample.wav")
    assert call["ref_text"] == "My voice."
    assert call["gen_text"] == "Hello"
    assert call["speed"] == 0.9
    assert result.sample_rate == 24000
    assert result.audio.dtype == np.float32
    assert len(result.audio) == 4800


def test_transcript_is_dropped_when_duration_cannot_be_verified(tmp_path, monkeypatch):
    def fail_to_probe(_path):
        raise RuntimeError("unsupported audio format")

    monkeypatch.setattr("voice_inference.engine.sf.info", fail_to_probe)

    assert transcript_for_reference(sample(tmp_path), "User supplied") == ""


def test_missing_transcript_asks_f5_tts_to_transcribe(model_settings, fake_f5_tts, tmp_path):
    engine = F5Engine(model_settings)
    engine.load()

    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="Hello"))

    assert FakeF5TTS.instances[0].calls[0]["ref_text"] == ""


def test_prepare_reference_clips_audio_before_transcribing(model_settings, fake_f5_tts, tmp_path):
    engine = F5Engine(model_settings)
    engine.load()

    path, text = engine.prepare_reference(sample(tmp_path))

    clipped = tmp_path / "sample.clipped.wav"
    assert path == clipped
    assert text == "sample words."
    assert FakeF5TTS.instances[0].transcriptions == [(str(clipped), None)]

    # The clipped path and its matching transcript are what inference receives.
    engine.clone(CloneRequest(sample_path=path, text="Hello", sample_transcript=text))
    call = FakeF5TTS.instances[0].calls[0]
    assert call["ref_file"] == str(clipped)
    assert call["ref_text"] == text


def test_prepare_reference_uses_supplied_text_without_transcribing(
    model_settings, fake_f5_tts, tmp_path
):
    engine = F5Engine(model_settings)
    engine.load()

    path, text = engine.prepare_reference(sample(tmp_path), "User supplied", "en")

    assert path == tmp_path / "sample.clipped.wav"
    assert text == "User supplied."
    assert FakeF5TTS.instances[0].transcriptions == []


def test_language_transcribes_the_clip_only_once(model_settings, fake_f5_tts, tmp_path):
    engine = F5Engine(model_settings)
    engine.load()

    path, text = engine.prepare_reference(sample(tmp_path), "", "en")

    assert path == tmp_path / "sample.clipped.wav"
    assert text == "sample words."
    assert FakeF5TTS.instances[0].transcriptions == [
        (str(tmp_path / "sample.clipped.wav"), "en")
    ]


def test_clears_f5_tts_reference_caches_after_each_clone(model_settings, fake_f5_tts, tmp_path):
    engine = F5Engine(model_settings)
    engine.load()

    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="Hello"))

    assert fake_f5_tts._ref_audio_cache == {}
    assert fake_f5_tts._ref_text_cache == {}
    assert not (tmp_path / "sample.processed.wav").exists()


def test_clears_caches_even_when_inference_fails(model_settings, fake_f5_tts, tmp_path, monkeypatch):
    engine = F5Engine(model_settings)
    engine.load()
    fake_f5_tts._ref_text_cache["stale"] = "text"
    monkeypatch.setattr(FakeF5TTS, "infer", lambda self, **kwargs: (_ for _ in ()).throw(RuntimeError("boom")))

    with pytest.raises(RuntimeError, match="boom"):
        engine.clone(CloneRequest(sample_path=sample(tmp_path), text="Hello"))

    assert fake_f5_tts._ref_text_cache == {}


def test_load_bounds_torch_and_f5_tts_chunk_threads(model_settings, fake_f5_tts, monkeypatch):
    monkeypatch.setenv("TORCH_NUM_THREADS", "3")
    F5Engine(model_settings).load()

    assert fake_f5_tts.torch.threads == [3]
    pool = fake_f5_tts.ThreadPoolExecutor()
    assert isinstance(pool, ThreadPoolExecutor)
    # One chunk at a time: each chunk already uses PyTorch's thread pool.
    assert pool._max_workers == 1
    pool.shutdown()


def test_chunk_pool_drops_unstarted_chunks_when_the_job_is_cancelled():
    """#132: stopping between chunks must not run the queued chunks anyway."""
    import threading

    from voice_inference.engine import SerialChunkPool

    started: list[int] = []
    gate = threading.Event()

    def chunk(index: int) -> int:
        started.append(index)
        if index > 0:
            # Later chunks are slow, so they are still queued at the cancel.
            gate.wait(timeout=5)
        return index

    timer = threading.Timer(0.2, gate.set)
    with pytest.raises(RuntimeError, match="cancelled"):
        with SerialChunkPool() as pool:
            futures = [pool.submit(chunk, index) for index in range(4)]
            futures[0].result()
            timer.start()
            raise RuntimeError("cancelled between chunks")
    timer.join()

    # The chunk that was running finishes; the queued ones never start.
    assert started[0] == 0
    assert len(started) <= 2
    assert all(future.done() for future in futures)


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


def test_keeps_f5_tts_output_with_request_text_out_of_stdout(model_settings, fake_f5_tts, tmp_path, capsys):
    engine = F5Engine(model_settings)
    engine.load()
    capsys.readouterr()

    engine.clone(CloneRequest(sample_path=sample(tmp_path), text="secret words", sample_transcript="my voice"))

    output = capsys.readouterr()
    assert "secret words" not in output.out + output.err
    assert "my voice" not in output.out + output.err


def _cuda(fake_f5_tts, available: bool) -> None:
    import types

    torch = fake_f5_tts.torch
    torch.cuda = types.SimpleNamespace(
        is_available=lambda: available, get_device_name=lambda _index: "NVIDIA L4"
    )


def test_loads_on_cuda_when_a_gpu_is_visible(model_settings, fake_f5_tts):
    from dataclasses import replace

    _cuda(fake_f5_tts, True)
    engine = F5Engine(replace(model_settings, device="cuda"))
    engine.load()
    assert FakeF5TTS.instances[0].kwargs["device"] == "cuda"


def test_cuda_without_a_gpu_fails_instead_of_running_on_cpu(model_settings, fake_f5_tts):
    from dataclasses import replace

    _cuda(fake_f5_tts, False)
    engine = F5Engine(replace(model_settings, device="cuda"))
    with pytest.raises(RuntimeError, match="no CUDA GPU is visible"):
        engine.load()
    assert not engine.ready
    assert FakeF5TTS.instances == []


class TestProgressHook:
    """#132: progress counts finished chunks, so a 1-chunk clone isn't at 90%."""

    @staticmethod
    def run(chunks: int) -> list[tuple[str, int, int]]:
        """Iterate like F5-TTS: take a chunk's future, then wait for its result."""
        from voice_inference.engine import ProgressHook

        log: list[tuple[str, int, int]] = []
        hook = ProgressHook(lambda done, total: log.append(("progress", done, total)))
        for index in hook.tqdm(list(range(chunks))):
            log.append(("result", index, -1))
        return log

    def test_one_chunk_reports_zero_until_its_result_is_taken(self):
        assert self.run(1) == [
            ("progress", 0, 1),
            ("result", 0, -1),
            ("progress", 1, 1),
        ]

    def test_many_chunks_report_only_finished_ones(self):
        assert self.run(3) == [
            ("progress", 0, 3),
            ("result", 0, -1),
            ("progress", 1, 3),
            ("result", 1, -1),
            ("progress", 2, 3),
            ("result", 2, -1),
            ("progress", 3, 3),
        ]

    def test_a_cancel_before_a_chunk_stops_the_iteration(self):
        from voice_inference.engine import ProgressHook

        taken: list[int] = []

        def callback(done: int, total: int) -> None:
            if done == 1:
                raise RuntimeError("job failed elsewhere")

        with pytest.raises(RuntimeError, match="failed elsewhere"):
            for index in ProgressHook(callback).tqdm(list(range(3))):
                taken.append(index)
        assert taken == [0]
