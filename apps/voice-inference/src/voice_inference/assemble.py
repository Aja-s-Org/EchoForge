"""Join the parts of a split clone (#52) into one recording.

Parts end at sentence boundaries. The engine generates each part in pieces
that also end at sentence boundaries (chunking.py) and joins them with this
same short linear crossfade, so the joins between parts sound like the joins
inside a part.
"""

from __future__ import annotations

import io
from collections.abc import Sequence

import numpy as np
import soundfile as sf

CROSSFADE_SECONDS = 0.15


def crossfade_join(
    chunks: Sequence[np.ndarray],
    sample_rate: int,
    crossfade_seconds: float = CROSSFADE_SECONDS,
) -> np.ndarray:
    """Concatenate mono or multi-channel audio with a linear crossfade."""
    if not chunks:
        raise ValueError("no audio to join")
    fade = max(0, int(round(sample_rate * crossfade_seconds)))
    joined = np.asarray(chunks[0], dtype=np.float32)
    for chunk in chunks[1:]:
        chunk = np.asarray(chunk, dtype=np.float32)
        overlap = min(fade, len(joined), len(chunk))
        if overlap == 0:
            joined = np.concatenate([joined, chunk])
            continue
        fade_out = np.linspace(1.0, 0.0, overlap, dtype=np.float32)
        if joined.ndim > 1:
            fade_out = fade_out[:, np.newaxis]
        mixed = joined[-overlap:] * fade_out + chunk[:overlap] * (1.0 - fade_out)
        joined = np.concatenate([joined[:-overlap], mixed, chunk[overlap:]])
    return joined


def wav_bytes(audio: np.ndarray, sample_rate: int) -> bytes:
    buffer = io.BytesIO()
    sf.write(buffer, audio, sample_rate, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


def read_wav(data: bytes) -> tuple[np.ndarray, int]:
    audio, sample_rate = sf.read(io.BytesIO(data), dtype="float32")
    return audio, int(sample_rate)


def join_wavs(parts: Sequence[tuple[np.ndarray, int]]) -> tuple[np.ndarray, int]:
    """Join decoded parts in order; every part must have the same sample rate."""
    rates = {rate for _, rate in parts}
    if len(rates) != 1:
        raise ValueError(f"parts have different sample rates: {sorted(rates)}")
    rate = rates.pop()
    return crossfade_join([audio for audio, _ in parts], rate), rate
