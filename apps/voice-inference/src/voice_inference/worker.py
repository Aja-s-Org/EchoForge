"""ECS job entrypoint: one voice clone, or one enhancement (#162), per task.

    python -m voice_inference.worker

``JOB_ID`` comes from the container override; ECS provides the execution
identity and optional part index. The job claims its document before loading
models; a lost claim publishes nothing and exits successfully so ECS does not
retry a job that another execution already owns.
"""

from __future__ import annotations

import logging
import os
import tempfile
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from .assemble import join_wavs, read_wav, wav_bytes
from .config import Settings
from .deadline import Deadline, TerminalGuard, timeout_error
from .engine import (
    DEFAULT_CFG_WEIGHT,
    DEFAULT_EXAGGERATION,
    ChatterboxEngine,
    CloneRequest,
    Engine,
    cpu_limit,
)
from .enhance import (
    DEFAULT_MODE,
    ENHANCE_MODEL_SUBDIRS,
    ENHANCE_MODES,
    MODEL_SAMPLE_RATE,
    Denoiser,
    chunking_for_mode,
    clean_sample_file,
    create_denoiser,
    duration_limit_seconds,
    enhance_file,
)
from .events import EventEmitter, JobEvent, JobEventPublisher, create_event_publisher
from .heartbeat import Heartbeat
from .job_watch import JobCancelledError, JobWatch
from .job_store import TERMINAL_STATUSES, JobStore, create_job_store
from .model_store import sync_models, sync_models_except
from .sample_store import SampleStorage, sample_storage_from_env

logger = logging.getLogger(__name__)

EngineFactory = Callable[[], Engine]
# Loads the enhancement model for a mode (#162).
EnhancerFactory = Callable[[str], Denoiser]


def _safe_error(error: BaseException, secrets: list[str]) -> str:
    """Keep request text out of event errors and logs."""
    message = str(error) or "no message"
    for secret in secrets:
        if secret:
            message = message.replace(secret, "[redacted]")
    return f"{type(error).__name__}: {message[:500]}"


def _set_stage(emitter: EventEmitter, status: str) -> None:
    """Publish a stage change; #32's event handler owns the job document."""
    emitter.emit(status)


class ProgressReporter:
    """Throttled progress callback for one clone, counted in text pieces."""

    def __init__(
        self,
        emitter: EventEmitter,
        min_interval_seconds: float = 3.0,
    ) -> None:
        self._emitter = emitter
        self._min_interval = max(0.0, min_interval_seconds)
        self._last_at: float | None = None
        self._last: tuple[int, int] | None = None

    def report(self, current: int, total: int) -> None:
        if total <= 0:
            return
        # Finished chunks: 0 before the first one is done (#132), which also
        # tells the API the part's chunk count early.
        current = min(max(0, current), total)
        if self._last == (current, total):
            return

        now = time.monotonic()
        is_final = current == total
        if (
            not is_final
            and self._last_at is not None
            and now - self._last_at < self._min_interval
        ):
            return
        self._last_at = now
        self._last = (current, total)

        # This callback runs on the generation thread; the emitter keeps a
        # single publisher thread so these events stay ordered.
        self._emitter.emit("generating", current=current, total=total)

    def finish(self) -> None:
        """Always end generation with n/n, even if the hook saw no chunks."""
        total = self._last[1] if self._last else 1
        self.report(total, total)


class _DroppingPublisher:
    """Used only when SQS cannot be configured after a successful claim."""

    def publish(self, event: JobEvent) -> None:
        raise RuntimeError("Job event publisher is unavailable")


def _report_failure(
    emitter: EventEmitter, store: JobStore, job_id: str, error: str
) -> None:
    """Publish ``failed``; write it to the store only if the publish fails."""
    if emitter.emit("failed", error=error, terminal=True):
        return
    try:
        written = store.update(
            job_id,
            {
                "status": "failed",
                "progress": {"stage": "failed"},
                "error": error,
                "completedAt": _utc_now_iso(),
            },
            unless_terminal=True,
        )
        if written is None:
            logger.info("Job %s was already finished; not writing failed", job_id)
    except Exception:
        # No exception details: a validation error could echo the document.
        logger.error("Could not write failed status for job %s", job_id)


