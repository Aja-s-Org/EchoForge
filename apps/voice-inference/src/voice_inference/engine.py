"""F5-TTS wrapper used by the HTTP app."""

from __future__ import annotations

import contextlib
import io
import logging
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Protocol

import numpy as np
import soundfile as sf

from .config import Settings

logger = logging.getLogger(__name__)

# F5-TTS 1.1.23 clips its reference audio to about this many seconds.
REFERENCE_MAX_SECONDS = 12.0


def transcript_for_reference(sample_path: Path, transcript: str) -> str:
    """Drop a supplied transcript when its sample is longer than F5-TTS's clip.

    Long audio is clipped to roughly 12 seconds while the caller's transcript
    would otherwise be kept in full, producing a fast, garbled result. The
    inference layer transcribes the clip instead when we drop the transcript.
    """
    supplied = (transcript or "").strip()
    if not supplied:
        return ""
    try:
        duration = sf.info(str(sample_path)).duration
    except Exception:
        # An unverifiable duration cannot prove the transcript matches the
        # ~12s clip, so drop it and let inference transcribe the clip instead.
        logger.warning(
            "Dropping sampleTranscript: sample duration could not be verified"
        )
        return ""
    if duration > REFERENCE_MAX_SECONDS:
        logger.warning(
            "Dropping sampleTranscript: %.1fs sample exceeds the %.0fs F5-TTS reference",
            duration,
            REFERENCE_MAX_SECONDS,
        )
        return ""
    return supplied


class EngineNotReadyError(RuntimeError):
    """Raised when a clone is requested before the model has loaded."""


ProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True)
class CloneRequest:
    sample_path: Path
    text: str
    sample_transcript: str | None = None
    speed: float = 1.0
    progress: ProgressCallback | None = None


@dataclass(frozen=True)
class CloneResult:
    audio: np.ndarray
    sample_rate: int


class Engine(Protocol):
    @property
    def ready(self) -> bool: ...

    def load(self) -> None: ...

    def prepare_reference(
        self,
        sample_path: Path,
        ref_text: str = "",
        language: str | None = None,
    ) -> tuple[Path, str]: ...

    def clone(self, request: CloneRequest) -> CloneResult: ...


class ProgressHook:
    """Minimal ``progress.tqdm`` object understood by pinned F5-TTS."""

    def __init__(self, callback: ProgressCallback) -> None:
        self._callback = callback

    def tqdm(self, iterable: Iterable[Any]) -> Iterable[Any]:
        """Report finished chunks only.

        F5-TTS iterates the chunk futures and calls ``future.result()`` after
        each yield, so chunk k is done only once the consumer asks for the
        next item. The callback runs before every yield with the chunks done
        so far (0 before the first), which is also where the worker checks
        whether the job failed elsewhere, and once more after the last chunk.
        """
        try:
            total = len(iterable)  # type: ignore[arg-type]
        except TypeError:
            total = 0
        done = 0
        for item in iterable:
            self._callback(done, total)
            yield item
            done += 1
        self._callback(done, total)


class SerialChunkPool(ThreadPoolExecutor):
    """F5-TTS's chunk pool, limited to one chunk at a time.

    When the progress callback raises between chunks (the job failed
    elsewhere, #132), the chunks not started yet are cancelled instead of run:
    the stock ``__exit__`` would wait for every queued chunk to finish.
    """

    def __init__(self, *_args: Any, **_kwargs: Any) -> None:
        super().__init__(max_workers=1)

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        self.shutdown(wait=True, cancel_futures=exc_type is not None)
        return False


def _quiet(*_args: Any, **_kwargs: Any) -> None:
    """F5-TTS prints progress and the reference transcript; keep that out of logs."""


def _with_reference_punctuation(text: str) -> str:
    """Match the punctuation F5-TTS adds when it transcribes a reference."""
    text = text.strip()
    if text.endswith(". ") or text.endswith("。"):
        return text.rstrip()
    return text if text.endswith(".") else f"{text}."


