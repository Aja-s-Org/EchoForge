"""Voice enhancement (#162): clean up a recording without cloning it.

The only mode so far is ``denoise``, DeepFilterNet3 (MIT or Apache-2.0, code
and weights; pinned in ``models.json``). Its network runs at 48 kHz, so input
is mixed down to mono and resampled to 48 kHz first, and the result is
resampled to the rate the caller asked for.

``strong_denoise`` (#168) uses MossFormer2_SE_48K at 48 kHz for heavy noise.

``restore`` (#170) uses Resemble Enhance to denoise and regenerate speech detail
at 44.1 kHz.

``remove_music`` (#169) keeps the voice and drops background music with
Kimberley Jensen's Mel-Band RoFormer vocal model (MIT weights, ZFTurbo's MIT
code in ``roformer/``), at 44.1 kHz. It uses the same chunks as below, and
within each chunk the model's own 8 s segments, crossfaded over 0.8 s
(``separate_segments``).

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

# Modes the API accepts (voice-constants.ts ENHANCE_MODES).
ENHANCE_MODES = ("denoise", "strong_denoise", "remove_music", "restore")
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
# remove_music (#169): Kimberley Jensen's Mel-Band RoFormer vocal checkpoint.
MELBAND_ROFORMER_DIR = Path("melbandroformer")
MELBAND_ROFORMER_FILES = (Path("MelBandRoformer.ckpt"),)

# MossFormer2_SE_48K (#168): stronger denoise for heavy/non-stationary noise.
MOSSFORMER2_DIR = Path("mossformer2_se")
MOSSFORMER2_FILES = (Path("last_best_checkpoint.pt"),)
MOSSFORMER2_SAMPLE_RATE = 48_000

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

# The directory under MODEL_DIR (and the models bucket) that a mode's job
# copies, so a job only copies its own mode's weights.
ENHANCE_MODEL_SUBDIRS = {
    "denoise": DEEPFILTERNET_DIR.parts[0],
    "strong_denoise": MOSSFORMER2_DIR.parts[0],
    "remove_music": MELBAND_ROFORMER_DIR.parts[0],
    "restore": RESTORE_DIR.parts[0],
}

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


def create_denoiser(
    model_dir: Path, device: str = "cpu", threads: int | None = None, mode: str = DEFAULT_MODE
) -> Denoiser:
    """The processor for ``mode``, loading from its directory under ``model_dir``."""
    if mode == "denoise":
        return DeepFilterNetDenoiser(Path(model_dir) / DEEPFILTERNET_DIR, device=device, threads=threads)
    if mode == "strong_denoise":
        return MossFormer2SEDenoiser(Path(model_dir) / MOSSFORMER2_DIR, device=device, threads=threads)
    if mode == "remove_music":
        return MelBandRoformerSeparator(Path(model_dir) / MELBAND_ROFORMER_DIR, device=device, threads=threads)
    if mode == "restore":
        return ResembleEnhanceRestorer(Path(model_dir) / RESTORE_DIR, device=device, threads=threads)
    raise ValueError(f"Unknown enhancement mode: {mode}")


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
        from .roformer.mel_band_roformer import MelBandRoformer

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

        from .mossformer2_se.mossformer2_se_wrapper import TestNet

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
        from .mossformer2_se.mossformerm import decode_one_audio_mossformer2_se_48k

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

        from .resemble_enhance.enhancer.enhancer import Enhancer
        from .resemble_enhance.enhancer.hparams import HParams
        from .resemble_enhance.inference import inference_chunk, remove_weight_norm_recursively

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


def chunking_for_mode(mode: str) -> ChunkSettings:
    if mode == "strong_denoise":
        # The model internally windows recordings longer than 20 s (4 s
        # windows, 3 s stride). Keep each outer chunk <=20 s and crossfade
        # adjacent chunks, bounding memory on long recordings.
        return ChunkSettings(chunk_seconds=19.0, warmup_seconds=0.0, crossfade_seconds=1.0)
    if mode == "restore":
        # Upstream uses 30 s segments with a 1 s overlap. Each chunk here is
        # at most 30 s, and overlap_add discards the overlap as it proceeds.
        return ChunkSettings(chunk_seconds=29.0, warmup_seconds=0.0, crossfade_seconds=1.0)
    return ChunkSettings()