def audio_duration_ms(audio: np.ndarray, sample_rate: int) -> int | None:
    """Length of generated audio in whole milliseconds, for credits (#115)."""
    if sample_rate <= 0:
        return None
    return int(round(len(audio) * 1000 / sample_rate))


def _report_completed(
    emitter: EventEmitter,
    store: JobStore,
    job_id: str,
    output_file: str,
    duration_ms: int | None = None,
    samples: SampleStorage | None = None,
    sample_cleanup_duration_ms: int | None = None,
) -> None:
    """Publish ``completed``; write it to the store only if the publish fails.

    Events are the source of truth, so the document is only written here as a
    fallback when the terminal event could not be published. ``duration_ms``
    is the result's length; the API settles the clone's credits to it (#115).

    The fallback never overwrites a job that is already terminal (#132): a job
    another part or the sweep failed stays failed, and the result this task
    uploaded is deleted, as the API's cleanup may have run before it existed.
    """
    if emitter.emit(
        "completed",
        outputFile=output_file,
        durationMs=duration_ms,
        sampleCleanupDurationMs=sample_cleanup_duration_ms,
        terminal=True,
    ):
        return
    fields: dict[str, Any] = {
        "status": "completed",
        "progress": {"stage": "completed"},
        "outputFile": output_file,
        "completedAt": _utc_now_iso(),
    }
    if duration_ms is not None:
        fields["audioDurationMs"] = duration_ms
    if sample_cleanup_duration_ms is not None:
        fields["sampleCleanupDurationMs"] = sample_cleanup_duration_ms
    if store.update(job_id, fields, unless_terminal=True) is not None:
        return
    logger.info("Job %s was already finished; not writing completed", job_id)
    if samples is not None:
        _delete_quietly(samples, job_id, output_file)


def _delete_quietly(samples: SampleStorage, job_id: str, key: str) -> None:
    try:
        samples.delete(key)
    except Exception:
        logger.warning(
            "Could not delete %s of failed job %s; the bucket lifecycle removes it",
            key,
            job_id,
        )


def _upload_while_alive(
    watch: JobWatch, samples: SampleStorage, job_id: str, key: str, data: bytes
) -> None:
    """Upload a part or result only while the job is alive (#132).

    The job is read just before the upload, so a failed job never uploads,
    and just after it: if the job failed during the upload, this task deletes
    what it wrote. Together with the API's cleanup, which lists the job's
    files only after the job is marked failed, no late object survives: either
    the object existed when cleanup listed (and cleanup deletes it), or the
    failure was written before the read after the upload (and this deletes
    it). Raises ``JobCancelledError`` in both "failed" cases.
    """
    watch.check(force=True)
    samples.upload(key, data, "audio/wav")
    try:
        watch.check(force=True)
    except JobCancelledError:
        _delete_quietly(samples, job_id, key)
        raise


def _finish_part(
    job_id: str,
    part: int,
    audio: np.ndarray,
    sample_rate: int,
    emitter: EventEmitter,
    store: JobStore,
    samples: SampleStorage,
    watch: JobWatch,
) -> tuple[str, int | None] | None:
    """Upload one part of a split clone (#52); join the parts if it was last.

    Returns the joined result's key and length in milliseconds for the task
    that joined the parts, and None for every other part. ``partCompleted``
    is awaited before the part is recorded, so the API counts this part as
    done before ``completed``. Both uploads check the job first and after
    (#132), so a failed job gets no part file and no joined result.
    """
    _set_stage(emitter, "uploading")
    part_file = f"voice_results/{job_id}-part{part}.wav"
    _upload_while_alive(watch, samples, job_id, part_file, wav_bytes(audio, sample_rate))
    emitter.emit("partCompleted", terminal=True)
    if not store.record_part_output(job_id, part, part_file):
        return None

    logger.info("Job %s: part %d finished last; joining the parts", job_id, part)
    _set_stage(emitter, "uploading")
    try:
        outputs = (store.get(job_id) or {}).get("partOutputs") or {}
    except Exception:
        raise RuntimeError("Voice job document could not be read") from None
    decoded: list[tuple[np.ndarray, int]] = []
    for index in range(len(outputs)):
        if index == part:
            decoded.append((audio, sample_rate))
            continue
        key = outputs.get(str(index))
        if not key:
            raise RuntimeError(f"part {index} has no recorded output")
        decoded.append(read_wav(samples.download(str(key))))
    joined, rate = join_wavs(decoded)
    output_file = f"voice_results/{job_id}-{int(time.time() * 1000)}.wav"
    _upload_while_alive(watch, samples, job_id, output_file, wav_bytes(joined, rate))
    return output_file, audio_duration_ms(joined, rate)


