"""Voice enhancement (#162): clean up a recording without cloning it.

The only mode so far is ``denoise``, DeepFilterNet3 (MIT or Apache-2.0, code
and weights; pinned in ``models.json``). Its network runs at 48 kHz, so input
is mixed down to mono and resampled to 48 kHz first, and the result is
resampled to the rate the caller asked for.

Long recordings are cut into overlapping chunks (``plan_chunks``), each
denoised on its own and joined again with a linear crossfade
(``overlap_add``), so the model's working memory stays the same however long
the recording is. Each chunk starts ``warmup_seconds`` early: DeepFilterNet's
feature normalisation and recurrent state need a few seconds to settle, and
that part of every chunk but the first is thrown away before the crossfade.

Nothing here knows about jobs, events or storage: the worker's enhancement
job kind (``worker.py``) and the clone flow's optional sample cleanup (#163)
both call ``enhance_audio`` or ``enhance_file``.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import numpy as np

logger = logging.getLogger(__name__)

# Modes the API accepts (voice-constants.ts ENHANCE_MODES). Each new mode
# (strong denoise, remove music, restore) adds a Denoiser-like processor.
ENHANCE_MODES = ("denoise",)
DEFAULT_MODE = "denoise"

# DeepFilterNet3's own rate; it is trained on and only works at 48 kHz.
MODEL_SAMPLE_RATE = 48_000
# Output rates the API offers (voice-constants.ts ENHANCE_SAMPLE_RATES).
OUTPUT_SAMPLE_RATES = (16_000, 22_050, 24_000, 44_100, 48_000)

# The model directory, relative to MODEL_DIR, as staged from models.json.
DEEPFILTERNET_DIR = Path("deepfilternet") / "DeepFilterNet3"
DEEPFILTERNET_FILES = (
    Path("config.ini"),
    Path("checkpoints") / "model_120.ckpt.best",
)

# Chunking: 30 s of new audio per chunk, each started 3 s early to let the
# model settle, joined with a 0.5 s crossfade. docs/performance/enhancement.md
# has the measurements behind these.
DEFAULT_CHUNK_SECONDS = 30.0
DEFAULT_WARMUP_SECONDS = 3.0
DEFAULT_CROSSFADE_SECONDS = 0.5
SAMPLE_CLEANUP_MAX_SECONDS = 10.0
SAMPLE_CLEANUP_TARGET_RMS = 10 ** (-20 / 20)  # -20 dBFS
SAMPLE_CLEANUP_PEAK = 10 ** (-1 / 20)  # -1 dBFS

ProgressCallback = Callable[[int, int], None]


class Denoiser(Protocol):
    """Turns mono float32 audio at ``sample_rate`` into the same length of audio."""

    sample_rate: int

    def load(self) -> None: ...

    def process(self, audio: np.ndarray) -> np.ndarray: ...


@dataclass(frozen=True)
class Chunk:
    """One piece of the recording, in samples.

    The model sees ``[start, end)``; ``keep_from`` is where this chunk's
    output starts to count (after its warm-up), and the first
    ``fade`` kept samples are crossfaded with the previous chunk's tail.
    """

    start: int
    end: int
    keep_from: int
    fade: int


@dataclass(frozen=True)
class ChunkSettings:
    """How a long recording is cut up; see the module docstring."""

    chunk_seconds: float = DEFAULT_CHUNK_SECONDS
    warmup_seconds: float = DEFAULT_WARMUP_SECONDS
    crossfade_seconds: float = DEFAULT_CROSSFADE_SECONDS


def plan_chunks(
    length: int,
    sample_rate: int,
    settings: ChunkSettings = ChunkSettings(),
) -> list[Chunk]:
    """Cut ``length`` samples into chunks of about ``settings.chunk_seconds`` each."""
    if length <= 0:
        return []
    step = max(1, int(round(settings.chunk_seconds * sample_rate)))
    warmup = max(0, int(round(settings.warmup_seconds * sample_rate)))
    fade = max(0, int(round(settings.crossfade_seconds * sample_rate)))
    if length <= step + fade:
        return [Chunk(start=0, end=length, keep_from=0, fade=0)]
    chunks: list[Chunk] = []
    position = 0
    while position < length:
        end = min(length, position + step + fade)
        if not chunks:
            chunks.append(Chunk(start=0, end=end, keep_from=0, fade=0))
        else:
            start = max(0, position - warmup)
            chunks.append(Chunk(start=start, end=end, keep_from=position, fade=fade))
        if end >= length:
            break
        position += step
    return chunks


def overlap_add(
    audio: np.ndarray,
    process: Callable[[np.ndarray], np.ndarray],
    chunks: list[Chunk],
    progress: ProgressCallback | None = None,
) -> np.ndarray:
    """Run ``process`` on each chunk and join the kept parts with crossfades.

    Only one chunk's input and output exist at a time besides the result, so
    memory beyond the result itself does not grow with the recording.
    """
    total = len(chunks)
    result = np.zeros(len(audio), dtype=np.float32)
    for index, chunk in enumerate(chunks):
        if progress is not None:
            progress(index, total)
        piece = np.asarray(process(audio[chunk.start : chunk.end]), dtype=np.float32).reshape(-1)
        if len(piece) != chunk.end - chunk.start:
            raise RuntimeError(
                f"Enhancement returned {len(piece)} samples for a chunk of {chunk.end - chunk.start}"
            )
        kept = piece[chunk.keep_from - chunk.start :]
        fade = min(chunk.fade, len(kept))
        if fade > 0:
            ramp = np.linspace(0.0, 1.0, fade, endpoint=False, dtype=np.float32)
            region = slice(chunk.keep_from, chunk.keep_from + fade)
            result[region] = result[region] * (1.0 - ramp) + kept[:fade] * ramp
        result[chunk.keep_from + fade : chunk.end] = kept[fade:]
    if progress is not None:
        progress(total, total)
    return result


def to_mono(audio: np.ndarray) -> np.ndarray:
    """Average the channels of a (samples, channels) array; mono stays as is."""
    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim == 1:
        return audio
    return audio.mean(axis=1, dtype=np.float32)


def resample(audio: np.ndarray, from_rate: int, to_rate: int) -> np.ndarray:
    """High-quality resampling (soxr through librosa); a no-op at the same rate."""
    if from_rate == to_rate:
        return np.asarray(audio, dtype=np.float32)
    import librosa  # heavy; only the worker image has it

    return librosa.resample(
        np.asarray(audio, dtype=np.float32), orig_sr=from_rate, target_sr=to_rate, res_type="soxr_hq"
    ).astype(np.float32)


def duration_limit_seconds(declared_seconds: float) -> float:
    """The longest recording accepted for a job declared ``declared_seconds`` long.

    5% and a second of slack for how browsers and decoders measure length; the
    API's ``enhanceDurationLimitSeconds`` (enhance-estimate.ts) is the same rule.
    Credits are reserved from the declared length, so a much longer recording
    fails (and is refunded) instead of being enhanced.
    """
    return declared_seconds * 1.05 + 1.0


class RecordingTooLongError(ValueError):
    def __init__(self, seconds: float, limit: float) -> None:
        super().__init__(
            f"The recording is {seconds:.1f} s long, more than the {limit:.1f} s this job allows"
        )
        self.seconds = seconds
        self.limit = limit


@dataclass(frozen=True)
class EnhanceResult:
    audio: np.ndarray
    sample_rate: int
    # Length of the input, which is what credits are charged on (#162).
    input_duration_ms: int


def enhance_audio(
    audio: np.ndarray,
    sample_rate: int,
    denoiser: Denoiser,
    *,
    output_sample_rate: int | None = None,
    chunking: ChunkSettings = ChunkSettings(),
    progress: ProgressCallback | None = None,
    resampler: Callable[[np.ndarray, int, int], np.ndarray] = resample,
    max_duration_seconds: float | None = None,
) -> EnhanceResult:
    """Denoise a decoded recording (any rate, mono or multi-channel).

    ``max_duration_seconds`` refuses a longer recording before any work is done.
    """
    return _enhance_mono(
        [to_mono(audio)],
        sample_rate,
        denoiser,
        output_sample_rate=output_sample_rate,
        chunking=chunking,
        progress=progress,
        resampler=resampler,
        max_duration_seconds=max_duration_seconds,
    )


def _enhance_mono(
    owned: list[np.ndarray],
    sample_rate: int,
    denoiser: Denoiser,
    *,
    output_sample_rate: int | None,
    chunking: ChunkSettings,
    progress: ProgressCallback | None,
    resampler: Callable[[np.ndarray, int, int], np.ndarray],
    max_duration_seconds: float | None,
) -> EnhanceResult:
    """``enhance_audio`` on mono audio handed over in ``owned``.

    The array is taken out of the list, so once it has been resampled to the
    model's rate nothing keeps the decoded recording alive.
    """
    mono = owned.pop()
    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    if output_sample_rate is not None and output_sample_rate not in OUTPUT_SAMPLE_RATES:
        raise ValueError(f"Unsupported output sample rate: {output_sample_rate}")
    if mono.size == 0:
        raise ValueError("The recording has no audio")
    seconds = len(mono) / sample_rate
    if max_duration_seconds is not None and seconds > max_duration_seconds:
        raise RecordingTooLongError(seconds, max_duration_seconds)
    duration_ms = int(round(seconds * 1000))
    model_rate = denoiser.sample_rate
    at_model_rate = resampler(mono, sample_rate, model_rate)
    del mono
    chunks = plan_chunks(len(at_model_rate), model_rate, chunking)
    cleaned = overlap_add(at_model_rate, denoiser.process, chunks, progress)
    del at_model_rate
    out_rate = output_sample_rate or model_rate
    out = resampler(cleaned, model_rate, out_rate)
    # The model can overshoot slightly on loud peaks; 16-bit WAV would wrap.
    np.clip(out, -1.0, 1.0, out=out)
    return EnhanceResult(audio=out, sample_rate=out_rate, input_duration_ms=duration_ms)


def read_audio(path: Path, max_duration_seconds: float | None = None) -> tuple[np.ndarray, int]:
    """Decode a recording to mono float32 samples: soundfile, then librosa (FFmpeg) as fallback.

    Multi-channel audio is mixed down as it is decoded, so only one channel's
    worth of samples stays in memory. When soundfile cannot read the file (so
    its length could not be checked from a header), librosa decodes at most
    ``max_duration_seconds`` plus a second: enough for ``enhance_audio`` to see
    that the recording is too long without decoding all of it.
    """
    import soundfile as sf

    try:
        audio, rate = sf.read(str(path), dtype="float32", always_2d=False)
    except Exception:
        logger.info("soundfile could not decode %s; trying librosa", path.suffix or "the file")
    else:
        mono = to_mono(audio)
        del audio
        return mono, int(rate)
    import librosa

    duration = None if max_duration_seconds is None else max_duration_seconds + 1.0
    audio, rate = librosa.load(str(path), sr=None, mono=True, duration=duration)
    return np.asarray(audio, dtype=np.float32), int(rate)


def audio_seconds(path: Path) -> float | None:
    """Length of a recording from its header, without decoding it, if soundfile can read it."""
    import soundfile as sf

    try:
        info = sf.info(str(path))
    except Exception:
        return None
    if not info.samplerate or info.frames <= 0:
        return None
    return info.frames / info.samplerate


def enhance_file(
    input_path: Path,
    denoiser: Denoiser,
    *,
    output_sample_rate: int | None = None,
    chunking: ChunkSettings = ChunkSettings(),
    progress: ProgressCallback | None = None,
    max_duration_seconds: float | None = None,
) -> EnhanceResult:
    """Decode ``input_path`` and denoise it; the clone sample cleanup (#163) can call this."""
    if max_duration_seconds is not None:
        # Refuse from the header when it has one, before decoding it all.
        seconds = audio_seconds(input_path)
        if seconds is not None and seconds > max_duration_seconds:
            raise RecordingTooLongError(seconds, max_duration_seconds)
    # read_audio mixes down to mono, so the multi-channel decode is already
    # gone; handing the mono array over in a list (and dropping this name)
    # lets it be freed once it has been resampled for the model.
    mono, rate = read_audio(input_path, max_duration_seconds)
    owned = [mono]
    del mono
    return _enhance_mono(
        owned,
        rate,
        denoiser,
        output_sample_rate=output_sample_rate,
        chunking=chunking,
        progress=progress,
        resampler=resample,
        max_duration_seconds=max_duration_seconds,
    )


def clean_sample_file(
    input_path: Path,
    denoiser: Denoiser,
) -> EnhanceResult:
    """Denoise and prepare the reference segment Chatterbox consumes (#163).

    Only the first ten seconds are processed. Leading/trailing silence is
    trimmed and loudness is normalised; the uploaded file stays intact.
    """
    import soundfile as sf

    try:
        with sf.SoundFile(str(input_path)) as source:
            rate = int(source.samplerate)
            if rate <= 0:
                raise ValueError("The voice sample has an invalid sample rate")
            frames = max(1, int(round(SAMPLE_CLEANUP_MAX_SECONDS * rate)))
            audio = source.read(frames=frames, dtype="float32", always_2d=False)
    except Exception:
        import librosa

        audio, rate = librosa.load(
            str(input_path),
            sr=None,
            mono=True,
            duration=SAMPLE_CLEANUP_MAX_SECONDS,
        )
        audio = np.asarray(audio, dtype=np.float32)
        rate = int(rate)

    mono = to_mono(np.asarray(audio, dtype=np.float32))
    if mono.size == 0:
        raise ValueError("The voice sample has no audio")
    duration_ms = int(round(len(mono) * 1000 / rate))
    result = enhance_audio(
        mono,
        rate,
        denoiser,
        output_sample_rate=MODEL_SAMPLE_RATE,
    )
    cleaned = trim_and_normalize(result.audio)
    return EnhanceResult(
        audio=cleaned,
        sample_rate=result.sample_rate,
        input_duration_ms=duration_ms,
    )


def trim_and_normalize(audio: np.ndarray) -> np.ndarray:
    """Trim quiet edges and normalise RMS loudness to -20 dBFS, capped at -1 dBFS peak."""
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    if audio.size == 0:
        raise ValueError("The voice sample has no audio")

    frame_length, hop_length = 2048, 512
    half_frame = frame_length // 2
    padded = np.pad(audio, (half_frame, half_frame))
    frames = np.lib.stride_tricks.sliding_window_view(padded, frame_length)[::hop_length]
    rms_by_frame = np.sqrt(
        np.mean(np.square(frames, dtype=np.float64), axis=1)
    )
    loudest = float(rms_by_frame.max())
    if loudest > 0:
        active = np.flatnonzero(rms_by_frame >= loudest * 10 ** (-35 / 20))
        if active.size:
            start = max(0, int(active[0] * hop_length - half_frame))
            end = min(
                audio.size,
                int(active[-1] * hop_length - half_frame + frame_length),
            )
            if end > start:
                audio = audio[start:end]

    peak = float(np.max(np.abs(audio)))
    rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    if peak > 0 and rms > 0:
        gain = min(SAMPLE_CLEANUP_TARGET_RMS / rms, SAMPLE_CLEANUP_PEAK / peak)
        audio = audio * gain
    np.clip(audio, -1.0, 1.0, out=audio)
    return audio.astype(np.float32, copy=False)


def init_deepfilternet(model_dir: Path, *, load_checkpoint: bool = True) -> tuple[Any, Any]:
    """DeepFilterNet's ``init_df`` for ``model_dir``: the model and its DF state.

    ``log_level="NONE"`` matters: at any other level DeepFilterNet's
    ``init_logger`` logs the git commit it runs from by calling ``git``, and
    the worker image has no git, so loading would fail with FileNotFoundError.
    With ``load_checkpoint=False`` the model is built from ``config.ini`` with
    random weights, which ``check_deepfilternet_init`` uses to exercise this
    path without the staged model.
    """
    from df.enhance import init_df

    model, state, _ = init_df(
        str(model_dir),
        post_filter=False,
        log_level="NONE",
        log_file=None,
        config_allow_defaults=True,
        epoch="best" if load_checkpoint else "none",
    )
    return model, state


def check_deepfilternet_init() -> None:
    """Initialise DeepFilterNet as the worker does, without the staged model.

    The image build runs this with ``git`` off the PATH, so a change that makes
    loading shell out again fails the build rather than every enhance job.
    """
    import tempfile

    with tempfile.TemporaryDirectory() as model_dir:
        # An empty config.ini means DeepFilterNet's default settings; no
        # checkpoint is loaded.
        (Path(model_dir) / "config.ini").touch()
        model, _ = init_deepfilternet(Path(model_dir), load_checkpoint=False)
    if model is None:
        raise RuntimeError("DeepFilterNet did not initialise")


class DeepFilterNetDenoiser:
    """DeepFilterNet3, loaded once and run one chunk at a time.

    ``model_dir`` holds ``config.ini`` and ``checkpoints/`` as unpacked from the
    pinned ``DeepFilterNet3.zip``. Nothing is downloaded at runtime.
    """

    sample_rate = MODEL_SAMPLE_RATE

    def __init__(self, model_dir: Path, device: str = "cpu", threads: int | None = None) -> None:
        self._model_dir = Path(model_dir)
        self._device = device
        self._threads = threads
        self._model: Any = None
        self._state: Any = None
        self._enhance: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        for relative in DEEPFILTERNET_FILES:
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
        # DeepFilterNet picks its device itself: CUDA when one is visible (the
        # GPU task), otherwise the CPU.
        from df.enhance import enhance

        model, state = init_deepfilternet(self._model_dir)
        model.eval()
        self._model, self._state, self._enhance = model, state, enhance
        logger.info("DeepFilterNet3 loaded from %s", self._model_dir)

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._model is None:
            raise RuntimeError("DeepFilterNet is not loaded")
        import torch

        tensor = torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).unsqueeze(0)
        with self._lock, torch.inference_mode():
            cleaned = self._enhance(self._model, self._state, tensor, pad=True)
        return cleaned.squeeze(0).detach().cpu().numpy().astype(np.float32)


def create_denoiser(model_dir: Path, device: str = "cpu", threads: int | None = None) -> Denoiser:
    """The denoiser for ``mode``'s model directory (MODEL_DIR/deepfilternet/DeepFilterNet3)."""
    return DeepFilterNetDenoiser(Path(model_dir) / DEEPFILTERNET_DIR, device=device, threads=threads)
