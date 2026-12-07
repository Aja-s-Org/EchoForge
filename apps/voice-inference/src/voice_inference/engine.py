"""Chatterbox wrapper used by the worker and the HTTP app (#121).

The model is Resemble AI's Chatterbox Multilingual V3 (MIT licence), pinned
in ``chatterbox.json`` (code) and ``models.json`` (weights). It needs only a
reference clip, no transcript of it. Every generated piece carries Resemble's
Perth watermark; ``load`` refuses to run without it.
"""

from __future__ import annotations

import contextlib
import io
import logging
import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Protocol

import numpy as np

from .assemble import crossfade_join
from .chunking import mark_continuations, split_for_generation
from .config import Settings

logger = logging.getLogger(__name__)

# The Multilingual V3 checkpoint in the chatterbox model directory, and the
# other files ChatterboxMultilingualTTS.from_local reads from it.
T3_MODEL_FILE = "t3_mtl23ls_v3.safetensors"
MODEL_FILES = (
    T3_MODEL_FILE,
    "s3gen.pt",
    "ve.pt",
    "grapheme_mtl_merged_expanded_v1.json",
)

# Languages the API offers (voice-constants.ts CLONE_LANGUAGES): Chatterbox
# Multilingual's 23 less Japanese, whose kanji reading needs pykakasi (GPL-3.0),
# which the images leave out.
LANGUAGES = frozenset(
    "ar da de el en es fi fr he hi it ko ms nl no pl pt ru sv sw tr zh".split()
)

# The API's slider ranges and defaults (voice-cloning.schemas.ts).
DEFAULT_EXAGGERATION = 0.5
MIN_EXAGGERATION = 0.25
MAX_EXAGGERATION = 2.0
DEFAULT_CFG_WEIGHT = 0.5
MIN_CFG_WEIGHT = 0.0
MAX_CFG_WEIGHT = 1.0


class EngineNotReadyError(RuntimeError):
    """Raised when a clone is requested before the model has loaded."""


ProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True)
class CloneRequest:
    sample_path: Path
    text: str
    language: str = "en"
    # Expressiveness: Chatterbox's emotion intensity. Higher is more dramatic.
    exaggeration: float = DEFAULT_EXAGGERATION
    # Pacing: Chatterbox's classifier-free guidance weight. Lower is slower.
    cfg_weight: float = DEFAULT_CFG_WEIGHT
    # Called with (pieces done, pieces in total) before each piece and once
    # at the end; raising from it stops the clone between pieces (#132).
    progress: ProgressCallback | None = None


@dataclass(frozen=True)
class CloneResult:
    audio: np.ndarray
    sample_rate: int


class Engine(Protocol):
    @property
    def ready(self) -> bool: ...

    def load(self) -> None: ...

    def clone(self, request: CloneRequest) -> CloneResult: ...


def check_clone_settings(language: str, exaggeration: float, cfg_weight: float) -> None:
    """Raise ValueError for a language or slider value the API would refuse."""
    if language not in LANGUAGES:
        raise ValueError(f"Unsupported language {language!r}")
    if not MIN_EXAGGERATION <= exaggeration <= MAX_EXAGGERATION:
        raise ValueError(
            f"exaggeration must be between {MIN_EXAGGERATION} and {MAX_EXAGGERATION}"
        )
    if not MIN_CFG_WEIGHT <= cfg_weight <= MAX_CFG_WEIGHT:
        raise ValueError(f"cfg_weight must be between {MIN_CFG_WEIGHT} and {MAX_CFG_WEIGHT}")