def _exit_process(code: int) -> None:
    """Exit at once from the deadline thread; generation cannot be interrupted."""
    logging.shutdown()
    os._exit(code)


# Clone jobs clean samples with the denoise model (DeepFilterNet3) but never
# use the other enhancement models, which are hundreds of MB each (#169).
CLONE_SKIPPED_MODEL_DIRS = frozenset(
    subdir for subdir in ENHANCE_MODEL_SUBDIRS.values() if subdir != ENHANCE_MODEL_SUBDIRS["denoise"]
)


def prepare_engine(
    settings: Settings,
    sync: Callable[[str, Path], int] = sync_models_except(CLONE_SKIPPED_MODEL_DIRS),
) -> Engine:
    """Copy the clone models when configured, then load them from the local directory.

    Everything under MODEL_BUCKET is copied except CLONE_SKIPPED_MODEL_DIRS.
    """
    if settings.model_bucket:
        count = sync(settings.model_bucket, settings.model_dir)
        logger.info("Synced %d model files from %s", count, settings.model_bucket)
    engine = ChatterboxEngine(settings)
    engine.load()
    return engine


def prepare_enhancer(
    settings: Settings,
    mode: str,
    sync: Callable[[str, Path], int] = sync_models,
) -> Denoiser:
    """Copy and load only the selected enhancement model (#162/#168/#169), never Chatterbox.

    Only the mode's own directory of the models prefix is copied
    (``ENHANCE_MODEL_SUBDIRS``), instead of the 3 GB the clone worker needs.
    """
    if mode not in ENHANCE_MODES:
        raise ValueError(f"Unknown enhancement mode: {mode}")
    subdir = ENHANCE_MODEL_SUBDIRS[mode]
    if settings.model_bucket:
        uri = f"{settings.model_bucket.rstrip('/')}/{subdir}"
        count = sync(uri, settings.model_dir / subdir)
        logger.info("Synced %d enhancement model files from %s", count, uri)
    denoiser = create_denoiser(settings.model_dir, device=settings.device, threads=cpu_limit(), mode=mode)
    denoiser.load()
    return denoiser


