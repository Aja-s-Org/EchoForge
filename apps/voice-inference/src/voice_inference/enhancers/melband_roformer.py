"""Mel-Band RoFormer vocals (``remove_music``, #169): the wrapper and its segmenting."""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

# remove_music (#169): Kimberley Jensen's Mel-Band RoFormer vocal checkpoint.
MELBAND_ROFORMER_DIR = Path("melbandroformer")
MELBAND_ROFORMER_FILES = (Path("MelBandRoformer.ckpt"),)

# Mel-Band RoFormer (#169) at the settings of Kimberley Jensen's vocal
# checkpoint: ZFTurbo's configs/KimberleyJensen/config_vocals_mel_band_roformer_kj.yaml
# at bb773113 (the model section; dropout off, as for inference).
MELBAND_ROFORMER_SAMPLE_RATE = 44_100
MELBAND_ROFORMER_CONFIG: dict[str, Any] = {
    "dim": 384,
    "depth": 6,
    "stereo": True,
    "num_stems": 1,
    "time_transformer_depth": 1,
    "freq_transformer_depth": 1,
    "num_bands": 60,
    "dim_head": 64,
    "heads": 8,
    "attn_dropout": 0.0,
    "ff_dropout": 0.0,
    "flash_attn": True,
    "dim_freqs_in": 1025,
    "sample_rate": MELBAND_ROFORMER_SAMPLE_RATE,
    "stft_n_fft": 2048,
    "stft_hop_length": 441,
    "stft_win_length": 2048,
    "stft_normalized": False,
    "mask_estimator_depth": 2,
}
# The model's own segmenting: 8 s segments (the config's chunk_size), joined
# with upstream's window, which fades the first and last tenth of each
# segment in and out. Upstream starts a segment every half segment
# (num_overlap 2); here each starts where the previous one's fade-out does
# (7.2 s later), so neighbours only crossfade over 0.8 s. That runs the model
# on 1.1 times the audio instead of twice, and measured better, not worse
# (SI-SDR 13.1-13.7 dB against 12.4-12.7; docs/performance/enhancement.md).
MELBAND_ROFORMER_SEGMENT = 352_800
MELBAND_ROFORMER_STEP = MELBAND_ROFORMER_SEGMENT - MELBAND_ROFORMER_SEGMENT // 10


def segment_starts(length: int, segment: int, step: int) -> list[int]:
    """Where each model segment of a ``length``-sample chunk starts; the last reaches the end."""
    starts = [0]
    while starts[-1] + segment < length:
        starts.append(starts[-1] + step)
    return starts


def segment_window(segment: int, fade: int, *, first: bool, last: bool) -> np.ndarray:
    """ZFTurbo's ``_getWindowingArray``: linear fades, flat at the chunk's own edges."""
    window = np.ones(segment, dtype=np.float32)
    if fade > 0:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        if not first:
            window[:fade] = ramp
        if not last:
            window[-fade:] = ramp[::-1]
    return window


def separate_segments(
    audio: np.ndarray,
    run: Callable[[np.ndarray], np.ndarray],
    segment: int = MELBAND_ROFORMER_SEGMENT,
    step: int = MELBAND_ROFORMER_STEP,
) -> np.ndarray:
    """Run ``run`` on overlapping ``segment``-sample pieces of ``audio`` and blend them.

    This is the model's own segmenting (ZFTurbo's ``demix``), applied to one
    of ``overlap_add``'s chunks at a time, so memory stays that of one chunk.
    Unlike ``demix`` the chunk is not reflect-padded at both ends: the chunk's
    start is overlap_add's warm-up, which is thrown away, and its end is
    crossfaded into the next chunk. A short last piece is padded to a full
    segment (reflected when it is over half a segment, as upstream does).
    """
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    length = len(audio)
    step = max(1, step)
    fade = segment // 10
    starts = segment_starts(length, segment, step)
    result = np.zeros(length, dtype=np.float32)
    weight = np.zeros(length, dtype=np.float32)
    for index, start in enumerate(starts):
        piece = audio[start : start + segment]
        kept = len(piece)
        if kept < segment:
            mode = "reflect" if kept > segment // 2 else "constant"
            piece = np.pad(piece, (0, segment - kept), mode=mode)
        out = np.asarray(run(piece), dtype=np.float32).reshape(-1)[:kept]
        window = segment_window(segment, fade, first=index == 0, last=index == len(starts) - 1)[:kept]
        result[start : start + kept] += out * window
        weight[start : start + kept] += window
    np.divide(result, weight, out=result, where=weight > 0)
    return result


class MelBandRoformerSeparator:
    """Mel-Band RoFormer vocals (remove_music, #169), loaded once, one chunk at a time.

    The model is stereo; the mono chunk goes in on both channels and the two
    vocal channels that come out are averaged. Only the vocals are kept: the
    music is what the model leaves out. ``model_dir`` holds the pinned
    ``MelBandRoformer.ckpt``; nothing is downloaded at runtime.
    """

    sample_rate = MELBAND_ROFORMER_SAMPLE_RATE

    def __init__(self, model_dir: Path, device: str = "cpu", threads: int | None = None) -> None:
        self._model_dir = Path(model_dir)
        self._device = device
        self._threads = threads
        self._model: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        for relative in MELBAND_ROFORMER_FILES:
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
        from ..roformer.mel_band_roformer import MelBandRoformer

        model = MelBandRoformer(**MELBAND_ROFORMER_CONFIG)
        # A plain state dict of tensors, so weights_only loading works; mmap
        # keeps the file from being held in memory twice while it loads.
        state = torch.load(
            str(self._model_dir / MELBAND_ROFORMER_FILES[0]),
            map_location="cpu",
            weights_only=True,
            mmap=True,
        )
        model.load_state_dict(state)
        del state
        self._model = model.to(self._device).eval()
        logger.info("Mel-Band RoFormer loaded from %s", self._model_dir)

    def _run(self, piece: np.ndarray) -> np.ndarray:
        import torch

        stereo = torch.from_numpy(np.ascontiguousarray(piece, dtype=np.float32))
        stereo = stereo.expand(2, -1).unsqueeze(0).to(self._device)
        # Half precision on the GPU, as upstream's inference does (use_amp).
        with torch.autocast("cuda", dtype=torch.float16, enabled=self._device == "cuda"):
            vocals = self._model(stereo)
        return vocals.float().mean(dim=1).squeeze(0).cpu().numpy()

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._model is None:
            raise RuntimeError("Mel-Band RoFormer is not loaded")
        import torch

        with self._lock, torch.inference_mode():
            return separate_segments(audio, self._run)
