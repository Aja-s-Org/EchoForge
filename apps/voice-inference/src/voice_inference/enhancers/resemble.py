"""Resemble Enhance speech restoration (``restore``, #170)."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

# Resemble Enhance (#170), a diffusion-based speech restoration model.
RESTORE_DIR = Path("resemble_enhance")
RESTORE_SAMPLE_RATE = 44_100
RESTORE_CHECKPOINT = Path("enhancer_stage2/ds/G/default/mp_rank_00_model_states.pt")
RESTORE_MODEL_FILES = (
    Path("hparams.yaml"),
    Path("ds/G/latest"),
    RESTORE_CHECKPOINT,
    Path("README.md"),
    Path("LICENSE"),
)


class ResembleEnhanceRestorer:
    """Resemble Enhance speech restoration, loaded once and run chunk by chunk (#170).

    The pinned checkpoint and hparams live under ``MODEL_DIR/resemble_enhance``.
    Its upstream ``inference()`` accumulates all 30 s segment outputs before
    merging, so this adapter runs the model's single-segment inference through
    EchoForge's bounded-memory overlap-add instead.
    """

    sample_rate = RESTORE_SAMPLE_RATE

    def __init__(self, model_dir: Path, device: str = "cpu", threads: int | None = None) -> None:
        self._model_dir = Path(model_dir)
        self._device = device
        self._threads = threads
        self._model: Any = None
        self._run_chunk: Any = None
        self._torch: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        for relative in RESTORE_MODEL_FILES:
            path = self._model_dir / relative
            if not path.is_file():
                raise FileNotFoundError(f"Model file missing: {path}")
        if self._device not in ("cpu", "cuda"):
            raise ValueError(f"VOICE_DEVICE must be cpu or cuda, not {self._device!r}")

        import torch

        if self._device == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("VOICE_DEVICE is cuda but no CUDA GPU is visible")
        if self._threads:
            torch.set_num_threads(self._threads)

        from ..resemble_enhance.enhancer.enhancer import Enhancer
        from ..resemble_enhance.enhancer.hparams import HParams
        from ..resemble_enhance.inference import inference_chunk, remove_weight_norm_recursively

        model = Enhancer(HParams.load(self._model_dir))
        checkpoint = torch.load(
            self._model_dir / RESTORE_CHECKPOINT,
            map_location="cpu",
            weights_only=True,
            mmap=True,
        )
        state = checkpoint.get("module") if isinstance(checkpoint, dict) else None
        if not isinstance(state, dict):
            raise RuntimeError("Resemble Enhance checkpoint did not contain a module state dict")
        model.load_state_dict(state, strict=True)
        del checkpoint, state
        model.eval().to(self._device)
        # Upstream's enhancer() defaults, from resemble_enhance/enhancer/inference.py.
        model.configurate_(nfe=32, solver="midpoint", lambd=0.5, tau=0.5)
        # The checkpoint uses parametrized weight norm. Removing it once avoids
        # repeated parametrization work on every audio chunk.
        remove_weight_norm_recursively(model)

        self._model = model
        self._run_chunk = inference_chunk
        self._torch = torch
        logger.info("Resemble Enhance loaded from %s", self._model_dir)

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._model is None:
            raise RuntimeError("Resemble Enhance is not loaded")
        assert self._run_chunk is not None and self._torch is not None
        chunk = self._torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32))
        with self._lock, self._torch.inference_mode():
            out = self._run_chunk(
                self._model,
                chunk,
                sr=self.sample_rate,
                device=self._device,
            )
        return np.asarray(out, dtype=np.float32).reshape(-1)