def _run_enhancement(
    job_id: str,
    current: Mapping[str, Any],
    emitter: EventEmitter,
    store: JobStore,
    samples: SampleStorage,
    watch: JobWatch,
    guard: TerminalGuard,
    settings: Settings,
    enhancer_factory: EnhancerFactory,
    progress_interval_seconds: float,
) -> int:
    """The enhancement job kind (#162): clean up ``voiceSampleFile`` and upload it.

    Progress is reported in chunks like a clone's. Credits settle to the
    recording's length (``durationMs`` on completed), and a recording much
    longer than the length credits were reserved for fails instead.
    """
    options = current.get("enhancement")
    if not isinstance(options, Mapping):
        raise ValueError("Enhancement job has no enhancement settings")
    mode = str(options.get("mode") or DEFAULT_MODE)
    if mode not in ENHANCE_MODES:
        raise ValueError(f"Unknown enhancement mode: {mode}")
    declared = float(options.get("durationSeconds") or 0)
    if declared <= 0:
        raise ValueError("Enhancement job has no durationSeconds")
    output_rate = int(options.get("sampleRate") or MODEL_SAMPLE_RATE)

    denoiser = enhancer_factory(mode)
    watch.check(force=True)

    with tempfile.TemporaryDirectory(prefix="voice-enhance-") as work_dir:
        key = current.get("voiceSampleFile")
        if not key:
            raise ValueError("Job has no voiceSampleFile")
        suffix = Path(str(key)).suffix.lower() or ".wav"
        path = Path(work_dir) / f"recording{suffix}"
        data = samples.download(str(key))
        if len(data) > settings.max_sample_bytes:
            raise ValueError("Recording exceeds the configured limit")
        path.write_bytes(data)
        del data

        progress = ProgressReporter(emitter, progress_interval_seconds)

        def on_chunk(done: int, total: int) -> None:
            # Between chunks: stop here if the job failed elsewhere (#132).
            watch.check()
            progress.report(done, total)

        result = enhance_file(
            path,
            denoiser,
            output_sample_rate=output_rate,
            chunking=chunking_for_mode(mode),
            progress=on_chunk,
            max_duration_seconds=duration_limit_seconds(declared),
        )
    if guard.owner is not None:
        guard.timed_out_done.wait()
        return 1
    watch.check(force=True)
    progress.finish()

    _set_stage(emitter, "uploading")
    output_file = f"voice_results/{job_id}-{int(time.time() * 1000)}.wav"
    _upload_while_alive(
        watch, samples, job_id, output_file, wav_bytes(result.audio, result.sample_rate)
    )
    if not guard.take("worker"):
        guard.timed_out_done.wait()
        return 1
    _report_completed(
        emitter, store, job_id, output_file, result.input_duration_ms, samples
    )
    return 0