class ChatterboxEngine:
    """Loads Chatterbox once and runs one clone at a time.

    The device is ``settings.device``: CPU on the Fargate task, CUDA on the ECS
    GPU task (#73). Either way requests are serialised: CPU inference uses
    every core, and two clones on one GPU only slow each other.
    """

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._tts: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._tts is not None

    def load(self) -> None:
        settings = self._settings
        for name in MODEL_FILES:
            path = settings.chatterbox_dir / name
            if not path.exists():
                raise FileNotFoundError(f"Model file missing: {path}")

        import torch

        device = settings.device
        if device not in ("cpu", "cuda"):
            raise ValueError(f"VOICE_DEVICE must be cpu or cuda, not {device!r}")
        if device == "cuda":
            # Fail loudly: a CPU fallback would be so slow that a GPU-routed
            # clone could never finish before its deadline.
            if not torch.cuda.is_available():
                raise RuntimeError("VOICE_DEVICE is cuda but no CUDA GPU is visible")
            logger.info("Using GPU %s", torch.cuda.get_device_name(0))

        # PyTorch starts one thread per visible core, but a container's CPU limit
        # can be far below the host's core count; extra threads only contend.
        # TORCH_NUM_THREADS is set to the task's vCPU count by Terraform.
        threads = cpu_limit()
        torch.set_num_threads(threads)
        logger.info("Using %d CPU threads", threads)

        import perth
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        logger.info("Loading Chatterbox %s from %s", T3_MODEL_FILE, settings.chatterbox_dir)
        tts = ChatterboxMultilingualTTS.from_local(
            settings.chatterbox_dir, device, t3_model=T3_MODEL_FILE
        )
        _check_watermarker(tts, perth)
        _check_chinese_support(tts)
        self._tts = tts
        logger.info("Model loaded")

    def clone(self, request: CloneRequest) -> CloneResult:
        if self._tts is None:
            raise EngineNotReadyError("Model is still loading")
        language = (request.language or "en").strip().lower()
        check_clone_settings(language, request.exaggeration, request.cfg_weight)
        pieces = mark_continuations(
            split_for_generation(request.text, self._settings.chunk_max_chars)
        )
        if not pieces:
            raise ValueError("text must not be empty")

        import torch

        total = len(pieces)
        audio: list[np.ndarray] = []
        # One clone at a time, so swapping the process-wide stdout is safe: it
        # keeps anything a library prints about the request out of the logs.
        with self._lock, contextlib.redirect_stdout(io.StringIO()), torch.inference_mode():
            # Condition on the reference clip once; every piece reuses it.
            self._tts.prepare_conditionals(
                str(request.sample_path), exaggeration=request.exaggeration
            )
            for index, piece in enumerate(pieces):
                if request.progress is not None:
                    request.progress(index, total)
                wav = self._tts.generate(
                    piece,
                    language_id=language,
                    exaggeration=request.exaggeration,
                    cfg_weight=request.cfg_weight,
                )
                audio.append(_as_mono(wav))
            if request.progress is not None:
                request.progress(total, total)

        sample_rate = int(self._tts.sr)
        return CloneResult(audio=crossfade_join(audio, sample_rate), sample_rate=sample_rate)


def _as_mono(wav: Any) -> np.ndarray:
    """Chatterbox returns a (1, samples) tensor; make it a flat float32 array."""
    if hasattr(wav, "detach"):
        wav = wav.detach().cpu().numpy()
    return np.asarray(wav, dtype=np.float32).reshape(-1)


def _check_watermarker(tts: Any, perth: Any) -> None:
    """Refuse to run without the Perth watermark (#121 keeps it on)."""
    implicit = getattr(perth, "PerthImplicitWatermarker", None)
    if implicit is None or not isinstance(getattr(tts, "watermarker", None), implicit):
        raise RuntimeError("The Perth watermarker is not active")


def _check_chinese_support(tts: Any) -> None:
    """Fail at load rather than make poor Chinese clones without saying so.

    Chatterbox only logs a warning when Cangjie5_TC.json (staged from
    models.json) or the pkuseg segmenter model (baked into the image under
    PKUSEG_HOME) is missing, and then reads Chinese text badly.
    """
    converter = getattr(getattr(tts, "tokenizer", None), "cangjie_converter", None)
    if converter is None or not getattr(converter, "word2cj", None):
        raise RuntimeError("Chinese support did not load: Cangjie5_TC.json is missing")
    if getattr(converter, "segmenter", None) is None:
        raise RuntimeError("Chinese support did not load: the pkuseg model is missing")


def cpu_limit(cgroup_root: Path = Path("/sys/fs/cgroup")) -> int:
    """CPUs this process may use: TORCH_NUM_THREADS, else the cgroup quota, else the core count."""
    configured = os.environ.get("TORCH_NUM_THREADS", "").strip()
    if configured.isdigit() and int(configured) > 0:
        return int(configured)

    cores = os.cpu_count() or 1
    quota: float | None = None
    try:
        # cgroup v2: "<quota> <period>" or "max <period>"
        limit, period = (cgroup_root / "cpu.max").read_text().split()[:2]
        if limit != "max":
            quota = int(limit) / int(period)
    except (OSError, ValueError):
        try:
            # cgroup v1: quota is -1 when unlimited
            limit_us = int((cgroup_root / "cpu" / "cpu.cfs_quota_us").read_text())
            period_us = int((cgroup_root / "cpu" / "cpu.cfs_period_us").read_text())
            if limit_us > 0 and period_us > 0:
                quota = limit_us / period_us
        except (OSError, ValueError):
            pass
    if quota is None:
        return cores
    return max(1, min(cores, int(quota + 0.5)))