class F5Engine:
    """Loads F5-TTS once and runs one clone at a time.

    The device is ``settings.device``: CPU on the Cloud Run job, CUDA on the
    Vertex AI GPU endpoint (#52). Either way requests are serialised: CPU
    inference uses every core, and two clones on one GPU only slow each other.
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
        for path in (settings.ckpt_file, settings.vocab_file, settings.vocoder_dir):
            if not path.exists():
                raise FileNotFoundError(f"Model file missing: {path}")

        # Whisper (used when a request has no sample transcript) is read from this
        # Hugging Face cache. Set before importing f5_tts, which imports transformers.
        os.environ["HF_HOME"] = str(settings.hf_home)

        import torch
        from f5_tts.api import F5TTS

        device = settings.device
        if device not in ("cpu", "cuda"):
            raise ValueError(f"VOICE_DEVICE must be cpu or cuda, not {device!r}")
        if device == "cuda":
            # Fail loudly: F5-TTS would otherwise fall back to a CPU so slow that
            # a GPU-routed clone could never finish before its deadline.
            if not torch.cuda.is_available():
                raise RuntimeError("VOICE_DEVICE is cuda but no CUDA GPU is visible")
            logger.info("Using GPU %s", torch.cuda.get_device_name(0))

        # PyTorch starts one thread per visible core, but a container's CPU limit
        # can be far below the host's core count; extra threads only contend.
        # TORCH_NUM_THREADS is set to the job's vCPU count by Terraform.
        threads = cpu_limit()
        torch.set_num_threads(threads)
        logger.info("Using %d CPU threads", threads)

        # Pinned F5-TTS 1.1.23 uses an unbounded ThreadPoolExecutor for text
        # chunks (utils_infer.py:546). Each chunk already uses PyTorch's thread
        # pool, so allow only one chunk at a time: 4 vCPU means 4 PyTorch
        # threads, not 16 contending ones.
        try:
            from f5_tts.infer import utils_infer

            utils_infer.ThreadPoolExecutor = SerialChunkPool
        except ImportError:
            pass

        logger.info("Loading %s from %s", settings.f5_model, settings.ckpt_file)
        self._tts = F5TTS(
            model=settings.f5_model,
            ckpt_file=str(settings.ckpt_file),
            vocab_file=str(settings.vocab_file),
            vocoder_local_path=str(settings.vocoder_dir),
            device=device,
        )
        logger.info("Model loaded")

    def prepare_reference(
        self,
        sample_path: Path,
        ref_text: str = "",
        language: str | None = None,
    ) -> tuple[Path, str]:
        """Clip the sample exactly as F5-TTS will, then transcribe that clip.

        Calling ``transcribe`` on the original sample leaves a long transcript
        paired with the ~12 s clip F5-TTS makes later, which speeds up speech
        and garbles it. When the job supplies a language, the helper is given a
        placeholder transcript so it only clips the audio; Whisper then runs
        once on the clip with the requested language.
        """
        if self._tts is None:
            raise EngineNotReadyError("Model is still loading")
        supplied = str(ref_text or "").strip()
        use_language = bool(language) and not supplied
        # The helper only skips its own Whisper call for non-empty ref_text.
        helper_text = "placeholder" if use_language else supplied
        with self._lock:
            try:
                from f5_tts.infer import utils_infer

                with contextlib.redirect_stdout(io.StringIO()):
                    audio_path, prepared_text = utils_infer.preprocess_ref_audio_text(
                        str(sample_path), helper_text, show_info=_quiet
                    )
                    if use_language:
                        prepared_text = self._tts.transcribe(str(audio_path), language)
                return Path(audio_path), _with_reference_punctuation(str(prepared_text))
            except Exception:
                _clear_reference_caches()
                raise

    def clone(self, request: CloneRequest) -> CloneResult:
        if self._tts is None:
            raise EngineNotReadyError("Model is still loading")
        with self._lock:
            try:
                # F5-TTS print()s the sample transcript and the text to generate;
                # keep request text out of the logs. Only one clone runs at a
                # time, so swapping the process-wide stdout here is safe.
                with contextlib.redirect_stdout(io.StringIO()):
                    arguments: dict[str, Any] = {
                        "ref_file": str(request.sample_path),
                        # An empty transcript makes F5-TTS transcribe the sample with Whisper.
                        "ref_text": request.sample_transcript or "",
                        "gen_text": request.text,
                        "speed": request.speed,
                        "show_info": _quiet,
                    }
                    if request.progress is not None:
                        arguments["progress"] = ProgressHook(request.progress)
                    audio, sample_rate, _spectrogram = self._tts.infer(**arguments)
            finally:
                _clear_reference_caches()
        return CloneResult(audio=np.asarray(audio, dtype=np.float32), sample_rate=int(sample_rate))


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


def _clear_reference_caches() -> None:
    """Drop F5-TTS's per-sample caches after each request.

    f5_tts.infer.utils_infer keeps every processed reference sample (as a temp
    file it never deletes) and every Whisper transcript in module-level dicts.
    Every sample a long-running service sees is new, so those only grow.
    """
    try:
        from f5_tts.infer import utils_infer
    except ImportError:
        return

    audio_cache = getattr(utils_infer, "_ref_audio_cache", None)
    if isinstance(audio_cache, dict):
        for path in audio_cache.values():
            try:
                os.remove(path)
            except (OSError, TypeError):
                pass
        audio_cache.clear()

    text_cache = getattr(utils_infer, "_ref_text_cache", None)
    if isinstance(text_cache, dict):
        text_cache.clear()
