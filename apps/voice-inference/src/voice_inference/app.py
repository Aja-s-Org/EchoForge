"""HTTP API for voice cloning.

GET  /health     200 once the model is loaded, 503 while loading or after a failed load
POST /v1/clone   multipart form: voice_sample (audio file), text, optional
                 language, expressiveness and pacing. Returns the generated
                 speech as a 16-bit WAV file. sample_transcript and speed are
                 still accepted from older callers but have no effect (#121).
POST /v1/enhance multipart form: audio (audio file), optional mode (denoise),
                 sample_rate and max_duration_seconds. Returns the enhanced
                 recording as a 16-bit WAV file, with X-Input-Duration-Ms
                 (#162). The enhancement model loads on first use.
"""

from __future__ import annotations

import io
import logging
import tempfile
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response

from .config import Settings
from .engine import (
    DEFAULT_CFG_WEIGHT,
    DEFAULT_EXAGGERATION,
    ChatterboxEngine,
    CloneRequest,
    Engine,
    EngineNotReadyError,
    check_clone_settings,
    cpu_limit,
)
from .enhance import (
    DEFAULT_MODE,
    ENHANCE_MODES,
    OUTPUT_SAMPLE_RATES,
    Denoiser,
    RecordingTooLongError,
    chunking_for_mode,
    clean_sample_file,
    create_denoiser,
    enhance_file,
)
from .model_store import sync_models

logger = logging.getLogger(__name__)

MIN_SPEED = 0.5
MAX_SPEED = 2.0


class ModelState:
    """Tracks background model loading so /health can report it."""

    def __init__(self) -> None:
        self.status = "loading"
        self.error: str | None = None


def _load_models(settings: Settings, engine: Engine, state: ModelState, sync: Callable[[str, Path], int]) -> None:
    try:
        if settings.model_bucket:
            count = sync(settings.model_bucket, settings.model_dir)
            logger.info("Synced %d model files from %s", count, settings.model_bucket)
        engine.load()
        state.status = "ready"
    except Exception as error:  # report any failure through /health
        logger.exception("Model loading failed")
        state.status = "failed"
        state.error = str(error)


