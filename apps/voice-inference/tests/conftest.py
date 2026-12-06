"""Shared fixtures. F5-TTS is never imported for real: the HTTP tests use a
fake engine, and the engine tests install a fake f5_tts package."""

from __future__ import annotations

import copy
import io
import sys
import threading
import types
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from voice_inference.config import Settings
from voice_inference.engine import CloneRequest, CloneResult
from voice_inference.events import JobEvent
from voice_inference.job_store import InMemoryJobStore


def wav_bytes(seconds: float = 0.5, sample_rate: int = 16000) -> bytes:
    t = np.arange(int(seconds * sample_rate)) / sample_rate
    audio = (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    buffer = io.BytesIO()
    sf.write(buffer, audio, sample_rate, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings.from_env(
        {"MODEL_DIR": str(tmp_path / "models"), "VOICE_SAMPLE_MAX_BYTES": "200000"}
    )


class FakeEngine:
    """Stands in for F5Engine in the HTTP tests."""

    def __init__(self) -> None:
        self.loaded = False
        self.requests: list[CloneRequest] = []
        self.sample_existed: list[bool] = []
        self.error: Exception | None = None
        self.load_error: Exception | None = None
        self.transcriptions: list[tuple[Path, str | None]] = []
        self.references: list[tuple[Path, str, str | None]] = []
        self.release_load = threading.Event()
        self.release_load.set()

    @property
    def ready(self) -> bool:
        return self.loaded

    def load(self) -> None:
        self.release_load.wait(timeout=5)
        if self.load_error:
            raise self.load_error
        self.loaded = True

    def transcribe(self, sample_path: Path, language: str | None = None) -> str:
        self.transcriptions.append((sample_path, language))
        return "fake sample transcript"

    def prepare_reference(
        self,
        sample_path: Path,
        ref_text: str = "",
        language: str | None = None,
    ) -> tuple[Path, str]:
        self.references.append((sample_path, ref_text, language))
        clipped = sample_path.with_name(f"{sample_path.stem}.clipped{sample_path.suffix}")
        clipped.write_bytes(sample_path.read_bytes() if sample_path.exists() else b"clipped")
        return clipped, ref_text or "fake sample transcript"

    def clone(self, request: CloneRequest) -> CloneResult:
        self.requests.append(request)
        self.sample_existed.append(request.sample_path.exists())
        if request.progress is not None:
            request.progress(1, 1)
        if self.error:
            raise self.error
        return CloneResult(audio=np.zeros(2400, dtype=np.float32), sample_rate=24000)


@pytest.fixture
def engine() -> FakeEngine:
    return FakeEngine()


class FakeF5TTS:
    """Mimics f5_tts.api.F5TTS: records its arguments and returns silence."""

    instances: list[FakeF5TTS] = []

    def __init__(self, **kwargs: object) -> None:
        self.kwargs = kwargs
        self.calls: list[dict[str, object]] = []
        self.transcriptions: list[tuple[str, str | None]] = []
        FakeF5TTS.instances.append(self)

    def transcribe(self, ref_audio: str, language: str | None = None) -> str:
        self.transcriptions.append((ref_audio, language))
        return "sample words"

    def infer(self, **kwargs: object):
        # Like F5-TTS, print the request text to stdout.
        print("gen_text", kwargs["gen_text"], "ref_text", kwargs["ref_text"])
        self.calls.append(kwargs)

        # Pinned F5-TTS hands futures to progress.tqdm(); each yielded future is
        # one text chunk. Three chunks keep the worker progress test precise.
        progress = kwargs.get("progress")
        if progress is not None and hasattr(progress, "tqdm"):
            for _ in progress.tqdm(range(3)):
                pass

        # Simulate F5-TTS caching the processed sample as a temp file.
        utils = sys.modules["f5_tts.infer.utils_infer"]
        cached = Path(str(kwargs["ref_file"])).with_suffix(".processed.wav")
        cached.write_bytes(b"processed")
        utils._ref_audio_cache["hash"] = str(cached)
        utils._ref_text_cache["hash"] = "transcribed"
        return np.ones(4800), 24000, None


@pytest.fixture
def fake_f5_tts(monkeypatch: pytest.MonkeyPatch) -> types.ModuleType:
    FakeF5TTS.instances = []
    package = types.ModuleType("f5_tts")
    api = types.ModuleType("f5_tts.api")
    api.F5TTS = FakeF5TTS
    infer = types.ModuleType("f5_tts.infer")
    utils = types.ModuleType("f5_tts.infer.utils_infer")
    utils._ref_audio_cache = {}
    utils._ref_text_cache = {}

    def preprocess_ref_audio_text(ref_audio_orig, ref_text, show_info=print):
        """Mimic the pinned helper: clip first, then transcribe the clip."""
        original = Path(ref_audio_orig)
        clipped = original.with_name(f"{original.stem}.clipped{original.suffix}")
        clipped.write_bytes(b"clipped")
        utils._ref_audio_cache["hash"] = str(clipped)
        text = str(ref_text)
        if not text.strip():
            text = str(FakeF5TTS.instances[-1].transcribe(str(clipped))).strip()
            if not text.endswith("."):
                text += ". "
            utils._ref_text_cache["hash"] = text
        elif not text.endswith("."):
            text += ". "
        # The real helper prints the reference text; the engine must suppress it.
        show_info("ref_text", text)
        print("ref_text", text)
        return str(clipped), text

    utils.preprocess_ref_audio_text = preprocess_ref_audio_text
    infer.utils_infer = utils
    package.api = api
    package.infer = infer
    torch = types.ModuleType("torch")
    torch.threads = []
    torch.set_num_threads = torch.threads.append
    utils.torch = torch  # lets tests check the thread count
    for name, module in {
        "f5_tts": package,
        "f5_tts.api": api,
        "f5_tts.infer": infer,
        "f5_tts.infer.utils_infer": utils,
        "torch": torch,
    }.items():
        monkeypatch.setitem(sys.modules, name, module)
    return utils


class FakeStore(InMemoryJobStore):
    """In-memory store that records heartbeats for the worker tests."""

    def __init__(self) -> None:
        super().__init__()
        self.heartbeats: list[str] = []
        self.heartbeat_event = threading.Event()
        self.claims: list[tuple[str, str, bool]] = []
        self.updates: list[dict[str, Any]] = []
        self._heartbeat_lock = threading.Lock()

    def claim(self, job_id: str, owner_id: str) -> bool:
        claimed = super().claim(job_id, owner_id)
        self.claims.append((job_id, owner_id, claimed))
        return claimed

    def update(
        self, job_id: str, patch: dict[str, Any], *, unless_terminal: bool = False
    ) -> dict[str, Any] | None:
        if any(key != "heartbeatAt" for key in patch):
            self.updates.append(dict(patch))
        updated = super().update(job_id, patch, unless_terminal=unless_terminal)
        if "heartbeatAt" in patch:
            with self._heartbeat_lock:
                self.heartbeats.append(str(patch["heartbeatAt"]))
            self.heartbeat_event.set()
        return updated


class FakePublisher:
    """Records events; can fail selected terminal types."""

    def __init__(self, fail_on: set[str] | None = None) -> None:
        self.events: list[JobEvent] = []
        self.fail_on = fail_on or set()
        self.closed = False
        self._lock = threading.Lock()

    def publish(self, event: JobEvent) -> None:
        if event["type"] in self.fail_on:
            raise RuntimeError("pubsub unavailable")
        with self._lock:
            self.events.append(copy.deepcopy(event))

    def close(self) -> None:
        self.closed = True


class FakeSampleStorage:
    """Returns one sample WAV and records uploaded result objects."""

    def __init__(self, sample: bytes) -> None:
        self.sample = sample
        self.uploads: list[tuple[str, bytes, str]] = []
        self.deleted: list[str] = []
        self.on_upload: Any = None

    def download(self, key: str) -> bytes:
        return self.sample

    def upload(self, key: str, data: bytes, content_type: str) -> None:
        self.uploads.append((key, data, content_type))
        if self.on_upload is not None:
            self.on_upload(key)

    def delete(self, key: str) -> None:
        self.deleted.append(key)


@pytest.fixture
def fake_store() -> FakeStore:
    return FakeStore()


@pytest.fixture
def fake_publisher() -> FakePublisher:
    return FakePublisher()


@pytest.fixture
def fake_samples() -> FakeSampleStorage:
    return FakeSampleStorage(wav_bytes())


@pytest.fixture
def worker_job(fake_store: FakeStore) -> dict[str, Any]:
    return fake_store.create(
        {
            "id": "a" * 32,
            "voiceSampleFile": "uploads/sample.wav",
            "transcription": "secret request words",
            "status": "queued",
            "speed": 1.0,
        }
    )
