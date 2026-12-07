"""Shared fixtures. Chatterbox is never imported for real: the HTTP tests use a
fake engine, and the engine tests install fake chatterbox, perth and torch
packages, so no model weights are needed."""

from __future__ import annotations

import contextlib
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
    """Stands in for ChatterboxEngine in the HTTP and worker tests."""

    def __init__(self) -> None:
        self.loaded = False
        self.requests: list[CloneRequest] = []
        self.sample_existed: list[bool] = []
        self.error: Exception | None = None
        self.load_error: Exception | None = None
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


class FakeWatermarker:
    """Stands in for perth.PerthImplicitWatermarker."""


class FakeChatterboxTTS:
    """Mimics chatterbox.mtl_tts.ChatterboxMultilingualTTS; returns a tone per piece."""

    instances: list[FakeChatterboxTTS] = []
    sr = 24000
    samples_per_piece = 4800

    def __init__(self, ckpt_dir: Path, device: str, t3_model: str | None) -> None:
        self.ckpt_dir = Path(ckpt_dir)
        self.device = device
        self.t3_model = t3_model
        self.watermarker: object = FakeWatermarker()
        self.tokenizer = types.SimpleNamespace(
            cangjie_converter=types.SimpleNamespace(word2cj={"中": "l"}, segmenter=object())
        )
        self.conditionals: list[tuple[str, float]] = []
        self.calls: list[dict[str, Any]] = []

    @classmethod
    def from_local(cls, ckpt_dir: Path, device: str, t3_model: str | None = None) -> FakeChatterboxTTS:
        instance = cls(ckpt_dir, device, t3_model)
        cls.instances.append(instance)
        return instance

    def prepare_conditionals(self, wav_fpath: str, exaggeration: float = 0.5) -> None:
        self.conditionals.append((wav_fpath, exaggeration))

    def generate(self, text: str, language_id: str, **kwargs: Any) -> np.ndarray:
        # Print the request text, so tests can check the engine keeps it out
        # of stdout and the logs.
        print("generating", text)
        self.calls.append({"text": text, "language_id": language_id, **kwargs})
        return np.full((1, self.samples_per_piece), 0.1, dtype=np.float32)


@pytest.fixture
def fake_chatterbox(monkeypatch: pytest.MonkeyPatch) -> types.ModuleType:
    """Install fake chatterbox, perth and torch modules; returns the fake torch."""
    FakeChatterboxTTS.instances = []
    package = types.ModuleType("chatterbox")
    mtl_tts = types.ModuleType("chatterbox.mtl_tts")
    mtl_tts.ChatterboxMultilingualTTS = FakeChatterboxTTS
    package.mtl_tts = mtl_tts
    perth = types.ModuleType("perth")
    perth.PerthImplicitWatermarker = FakeWatermarker
    torch = types.ModuleType("torch")
    torch.threads = []
    torch.set_num_threads = torch.threads.append
    torch.inference_mode = contextlib.nullcontext
    torch.cuda = types.SimpleNamespace(
        is_available=lambda: False, get_device_name=lambda _index: "NVIDIA T4"
    )
    for name, module in {
        "chatterbox": package,
        "chatterbox.mtl_tts": mtl_tts,
        "perth": perth,
        "torch": torch,
    }.items():
        monkeypatch.setitem(sys.modules, name, module)
    return torch


def write_model_files(settings: Settings) -> None:
    """Create the model files ChatterboxEngine.load checks for."""
    from voice_inference.engine import MODEL_FILES

    settings.chatterbox_dir.mkdir(parents=True, exist_ok=True)
    for name in MODEL_FILES:
        (settings.chatterbox_dir / name).write_bytes(b"weights")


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
            raise RuntimeError("publisher unavailable")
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