def create_app(
    settings: Settings | None = None,
    engine: Engine | None = None,
    sync: Callable[[str, Path], int] = sync_models,
    load_in_background: bool = True,
    denoiser_factory: Callable[[str], Denoiser] | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    engine = engine or ChatterboxEngine(settings)
    state = ModelState()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        # Load in the background so the server answers health checks (503) while
        # the model is copied and loaded, instead of failing to start.
        if load_in_background:
            threading.Thread(target=_load_models, args=(settings, engine, state, sync), daemon=True).start()
        else:
            _load_models(settings, engine, state, sync)
        yield

    app = FastAPI(title="EchoForge voice inference", lifespan=lifespan)

    @app.get("/health")
    def health() -> JSONResponse:
        body: dict[str, str] = {"status": state.status}
        if state.error:
            body["error"] = state.error
        return JSONResponse(body, status_code=200 if state.status == "ready" else 503)

    @app.post("/v1/clone")
    async def clone(
        voice_sample: UploadFile = File(...),
        text: str = Form(...),
        sample_transcript: str | None = Form(None),
        speed: float = Form(1.0),
        language: str = Form("en"),
        expressiveness: float = Form(DEFAULT_EXAGGERATION),
        pacing: float = Form(DEFAULT_CFG_WEIGHT),
    ) -> Response:
        del sample_transcript  # Chatterbox needs no transcript of the sample
        if not engine.ready:
            raise HTTPException(status_code=503, detail="Model is still loading", headers={"Retry-After": "30"})

        text = text.strip()
        if not text:
            raise HTTPException(status_code=400, detail="text must not be empty")
        if len(text) > settings.max_text_chars:
            raise HTTPException(status_code=400, detail=f"text must be at most {settings.max_text_chars} characters")
        if not MIN_SPEED <= speed <= MAX_SPEED:
            raise HTTPException(status_code=400, detail=f"speed must be between {MIN_SPEED} and {MAX_SPEED}")
        language = language.strip().lower() or "en"
        try:
            check_clone_settings(language, expressiveness, pacing)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from None
        sample = await voice_sample.read(settings.max_sample_bytes + 1)
        if len(sample) > settings.max_sample_bytes:
            raise HTTPException(
                status_code=413, detail=f"voice_sample must be at most {settings.max_sample_bytes} bytes"
            )
        try:
            sf.info(io.BytesIO(sample))
        except Exception:
            raise HTTPException(status_code=400, detail="voice_sample is not a supported audio file") from None

        suffix = Path(voice_sample.filename or "").suffix.lower() or ".wav"
        with tempfile.TemporaryDirectory(prefix="voice-sample-") as work_dir:
            sample_path = Path(work_dir) / f"sample{suffix}"
            sample_path.write_bytes(sample)
            request = CloneRequest(
                sample_path=sample_path,
                text=text,
                language=language,
                exaggeration=expressiveness,
                cfg_weight=pacing,
            )
            try:
                result = await run_in_threadpool(engine.clone, request)
            except EngineNotReadyError:
                raise HTTPException(status_code=503, detail="Model is still loading", headers={"Retry-After": "30"}) from None
            except Exception:
                # Log the failure, not the request text.
                logger.exception("Voice cloning failed")
                raise HTTPException(status_code=500, detail="Voice cloning failed") from None

        output = io.BytesIO()
        sf.write(output, result.audio, result.sample_rate, format="WAV", subtype="PCM_16")
        return Response(
            content=output.getvalue(),
            media_type="audio/wav",
            headers={"X-Sample-Rate": str(result.sample_rate)},
        )

    denoisers: dict[str, Denoiser] = {}
    denoiser_lock = threading.Lock()
    make_denoiser = denoiser_factory or (
        lambda mode: create_denoiser(settings.model_dir, device=settings.device, threads=cpu_limit(), mode=mode)
    )

    def loaded_denoiser(mode: str) -> Denoiser:
        # Loaded on first use, so the clone service starts as before (#162).
        with denoiser_lock:
            if mode not in denoisers:
                denoiser = make_denoiser(mode)
                denoiser.load()
                denoisers[mode] = denoiser
            return denoisers[mode]

    @app.post("/v1/enhance")
    async def enhance(
        audio: UploadFile = File(...),
        mode: str = Form(DEFAULT_MODE),
        sample_rate: int | None = Form(None),
        max_duration_seconds: float | None = Form(None),
        sample_cleanup: bool = Form(False),
    ) -> Response:
        if mode not in ENHANCE_MODES:
            raise HTTPException(status_code=400, detail=f"mode must be one of: {', '.join(ENHANCE_MODES)}")
        if sample_rate is not None and sample_rate not in OUTPUT_SAMPLE_RATES:
            raise HTTPException(
                status_code=400,
                detail=f"sample_rate must be one of: {', '.join(map(str, OUTPUT_SAMPLE_RATES))}",
            )
        data = await audio.read(settings.max_sample_bytes + 1)
        if len(data) > settings.max_sample_bytes:
            raise HTTPException(status_code=413, detail=f"audio must be at most {settings.max_sample_bytes} bytes")

        try:
            denoiser = await run_in_threadpool(loaded_denoiser, mode)
        except Exception:
            logger.exception("Loading the enhancement model failed")
            raise HTTPException(status_code=500, detail="The enhancement model could not be loaded") from None

        suffix = Path(audio.filename or "").suffix.lower() or ".wav"
        with tempfile.TemporaryDirectory(prefix="voice-enhance-") as work_dir:
            path = Path(work_dir) / f"recording{suffix}"
            path.write_bytes(data)
            del data
            try:
                result = await run_in_threadpool(
                    lambda: (
                        clean_sample_file(
                            path,
                            denoiser,
                        )
                        if sample_cleanup
                        else enhance_file(
                            path,
                            denoiser,
                            output_sample_rate=sample_rate,
                            chunking=chunking_for_mode(mode),
                            max_duration_seconds=max_duration_seconds,
                        )
                    )
                )
            except RecordingTooLongError as error:
                raise HTTPException(status_code=400, detail=str(error)) from None
            except Exception:
                logger.exception("Voice enhancement failed")
                raise HTTPException(status_code=500, detail="Voice enhancement failed") from None

        output = io.BytesIO()
        sf.write(output, result.audio, result.sample_rate, format="WAV", subtype="PCM_16")
        return Response(
            content=output.getvalue(),
            media_type="audio/wav",
            headers={
                "X-Sample-Rate": str(result.sample_rate),
                "X-Input-Duration-Ms": str(result.input_duration_ms),
            },
        )

    return app