def _execute_claimed_job(
    job_id: str,
    execution_name: str,
    store: JobStore,
    publisher: JobEventPublisher,
    samples: SampleStorage,
    engine_factory: EngineFactory,
    settings: Settings,
    *,
    heartbeat_interval_seconds: float = 30.0,
    progress_interval_seconds: float = 3.0,
    publish_attempts: int = 3,
    retry_delay_seconds: float = 1.0,
    deadline_seconds: float | None = None,
    exit_process: Callable[[int], None] = _exit_process,
    part: int | None = None,
    status_check_seconds: float = 10.0,
    enhancer_factory: EnhancerFactory | None = None,
) -> int:
    watch = JobWatch(store, job_id, min_interval_seconds=status_check_seconds)
    emitter = EventEmitter(
        publisher,
        job_id,
        execution_name,
        attempts=publish_attempts,
        retry_delay_seconds=retry_delay_seconds,
        min_progress_interval_seconds=progress_interval_seconds,
        part=part,
    )
    heartbeat: Heartbeat | None = None
    current: dict[str, Any] = {}
    secrets: list[str] = []
    exit_code = 1
    guard = TerminalGuard()
    deadline: Deadline | None = None

    def on_deadline() -> None:
        if not guard.take("deadline"):
            return
        assert deadline is not None
        error = timeout_error(deadline.seconds)
        try:
            logger.error("Voice job %s stopped at its deadline: %s", job_id, error)
            _report_failure(emitter, store, job_id, error)
        finally:
            guard.timed_out_done.set()
            exit_process(1)

    try:
        if deadline_seconds:
            deadline = Deadline(deadline_seconds, on_deadline)
            deadline.start()
        # A part beats under its own key (#132); every beat also tells the
        # watch whether the job failed elsewhere.
        heartbeat = Heartbeat(
            store,
            job_id,
            heartbeat_interval_seconds,
            part=part,
            on_status=watch.note_status,
        )
        heartbeat.start()
        try:
            current = store.get(job_id) or {}
        except Exception:
            # A schema error can echo the document, including request text.
            raise RuntimeError("Voice job document could not be read") from None
        if current.get("kind") == "enhance":
            # The enhancement job kind (#162): same claim, heartbeat, deadline,
            # events and failure handling, but no Chatterbox.
            if part is not None:
                raise ValueError("An enhancement job has no parts")
            _set_stage(emitter, "running")
            exit_code = _run_enhancement(
                job_id,
                current,
                emitter,
                store,
                samples,
                watch,
                guard,
                settings,
                enhancer_factory or (lambda mode: prepare_enhancer(settings, mode)),
                progress_interval_seconds,
            )
            return exit_code
        text = str(current.get("transcription") or "")
        if part is not None:
            part_texts = current.get("partTexts") or []
            if not 0 <= part < len(part_texts):
                raise ValueError(f"Job has no text for part {part}")
            text = str(part_texts[part])
        secrets = [str(current.get("transcription") or ""), text]
        _set_stage(emitter, "running")

        cleanup = current.get("sampleCleanup")
        if cleanup is not None and not isinstance(cleanup, Mapping):
            raise ValueError("Invalid sample cleanup settings")
        engine: Engine | None = None
        if cleanup is None:
            engine = engine_factory()
            # Loading the model takes minutes; don't start on a job that failed.
            watch.check(force=True)

        sample_cleanup_duration_ms: int | None = None
        with tempfile.TemporaryDirectory(prefix="voice-job-") as work_dir:
            sample_key = current.get("voiceSampleFile")
            if not sample_key:
                raise ValueError("Job has no voiceSampleFile")
            suffix = Path(str(sample_key)).suffix.lower() or ".wav"
            sample_path = Path(work_dir) / f"sample{suffix}"
            sample_bytes = samples.download(str(sample_key))
            if len(sample_bytes) > settings.max_sample_bytes:
                raise ValueError("Voice sample exceeds the configured limit")
            sample_path.write_bytes(sample_bytes)
            del sample_bytes

            if isinstance(cleanup, Mapping):
                if cleanup.get("mode") != "denoise":
                    raise ValueError("Unknown sample cleanup mode")
                denoiser = (enhancer_factory or (lambda mode: prepare_enhancer(settings, mode)))(
                    "denoise"
                )
                cleaned = clean_sample_file(sample_path, denoiser)
                sample_cleanup_duration_ms = cleaned.input_duration_ms
                cleaned_path = Path(work_dir) / "cleaned-sample.wav"
                sf.write(
                    str(cleaned_path),
                    cleaned.audio,
                    cleaned.sample_rate,
                    format="WAV",
                    subtype="PCM_16",
                )
                sample_path = cleaned_path
                del denoiser, cleaned

            if isinstance(cleanup, Mapping):
                # Loading Chatterbox takes minutes; finish optional cleanup
                # first so the two model sets are not resident together.
                watch.check(force=True)
                engine = engine_factory()
                watch.check(force=True)
            if engine is None:
                raise RuntimeError("The clone engine was not prepared")

            progress = ProgressReporter(emitter, progress_interval_seconds)

            def on_chunk(current_chunk: int, total_chunks: int) -> None:
                # Between chunks: stop here if the job failed elsewhere (#132).
                watch.check()
                progress.report(current_chunk, total_chunks)

            result = engine.clone(
                CloneRequest(
                    sample_path=sample_path,
                    text=text,
                    language=str(current.get("language") or "en"),
                    exaggeration=_job_number(current, "expressiveness", DEFAULT_EXAGGERATION),
                    cfg_weight=_job_number(current, "pacing", DEFAULT_CFG_WEIGHT),
                    progress=on_chunk,
                )
            )
            if guard.owner is not None:
                # The deadline has reported the timeout; don't upload a result.
                guard.timed_out_done.wait()
                return 1
            # Don't upload a part or result for a job that failed meanwhile.
            watch.check(force=True)
            progress.finish()

            if part is not None:
                joined = _finish_part(
                    job_id,
                    part,
                    result.audio,
                    result.sample_rate,
                    emitter,
                    store,
                    samples,
                    watch,
                )
                if not guard.take("worker"):
                    guard.timed_out_done.wait()
                    return 1
                if joined is None:
                    # Another part finishes last and joins the result.
                    return 0
                joined_file, joined_ms = joined
                _report_completed(
                    emitter,
                    store,
                    job_id,
                    joined_file,
                    joined_ms,
                    samples,
                    sample_cleanup_duration_ms,
                )
                return 0

            _set_stage(emitter, "uploading")
            output_file = f"voice_results/{job_id}-{int(time.time() * 1000)}.wav"
            _upload_while_alive(
                watch,
                samples,
                job_id,
                output_file,
                wav_bytes(result.audio, result.sample_rate),
            )

            if not guard.take("worker"):
                # The deadline fired during upload and is reporting the timeout.
                guard.timed_out_done.wait()
                return 1
            _report_completed(
                emitter,
                store,
                job_id,
                output_file,
                audio_duration_ms(result.audio, result.sample_rate),
                samples,
                sample_cleanup_duration_ms,
            )
            exit_code = 0
    except JobCancelledError:
        # Another part or the sweep already failed the job, and the API is
        # cleaning up: publish nothing and exit quietly.
        if not guard.take("worker"):
            guard.timed_out_done.wait()
            return 1
        logger.info(
            "Voice job %s%s stopped: the job failed elsewhere",
            job_id,
            f" part {part}" if part is not None else "",
        )
        exit_code = 0
    except Exception as error:
        if not guard.take("worker"):
            guard.timed_out_done.wait()
            return 1
        safe_error = _safe_error(error, secrets)
        _report_failure(emitter, store, job_id, safe_error)
        logger.error("Voice job %s failed: %s", job_id, safe_error)
    finally:
        if deadline is not None:
            deadline.cancel()
        if heartbeat is not None:
            heartbeat.stop()
        emitter.close()

    return exit_code


