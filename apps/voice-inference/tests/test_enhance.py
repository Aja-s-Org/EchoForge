"""Voice enhancement (#162): chunking, the job kind and the HTTP endpoint, with a fake model."""

from __future__ import annotations

import io
import subprocess
import sys
import types
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from voice_inference import enhance as enh
from voice_inference.app import create_app
from voice_inference.config import Settings
from voice_inference.enhance import (
    Chunk,
    ChunkSettings,
    DeepFilterNetDenoiser,
    RecordingTooLongError,
    clean_sample_file,
    duration_limit_seconds,
    enhance_audio,
    overlap_add,
    plan_chunks,
)
from voice_inference.job_schema import validate_event, validate_job
from voice_inference.worker import CLONE_SKIPPED_MODEL_DIRS, prepare_enhancer, run_job

from .conftest import FakeEngine, FakePublisher, FakeSampleStorage, FakeStore

RATE = 48_000
JOB_ID = "e" * 32


def tone(seconds: float, rate: int = RATE, channels: int = 1) -> np.ndarray:
    t = np.arange(int(seconds * rate)) / rate
    mono = (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    return mono if channels == 1 else np.stack([mono] * channels, axis=1)


def wav(audio: np.ndarray, rate: int = RATE) -> bytes:
    buffer = io.BytesIO()
    sf.write(buffer, audio, rate, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


class FakeDenoiser:
    """Halves the signal; records the chunk lengths it saw."""

    sample_rate = RATE

    def __init__(self) -> None:
        self.loaded = False
        self.chunks: list[int] = []

    def load(self) -> None:
        self.loaded = True

    def process(self, audio: np.ndarray) -> np.ndarray:
        assert self.loaded
        self.chunks.append(len(audio))
        return audio * 0.5


class TestChunking:
    def test_short_recordings_are_one_chunk(self) -> None:
        assert plan_chunks(10 * RATE, RATE) == [Chunk(0, 10 * RATE, 0, 0)]
        assert plan_chunks(0, RATE) == []

    def test_chunks_cover_the_recording_with_warmup_and_crossfade(self) -> None:
        settings = ChunkSettings(chunk_seconds=10, warmup_seconds=2, crossfade_seconds=0.5)
        length = 35 * RATE
        chunks = plan_chunks(length, RATE, settings)
        step, warmup, fade = 10 * RATE, 2 * RATE, RATE // 2
        assert chunks[0] == Chunk(0, step + fade, 0, 0)
        assert chunks[1] == Chunk(step - warmup, 2 * step + fade, step, fade)
        assert chunks[-1].end == length
        # Every sample is kept by some chunk, in order.
        assert [c.keep_from for c in chunks] == [0, step, 2 * step, 3 * step]
        assert all(c.end - c.start <= step + fade + warmup for c in chunks)

    def test_overlap_add_of_the_identity_is_the_identity(self) -> None:
        audio = np.random.default_rng(1).standard_normal(25 * RATE).astype(np.float32)
        chunks = plan_chunks(len(audio), RATE, ChunkSettings(5, 1, 0.5))
        progress: list[tuple[int, int]] = []
        out = overlap_add(audio, lambda x: x.copy(), chunks, lambda i, n: progress.append((i, n)))
        np.testing.assert_allclose(out, audio, atol=1e-6)
        assert progress == [(i, len(chunks)) for i in range(len(chunks) + 1)]

    def test_overlap_add_crossfades_between_chunks(self) -> None:
        audio = np.ones(12 * RATE, dtype=np.float32)
        chunks = plan_chunks(len(audio), RATE, ChunkSettings(5, 1, 0.5))
        outputs = iter([0.0, 1.0, 1.0])
        out = overlap_add(audio, lambda x: np.full_like(x, next(outputs)), chunks)
        second = chunks[1]
        fade = out[second.keep_from : second.keep_from + second.fade]
        assert fade[0] == pytest.approx(0.0)
        assert np.all(np.diff(fade) > 0)
        assert out[second.keep_from + second.fade] == 1.0

    def test_a_chunk_of_the_wrong_length_is_an_error(self) -> None:
        with pytest.raises(RuntimeError, match="samples for a chunk"):
            overlap_add(np.ones(100, dtype=np.float32), lambda x: x[:-1], [Chunk(0, 100, 0, 0)])


class TestEnhanceAudio:
    def test_mixes_to_mono_resamples_and_reports_the_input_length(self) -> None:
        calls: list[tuple[int, int]] = []

        def resampler(audio: np.ndarray, src: int, dst: int) -> np.ndarray:
            calls.append((src, dst))
            return np.interp(
                np.linspace(0, len(audio), int(len(audio) * dst / src), endpoint=False),
                np.arange(len(audio)),
                audio,
            ).astype(np.float32)

        denoiser = FakeDenoiser()
        denoiser.load()
        result = enhance_audio(
            tone(2.0, 16_000, channels=2), 16_000, denoiser, output_sample_rate=24_000, resampler=resampler
        )
        assert calls == [(16_000, RATE), (RATE, 24_000)]
        assert result.sample_rate == 24_000
        assert result.input_duration_ms == 2000
        assert result.audio.ndim == 1
        assert len(result.audio) == 48_000

    def test_clips_to_the_wav_range(self) -> None:
        class Loud(FakeDenoiser):
            def process(self, audio: np.ndarray) -> np.ndarray:
                return audio * 10

        denoiser = Loud()
        result = enhance_audio(tone(1.0), RATE, denoiser)
        assert float(np.abs(result.audio).max()) <= 1.0

    def test_refuses_a_recording_longer_than_allowed_before_any_work(self) -> None:
        denoiser = FakeDenoiser()
        with pytest.raises(RecordingTooLongError, match="more than the 5.0 s"):
            enhance_audio(tone(6.0), RATE, denoiser, max_duration_seconds=5.0)
        assert denoiser.chunks == []

    def test_refuses_empty_audio_and_odd_output_rates(self) -> None:
        with pytest.raises(ValueError, match="no audio"):
            enhance_audio(np.zeros(0, dtype=np.float32), RATE, FakeDenoiser())
        with pytest.raises(ValueError, match="output sample rate"):
            enhance_audio(tone(1.0), RATE, FakeDenoiser(), output_sample_rate=8_000)

    def test_duration_limit_allows_a_little_slack(self) -> None:
        assert duration_limit_seconds(100) == pytest.approx(106)


class TestSampleCleanup:
    def test_cleans_only_the_first_ten_seconds_and_normalises(self, tmp_path: Path) -> None:
        source = tmp_path / "long.wav"
        sf.write(source, tone(12.0), RATE, subtype="PCM_16")
        denoiser = FakeDenoiser()
        denoiser.load()

        result = clean_sample_file(source, denoiser)

        assert result.input_duration_ms == 10_000
        assert result.sample_rate == RATE
        assert denoiser.chunks == [10 * RATE]
        assert len(result.audio) == 10 * RATE
        assert float(np.sqrt(np.mean(np.square(result.audio)))) == pytest.approx(0.1, abs=1e-3)

    def test_trims_leading_and_trailing_quiet_frames_with_numpy(self) -> None:
        audio = np.concatenate(
            [
                np.zeros(RATE, dtype=np.float32),
                tone(2.0),
                np.zeros(RATE, dtype=np.float32),
            ]
        )

        trimmed = enh.trim_and_normalize(audio)

        assert 1.8 * RATE < len(trimmed) < 2.2 * RATE
        assert float(np.sqrt(np.mean(np.square(trimmed)))) == pytest.approx(0.1, abs=1e-3)


class TestDeepFilterNetDenoiser:
    def test_load_needs_the_staged_files(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError, match="config.ini"):
            DeepFilterNetDenoiser(tmp_path).load()

    def test_rejects_an_unknown_device(self, tmp_path: Path) -> None:
        for relative in enh.DEEPFILTERNET_FILES:
            (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
            (tmp_path / relative).write_bytes(b"x")
        with pytest.raises(ValueError, match="VOICE_DEVICE"):
            DeepFilterNetDenoiser(tmp_path, device="tpu").load()

    def test_initialises_without_git_on_the_path(self, tmp_path: Path) -> None:
        # DeepFilterNet's logger runs `git` at most log levels; the worker
        # image has no git. Run the loader in a fresh interpreter (the logger
        # only initialises once per process) with an empty PATH.
        pytest.importorskip("df.enhance", exc_type=ImportError)
        empty = tmp_path / "bin"
        empty.mkdir()
        src = Path(enh.__file__).resolve().parents[1]
        result = subprocess.run(
            [
                sys.executable,
                "-W",
                "ignore",
                "-c",
                "from voice_inference.enhance import check_deepfilternet_init; check_deepfilternet_init()",
            ],
            env={"PATH": str(empty), "PYTHONPATH": str(src), "HOME": str(tmp_path)},
            capture_output=True,
            text=True,
            timeout=300,
        )
        assert result.returncode == 0, result.stderr

    def test_asks_deepfilternet_for_no_logging(self, monkeypatch, tmp_path: Path) -> None:
        # The same guard where DeepFilterNet is not installed: any log level
        # but NONE makes init_df call git.
        calls: list[dict[str, Any]] = []
        fake_enhance = types.ModuleType("df.enhance")

        def init_df(model_dir: str, **kwargs: Any) -> tuple[Any, Any, str]:
            calls.append({"model_dir": model_dir, **kwargs})
            return object(), object(), ""

        fake_enhance.init_df = init_df  # type: ignore[attr-defined]
        monkeypatch.setitem(sys.modules, "df", types.ModuleType("df"))
        monkeypatch.setitem(sys.modules, "df.enhance", fake_enhance)

        enh.init_deepfilternet(tmp_path)
        enh.check_deepfilternet_init()

        assert [c["log_level"] for c in calls] == ["NONE", "NONE"]
        assert [c["epoch"] for c in calls] == ["best", "none"]
        assert calls[0]["model_dir"] == str(tmp_path)


class TestMelBandRoformer:
    """remove_music (#169): the model's own segmenting, with a stand-in for the model."""

    def test_segments_reach_the_end_half_a_segment_apart(self) -> None:
        assert enh.segment_starts(10, 8, 4) == [0, 4]
        assert enh.segment_starts(8, 8, 4) == [0]
        assert enh.segment_starts(3, 8, 4) == [0]
        assert enh.segment_starts(17, 8, 4) == [0, 4, 8, 12]

    def test_windows_fade_except_at_the_chunk_edges(self) -> None:
        window = enh.segment_window(100, 10, first=False, last=False)
        assert window[0] == 0.0 and window[-1] == 0.0 and window[50] == 1.0
        edge = enh.segment_window(100, 10, first=True, last=True)
        assert np.all(edge == 1.0)

    @pytest.mark.parametrize("length", [5, 80, 100, 137, 1000])
    def test_blending_the_identity_is_the_identity(self, length: int) -> None:
        audio = np.random.default_rng(length).standard_normal(length).astype(np.float32)
        seen: list[int] = []

        def run(piece: np.ndarray) -> np.ndarray:
            seen.append(len(piece))
            return piece.copy()

        out = enh.separate_segments(audio, run, segment=100, step=50)
        np.testing.assert_allclose(out, audio, atol=1e-5)
        # The model always sees whole segments; short ones are padded.
        assert set(seen) == {100}

    @pytest.mark.parametrize("length", [100, 190, 1000, 1234])
    def test_the_default_spacing_crossfades_only_over_the_fades(self, length: int) -> None:
        # The worker's spacing: each segment starts where the last one fades out.
        audio = np.random.default_rng(length).standard_normal(length).astype(np.float32)
        out = enh.separate_segments(audio, lambda p: p.copy(), segment=100, step=90)
        np.testing.assert_allclose(out, audio, atol=1e-5)
        assert enh.MELBAND_ROFORMER_STEP == 352_800 - 35_280

    def test_overlapping_segments_are_averaged(self) -> None:
        outputs = iter([0.0, 1.0, 1.0])
        out = enh.separate_segments(
            np.ones(200, dtype=np.float32), lambda p: np.full_like(p, next(outputs)), segment=100, step=50
        )
        # Only the first segment covers the start; from 50 the second takes over gradually.
        assert out[0] == 0.0 and out[-1] == 1.0
        assert np.all(np.diff(out) >= -1e-6)

    def test_create_denoiser_picks_the_model_for_the_mode(self, tmp_path: Path) -> None:
        separator = enh.create_denoiser(tmp_path, mode="remove_music")
        assert isinstance(separator, enh.MelBandRoformerSeparator)
        assert separator.sample_rate == 44_100
        assert isinstance(enh.create_denoiser(tmp_path), DeepFilterNetDenoiser)
        restorer = enh.create_denoiser(tmp_path, mode="restore")
        assert isinstance(restorer, enh.ResembleEnhanceRestorer)
        assert restorer.sample_rate == 44_100

    def test_load_needs_the_staged_checkpoint(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError, match="MelBandRoformer.ckpt"):
            enh.create_denoiser(tmp_path, mode="remove_music").load()

    def test_rejects_an_unknown_device(self, tmp_path: Path) -> None:
        (tmp_path / "melbandroformer").mkdir()
        (tmp_path / "melbandroformer" / "MelBandRoformer.ckpt").write_bytes(b"x")
        with pytest.raises(ValueError, match="VOICE_DEVICE"):
            enh.create_denoiser(tmp_path, device="tpu", mode="remove_music").load()

    def test_process_needs_a_loaded_model(self, tmp_path: Path) -> None:
        with pytest.raises(RuntimeError, match="not loaded"):
            enh.MelBandRoformerSeparator(tmp_path).process(np.zeros(10, dtype=np.float32))

    def test_restore_requires_its_staged_files(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError, match="hparams.yaml"):
            enh.create_denoiser(tmp_path, mode="restore").load()

    def test_restore_chunks_match_the_upstream_30s_window(self) -> None:
        assert enh.chunking_for_mode("restore") == enh.ChunkSettings(
            chunk_seconds=29.0, warmup_seconds=0.0, crossfade_seconds=1.0
        )

    def test_restore_process_requires_a_loaded_model(self, tmp_path: Path) -> None:
        with pytest.raises(RuntimeError, match="Resemble Enhance is not loaded"):
            enh.ResembleEnhanceRestorer(tmp_path).process(np.zeros(10, dtype=np.float32))


class TestEnhanceFile:
    def test_decodes_multichannel_audio_to_mono(self, tmp_path: Path) -> None:
        path = tmp_path / "stereo.wav"
        path.write_bytes(wav(tone(1.0, channels=2)))
        audio, rate = enh.read_audio(path)
        assert audio.ndim == 1 and rate == RATE and len(audio) == RATE

        denoiser = FakeDenoiser()
        denoiser.load()
        result = enh.enhance_file(path, denoiser)
        assert result.audio.ndim == 1 and result.input_duration_ms == 1000

    def test_the_fallback_decoder_stops_after_the_limit(self, tmp_path: Path, monkeypatch) -> None:
        # When soundfile cannot read the header, librosa decodes only a second
        # past the limit, which is enough to refuse the recording. librosa
        # is only in the worker image, so it is faked here.
        librosa = types.ModuleType("librosa")
        monkeypatch.setitem(sys.modules, "librosa", librosa)

        def unreadable(*_: Any, **__: Any) -> None:
            raise RuntimeError("unknown format")

        loads: list[dict[str, Any]] = []

        def fake_load(path: str, **kwargs: Any) -> tuple[np.ndarray, int]:
            loads.append(kwargs)
            return tone(kwargs["duration"] or 60.0), RATE

        monkeypatch.setattr(sf, "read", unreadable)
        monkeypatch.setattr(sf, "info", unreadable)
        librosa.load = fake_load  # type: ignore[attr-defined]
        path = tmp_path / "long.webm"
        path.write_bytes(b"not audio")

        with pytest.raises(RecordingTooLongError):
            enh.enhance_file(path, FakeDenoiser(), max_duration_seconds=5.0)
        assert loads == [{"sr": None, "mono": True, "duration": 6.0}]


def enhance_job(store: FakeStore, **enhancement: Any) -> dict[str, Any]:
    return store.create(
        {
            "id": JOB_ID,
            "kind": "enhance",
            "voiceSampleFile": "uploads/noisy.wav",
            "enhancement": {
                "mode": "denoise",
                "durationSeconds": 3.0,
                "creditRate": 1,
                "sampleRate": RATE,
                "outputFormat": "wav",
                **enhancement,
            },
            "status": "queued",
        }
    )


def run_enhancement(store: FakeStore, publisher: FakePublisher, samples: FakeSampleStorage, settings: Settings, denoiser):
    def must_not_load_chatterbox() -> Any:
        raise AssertionError("an enhancement job must not load Chatterbox")

    return run_job(
        JOB_ID,
        "exec-1",
        store,
        publisher,
        samples,
        must_not_load_chatterbox,
        settings,
        heartbeat_interval_seconds=30.0,
        progress_interval_seconds=0.0,
        publish_attempts=1,
        retry_delay_seconds=0.0,
        enhancer_factory=lambda mode: (denoiser.load(), denoiser)[1],
    )


@pytest.fixture
def job_settings(tmp_path: Path) -> Settings:
    return Settings.from_env({"MODEL_DIR": str(tmp_path / "models"), "VOICE_SAMPLE_MAX_BYTES": "5000000"})


class TestEnhancementJob:
    def test_enhances_uploads_and_reports_the_input_length(self, job_settings: Settings) -> None:
        settings = job_settings
        store, publisher = FakeStore(), FakePublisher()
        samples = FakeSampleStorage(wav(tone(3.0)))
        validate_job(enhance_job(store))
        denoiser = FakeDenoiser()

        assert run_enhancement(store, publisher, samples, settings, denoiser) == 0

        types = [event["type"] for event in publisher.events]
        assert types[0] == "running"
        assert types[-2:] == ["uploading", "completed"]
        assert "generating" in types
        for event in publisher.events:
            validate_event(event)
        completed = publisher.events[-1]
        assert completed["outputFile"].startswith(f"voice_results/{JOB_ID}-")
        assert completed["durationMs"] == 3000
        [(key, data, content_type)] = samples.uploads
        assert key == completed["outputFile"] and content_type == "audio/wav"
        audio, rate = sf.read(io.BytesIO(data), dtype="float32")
        assert rate == RATE and len(audio) == 3 * RATE
        assert float(np.abs(audio).max()) == pytest.approx(0.15, abs=0.01)

    def test_fails_a_recording_much_longer_than_declared(self, job_settings: Settings) -> None:
        settings = job_settings
        store, publisher = FakeStore(), FakePublisher()
        samples = FakeSampleStorage(wav(tone(10.0)))
        enhance_job(store, durationSeconds=3.0)

        assert run_enhancement(store, publisher, samples, settings, FakeDenoiser()) == 1

        failed = publisher.events[-1]
        assert failed["type"] == "failed"
        assert "RecordingTooLongError" in failed["error"]
        assert samples.uploads == []

    def test_fails_when_the_model_cannot_load(self, settings: Settings) -> None:
        store, publisher = FakeStore(), FakePublisher()
        enhance_job(store)

        class Missing(FakeDenoiser):
            def load(self) -> None:
                raise FileNotFoundError("Model file missing: deepfilternet/DeepFilterNet3/config.ini")

        assert run_enhancement(store, publisher, FakeSampleStorage(wav(tone(1.0))), settings, Missing()) == 1
        assert publisher.events[-1]["type"] == "failed"
        assert "config.ini" in publisher.events[-1]["error"]

    def test_clone_jobs_skip_enhancement_only_models(self) -> None:
        # Clone jobs still need deepfilternet/ for sample cleanup.
        assert CLONE_SKIPPED_MODEL_DIRS == {"melbandroformer", "mossformer2_se", "resemble_enhance"}

    def test_prepare_enhancer_copies_only_the_enhancement_model(self, tmp_path: Path, monkeypatch) -> None:
        settings = Settings.from_env({"MODEL_DIR": str(tmp_path), "MODEL_BUCKET": "s3://bucket/models/v2/"})
        calls: list[tuple[str, Path]] = []
        created: list[tuple[str, FakeDenoiser]] = []

        modes: list[str] = []

        def fake_create(
            model_dir: Path, device: str = "cpu", threads: int | None = None, mode: str = "denoise"
        ) -> FakeDenoiser:
            assert model_dir == tmp_path and device == "cpu" and threads
            modes.append(mode)
            denoiser = FakeDenoiser()
            created.append((mode, denoiser))
            return denoiser

        monkeypatch.setattr("voice_inference.worker.create_denoiser", fake_create)
        denoiser = prepare_enhancer(settings, "denoise", sync=lambda uri, dest: calls.append((uri, dest)) or 1)

        assert calls == [("s3://bucket/models/v2/deepfilternet", tmp_path / "deepfilternet")]
        assert denoiser is created[0][1] and created[0][0] == "denoise" and created[0][1].loaded

        calls.clear()
        created.clear()
        denoiser2 = prepare_enhancer(settings, "strong_denoise", sync=lambda uri, dest: calls.append((uri, dest)) or 1)
        assert calls == [("s3://bucket/models/v2/mossformer2_se", tmp_path / "mossformer2_se")]
        assert denoiser2 is created[0][1] and created[0][0] == "strong_denoise" and created[0][1].loaded
        assert modes == ["denoise", "strong_denoise"]

        with pytest.raises(ValueError, match="Unknown enhancement mode"):
            prepare_enhancer(settings, "bad_mode", sync=lambda *_: 0)

        # remove_music (#169) copies only its own 913 MB directory.
        calls.clear()
        prepare_enhancer(settings, "remove_music", sync=lambda uri, dest: calls.append((uri, dest)) or 1)
        assert calls == [("s3://bucket/models/v2/melbandroformer", tmp_path / "melbandroformer")]
        assert modes == ["denoise", "strong_denoise", "remove_music"]

        calls.clear()
        prepare_enhancer(settings, "restore", sync=lambda uri, dest: calls.append((uri, dest)) or 1)
        assert calls == [("s3://bucket/models/v2/resemble_enhance", tmp_path / "resemble_enhance")]
        assert modes == ["denoise", "strong_denoise", "remove_music", "restore"]

    def test_runs_a_remove_music_job(self, job_settings: Settings) -> None:
        store, publisher = FakeStore(), FakePublisher()
        samples = FakeSampleStorage(wav(tone(2.0)))
        enhance_job(store, mode="remove_music")
        seen: list[str] = []
        denoiser = FakeDenoiser()
        denoiser.load()

        result = run_job(
            JOB_ID,
            "exec-1",
            store,
            publisher,
            samples,
            lambda: FakeEngine(),
            job_settings,
            heartbeat_interval_seconds=30.0,
            progress_interval_seconds=0.0,
            publish_attempts=1,
            retry_delay_seconds=0.0,
            enhancer_factory=lambda mode: seen.append(mode) or denoiser,
        )

        assert result == 0, publisher.events[-1]
        assert seen == ["remove_music"]
        assert publisher.events[-1]["type"] == "completed"
        assert len(samples.uploads) == 1


class TestEnhanceEndpoint:
    def client(self, settings: Settings, denoiser: FakeDenoiser) -> TestClient:
        app = create_app(
            settings,
            FakeEngine(),
            sync=lambda *_: 0,
            load_in_background=False,
            denoiser_factory=lambda mode: denoiser,
        )
        return TestClient(app)

    def test_returns_the_enhanced_wav_and_the_input_length(self, settings: Settings) -> None:
        denoiser = FakeDenoiser()
        with self.client(settings, denoiser) as client:
            response = client.post(
                "/v1/enhance",
                data={"mode": "denoise", "sample_rate": "48000", "max_duration_seconds": "5"},
                files={"audio": ("noisy.wav", wav(tone(1.5)), "audio/wav")},
            )
            # The model loads once, on first use.
            again = client.post("/v1/enhance", files={"audio": ("noisy.wav", wav(tone(0.5)), "audio/wav")})

        assert response.status_code == 200, response.text
        assert response.headers["x-sample-rate"] == "48000"
        assert response.headers["x-input-duration-ms"] == "1500"
        audio, rate = sf.read(io.BytesIO(response.content))
        assert rate == RATE and len(audio) == int(1.5 * RATE)
        assert again.status_code == 200
        assert denoiser.loaded

    def test_runs_the_clone_sample_cleanup_preset(self, settings: Settings) -> None:
        denoiser = FakeDenoiser()
        settings = replace(settings, max_sample_bytes=2_000_000)
        with self.client(settings, denoiser) as client:
            response = client.post(
                "/v1/enhance",
                data={
                    "mode": "denoise",
                    "sample_cleanup": "true",
                },
                files={"audio": ("sample.wav", wav(tone(14.0)), "audio/wav")},
            )

        assert response.status_code == 200, response.text
        assert response.headers["x-input-duration-ms"] == "10000"
        audio, rate = sf.read(io.BytesIO(response.content), dtype="float32")
        assert rate == RATE and len(audio) == 10 * RATE
        assert float(np.sqrt(np.mean(np.square(audio)))) == pytest.approx(0.1, abs=1e-3)
        assert denoiser.chunks == [10 * RATE]

    @pytest.mark.parametrize(
        ("form", "detail"),
        [
            ({"mode": "not_a_mode"}, "mode must be one of"),
            ({"sample_rate": "8000"}, "sample_rate must be one of"),
            ({"max_duration_seconds": "1"}, "more than the 1.0 s"),
        ],
    )
    def test_refuses_bad_requests(self, settings: Settings, form: dict[str, str], detail: str) -> None:
        with self.client(settings, FakeDenoiser()) as client:
            response = client.post(
                "/v1/enhance", data=form, files={"audio": ("noisy.wav", wav(tone(1.5)), "audio/wav")}
            )
        assert response.status_code == 400
        assert detail in response.json()["detail"]

    def test_refuses_an_oversized_upload(self, settings: Settings) -> None:
        with self.client(settings, FakeDenoiser()) as client:
            response = client.post(
                "/v1/enhance", files={"audio": ("noisy.wav", b"0" * (settings.max_sample_bytes + 1), "audio/wav")}
            )
        assert response.status_code == 413

    def test_accepts_strong_denoise_mode(self, settings: Settings) -> None:
        denoiser = FakeDenoiser()
        with self.client(settings, denoiser) as client:
            response = client.post(
                "/v1/enhance",
                data={"mode": "strong_denoise", "sample_rate": "48000"},
                files={"audio": ("noisy.wav", wav(tone(0.5)), "audio/wav")},
            )
        assert response.status_code == 200, response.text
        assert response.headers["x-sample-rate"] == "48000"
        assert denoiser.loaded

    def test_accepts_restore_mode(self, settings: Settings) -> None:
        denoiser = FakeDenoiser()
        with self.client(settings, denoiser) as client:
            response = client.post(
                "/v1/enhance",
                data={"mode": "restore", "sample_rate": "48000"},
                files={"audio": ("degraded.wav", wav(tone(0.5)), "audio/wav")},
            )
        assert response.status_code == 200, response.text
        assert response.headers["x-sample-rate"] == "48000"

    def test_reports_a_model_that_cannot_load(self, settings: Settings) -> None:
        class Broken(FakeDenoiser):
            def load(self) -> None:
                raise FileNotFoundError("Model file missing")

        with self.client(settings, Broken()) as client:
            response = client.post("/v1/enhance", files={"audio": ("noisy.wav", wav(tone(0.5)), "audio/wav")})
        assert response.status_code == 500
        assert "could not be loaded" in response.json()["detail"]
