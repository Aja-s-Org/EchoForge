"""MossFormer2_SE_48K (``strong_denoise``, #168)."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

# MossFormer2_SE_48K (#168): stronger denoise for heavy/non-stationary noise.
MOSSFORMER2_DIR = Path("mossformer2_se")
MOSSFORMER2_FILES = (Path("last_best_checkpoint.pt"),)
MOSSFORMER2_SAMPLE_RATE = 48_000


def _mossformer_args() -> Any:
    from types import SimpleNamespace

    # MossFormer2_SE_48K config (ClearerVoice-Studio inference config, commit 6b3774dc).
    return SimpleNamespace(
        sampling_rate=MOSSFORMER2_SAMPLE_RATE,
        one_time_decode_length=20,
        decode_window=4,
        win_type="hamming",
        win_len=1920,
        win_inc=384,
        fft_len=1920,
        num_mels=60,
    )


class MossFormer2SEDenoiser:
    """MossFormer2_SE_48K, loaded once and run one chunk at a time (#168)."""

    sample_rate = MOSSFORMER2_SAMPLE_RATE

    def __init__(self, model_dir: Path, device: str = "cpu", threads: int | None = None) -> None:
        self._model_dir = Path(model_dir)
        self._device = device
        self._threads = threads
        self._model: Any = None
        self._args: Any = None
        self._decode: Any = None
        self._torch: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        for relative in MOSSFORMER2_FILES:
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

        from ..mossformer2_se.mossformer2_se_wrapper import TestNet

        args = _mossformer_args()
        model = TestNet()
        ckpt_path = self._model_dir / MOSSFORMER2_FILES[0]
        try:
            checkpoint = torch.load(ckpt_path, map_location="cpu", weights_only=True)
        except TypeError:
            # Older torch without weights_only.
            checkpoint = torch.load(ckpt_path, map_location="cpu")
        state = checkpoint["model"] if isinstance(checkpoint, dict) and "model" in checkpoint else checkpoint
        if not isinstance(state, dict):
            raise RuntimeError("MossFormer2 checkpoint did not contain a state dict")
        # Normalize DataParallel/module. prefixes, then require an exact match so
        # a partially loaded checkpoint fails loudly instead of denoising badly.
        state = {
            (key.removeprefix("module.") if key.startswith("module.") else key): value
            for key, value in state.items()
        }
        model.load_state_dict(state, strict=True)
        model.to(self._device)
        model.eval()
        from ..mossformer2_se.mossformerm import decode_one_audio_mossformer2_se_48k

        self._model = model
        self._args = args
        self._decode = decode_one_audio_mossformer2_se_48k
        self._torch = torch
        logger.info("MossFormer2_SE_48K loaded from %s", self._model_dir)

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._model is None:
            raise RuntimeError("MossFormer2 is not loaded")
        assert self._decode is not None and self._args is not None and self._torch is not None
        x = np.ascontiguousarray(audio, dtype=np.float32).reshape(1, -1)
        with self._lock, self._torch.inference_mode():
            out = self._decode(self._model, self._device, x, self._args)
        return np.asarray(out, dtype=np.float32).reshape(-1)