def _job_number(job: Mapping[str, Any], key: str, default: float) -> float:
    """A slider value from the job (#121), or its default for older jobs."""
    value = job.get(key)
    return default if value is None else float(value)


def _utc_now_iso() -> str:
    from datetime import datetime, timezone

    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def run_job(
    job_id: str,
    execution_name: str,
    store: JobStore,
    publisher: JobEventPublisher,
    samples: SampleStorage,
    engine_factory: EngineFactory,
    settings: Settings,
    *,
    task_index: int = 0,
    **options: Any,
) -> int:
    """Claim first; a lost claim intentionally returns 0 without events.

    A split clone (#52) runs as one execution with a task per part: each task
    claims the part at its ``PART_INDEX``.
    """
    try:
        part_count = len((store.get(job_id) or {}).get("partTexts") or [])
    except Exception:
        # The claim below reads the document again and reports what is wrong.
        part_count = 0
    if part_count:
        if not store.claim_part(job_id, execution_name, task_index):
            logger.info(
                "Part %d of job %s was already claimed or the job finished; exiting",
                task_index,
                job_id,
            )
            return 0
        return _execute_claimed_job(
            job_id,
            execution_name,
            store,
            publisher,
            samples,
            engine_factory,
            settings,
            part=task_index,
            **options,
        )
    if task_index > 0:
        logger.info("Job %s is not split; task %d has nothing to do", job_id, task_index)
        return 0
    if not store.claim(job_id, execution_name):
        logger.info("Job %s was already claimed or finished; exiting", job_id)
        return 0
    return _execute_claimed_job(
        job_id,
        execution_name,
        store,
        publisher,
        samples,
        engine_factory,
        settings,
        **options,
    )


def _positive_float(env: Mapping[str, str], name: str, default: float) -> float:
    try:
        value = float(env.get(name, default))
    except ValueError:
        logger.warning("Ignoring invalid %s; using %s", name, default)
        return default
    return value if value > 0 else default


def _optional_seconds(env: Mapping[str, str], name: str) -> float | None:
    raw = env.get(name, "").strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        logger.warning("Ignoring invalid %s", name)
        return None
    return value if value > 0 else None


def main(argv: list[str] | None = None) -> int:
    # The deadline counts from process start, the closest the worker can get
    # to the start of the ECS task.
    started = time.monotonic()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    del argv  # reserved for a local `--job-id` override
    env = os.environ
    job_id = env.get("JOB_ID", "").strip()
    execution_name = (
        env.get("VOICE_JOB_EXECUTION_NAME")
        or ""
    ).strip()
    if not job_id or not execution_name:
        logger.error("JOB_ID and VOICE_JOB_EXECUTION_NAME are required")
        return 2

    settings = Settings.from_env()
    store = create_job_store(env)

    if _enabled(env, "ECS_LAUNCH_GATE") and not _wait_for_ecs_launch(
        job_id,
        store,
        env.get("ECS_LAUNCH_ID", "").strip(),
        timeout_seconds=_positive_float(env, "ECS_LAUNCH_WAIT_SECONDS", 300.0),
    ):
        logger.info("ECS launch for job %s was not committed; exiting", job_id)
        return 0

    try:
        publisher = create_event_publisher(env)
    except Exception:
        # No exception details: a client error could echo configuration.
        logger.error("Job events publisher unavailable for job %s", job_id)
        publisher = _DroppingPublisher()
    samples = sample_storage_from_env(env)

    def engine_factory() -> Engine:
        return prepare_engine(settings)

    deadline_seconds = _optional_seconds(env, "VOICE_JOB_DEADLINE_SECONDS")
    if deadline_seconds is not None:
        deadline_seconds = max(1.0, deadline_seconds - (time.monotonic() - started))

    return run_job(
        job_id,
        execution_name,
        store,
        publisher,
        samples,
        engine_factory,
        settings,
        heartbeat_interval_seconds=_positive_float(
            env, "VOICE_JOB_HEARTBEAT_SECONDS", 30.0
        ),
        progress_interval_seconds=_positive_float(
            env, "JOB_EVENT_MIN_INTERVAL_SECONDS", 3.0
        ),
        publish_attempts=3,
        retry_delay_seconds=1.0,
        deadline_seconds=deadline_seconds,
        task_index=_task_index(env),
        status_check_seconds=_positive_float(env, "VOICE_JOB_STATUS_CHECK_SECONDS", 10.0),
    )


def _task_index(env: Mapping[str, str]) -> int:
    # ECS RunTask starts one task per split part and explicitly overrides this
    # value.
    raw = env.get("PART_INDEX", "0") or "0"
    try:
        return max(0, int(raw))
    except ValueError:
        logger.warning("Ignoring invalid task index %r", raw)
        return 0


def _enabled(env: Mapping[str, str], name: str) -> bool:
    return env.get(name, "").strip().lower() in {"1", "true", "yes"}


def _wait_for_ecs_launch(
    job_id: str,
    store: JobStore,
    launch_id: str,
    *,
    timeout_seconds: float,
) -> bool:
    """Wait until the API has launched every part before any worker can claim.

    RunTask is called once per part so each ECS task can receive its own
    PART_INDEX. This gate prevents a partially successful multi-call launch
    from letting early tasks claim work before later RunTask calls succeed.
    """
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        try:
            job = store.get(job_id)
        except Exception:
            logger.warning("Could not read ECS launch state for job %s", job_id)
            time.sleep(1.0)
            continue
        if not job or job.get("status") in TERMINAL_STATUSES:
            return False
        # The first part to claim moves the job to running and makes this
        # launch its owner. Later parts of the same launch must still pass,
        # or a split clone runs one part and waits forever for the rest.
        if job.get("status") != "dispatched" and job.get("executionName") != launch_id:
            return False
        metadata = job.get("metadata")
        launch = metadata.get("ecsLaunch") if isinstance(metadata, dict) else None
        if not isinstance(launch, dict) or launch.get("launchId") != launch_id:
            return False
        state = launch.get("state")
        if state == "ready":
            return True
        if state == "aborted":
            return False
        time.sleep(1.0)
    logger.error("Timed out waiting for ECS launch commit for job %s", job_id)
    return False


if __name__ == "__main__":
    raise SystemExit(main())
