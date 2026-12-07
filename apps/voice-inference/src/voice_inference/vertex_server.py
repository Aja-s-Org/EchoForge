"""Vertex AI prediction server for GPU voice clones (#52).

    python -m voice_inference.vertex_server

Runs on a Vertex AI dedicated endpoint with one NVIDIA L4. The Cloud Run job
still claims the job, heartbeats, publishes events and enforces the deadline;
it sends long clones here instead of generating on CPU.

Vertex's custom-container contract:

GET  AIP_HEALTH_ROUTE   200 once the models are loaded on the GPU, 503 before
                        that or after a failed load, so Vertex sends no
                        traffic to a node that is still starting.
POST AIP_PREDICT_ROUTE  {"instances": [instance]}, one instance per request.

An instance is either ``{"ping": true}``, answered at once (the worker uses it
to wait for scale-up without sending the text), or a clone:

    {
      "jobId": "...",
      "sampleObject": "voice_samples/...",   key in the samples bucket
      "text": "...",
      "sampleTranscript": "...",             optional, ignored (#121)
      "language": "en",                      optional
      "speed": 1.0,                          optional, ignored (#121)
      "expressiveness": 0.5,                 optional
      "pacing": 0.5,                         optional
      "outputObject": "voice_results/....wav"
    }

The result WAV is written to the samples bucket (responses are size-limited),
and the prediction returns only its key and timings. The server runs one clone
at a time; a second request while one runs gets 429, like a node that isn't
ready, and the worker retries it.
"""

from __future__ import annotations

import io
import logging
import os
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import soundfile as sf
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from .app import ModelState, _load_models
from .config import Settings
from .engine import (
    DEFAULT_CFG_WEIGHT,
    DEFAULT_EXAGGERATION,
    ChatterboxEngine,
    CloneRequest,
    Engine,
    check_clone_settings,
)
from .model_store import sync_from_gcs
from .sample_store import GcsSampleStorage, SampleStorage

logger = logging.getLogger(__name__)

MIN_SPEED = 0.5
MAX_SPEED = 2.0


class CloneInputError(ValueError):
    """The instance is malformed; answered with 400 so the worker doesn't retry."""


def _number(instance: dict[str, Any], key: str, default: float) -> float:
    value = instance.get(key)
    return default if value is None else float(value)


def _clone_instance(
    instance: dict[str, Any],
    settings: Settings,
    engine: Engine,
    samples: SampleStorage,
) -> dict[str, Any]:
    text = str(instance.get("text") or "").strip()
    sample_key = str(instance.get("sampleObject") or "").strip()
    output_key = str(instance.get("outputObject") or "").strip()
    if not text or not sample_key or not output_key:
        raise CloneInputError("text, sampleObject and outputObject are required")
    if len(text) > settings.max_text_chars:
        raise CloneInputError(f"text must be at most {settings.max_text_chars} characters")
    try:
        speed = float(instance.get("speed") or 1.0)
    except (TypeError, ValueError):
        raise CloneInputError("speed must be a number") from None
    if not MIN_SPEED <= speed <= MAX_SPEED:
        raise CloneInputError(f"speed must be between {MIN_SPEED} and {MAX_SPEED}")
    language = str(instance.get("language") or "en").strip().lower()
    try:
        exaggeration = _number(instance, "expressiveness", DEFAULT_EXAGGERATION)
        cfg_weight = _number(instance, "pacing", DEFAULT_CFG_WEIGHT)
        check_clone_settings(language, exaggeration, cfg_weight)
    except (TypeError, ValueError) as error:
        raise CloneInputError(str(error)) from None

    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="voice-gpu-") as work_dir:
        sample_bytes = samples.download(sample_key)
        if len(sample_bytes) > settings.max_sample_bytes:
            raise CloneInputError("Voice sample exceeds the configured limit")
        suffix = Path(sample_key).suffix.lower() or ".wav"
        sample_path = Path(work_dir) / f"sample{suffix}"
        sample_path.write_bytes(sample_bytes)

        prepared = time.monotonic()
        result = engine.clone(
            CloneRequest(
                sample_path=sample_path,
                text=text,
                language=language,
                exaggeration=exaggeration,
                cfg_weight=cfg_weight,
            )
        )
    generated = time.monotonic()

    wav = io.BytesIO()
    sf.write(wav, result.audio, result.sample_rate, format="WAV", subtype="PCM_16")
    samples.upload(output_key, wav.getvalue(), "audio/wav")
    finished = time.monotonic()

    return {
        "outputFile": output_key,
        "sampleRate": result.sample_rate,
        "audioSeconds": round(len(result.audio) / result.sample_rate, 2),
        "transcribed": False,
        "prepareSeconds": round(prepared - started, 2),
        "generateSeconds": round(generated - prepared, 2),
        "uploadSeconds": round(finished - generated, 2),
    }


def create_vertex_app(
    settings: Settings | None = None,
    engine: Engine | None = None,
    samples: SampleStorage | None = None,
    sync: Callable[[str, Path], int] = sync_from_gcs,
    load_in_background: bool = True,
    env: dict[str, str] | None = None,
) -> FastAPI:
    env = dict(os.environ) if env is None else env
    settings = settings or Settings.from_env(env)
    engine = engine or ChatterboxEngine(settings)
    samples = samples or GcsSampleStorage(env.get("ECHOFORGE_SAMPLES_BUCKET", ""))
    state = ModelState()
    busy = threading.Lock()

    health_route = env.get("AIP_HEALTH_ROUTE") or "/health"
    predict_route = env.get("AIP_PREDICT_ROUTE") or "/predict"

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        # Load in the background so the server answers health checks (503)
        # while models are copied and loaded instead of failing to start.
        if load_in_background:
            threading.Thread(
                target=_load_models, args=(settings, engine, state, sync), daemon=True
            ).start()
        else:
            _load_models(settings, engine, state, sync)
        yield

    app = FastAPI(title="EchoForge voice inference (Vertex AI)", lifespan=lifespan)

    @app.get(health_route)
    def health() -> JSONResponse:
        body: dict[str, str] = {"status": state.status}
        if state.error:
            body["error"] = state.error
        return JSONResponse(body, status_code=200 if state.status == "ready" else 503)

    @app.post(predict_route)
    async def predict(request: Request) -> JSONResponse:
        try:
            body = await request.json()
            instances = body["instances"]
            if not isinstance(instances, list) or len(instances) != 1:
                raise ValueError
            instance = instances[0]
            if not isinstance(instance, dict):
                raise ValueError
        except Exception:
            return JSONResponse({"error": "expected one instance object"}, status_code=400)

        if instance.get("ping"):
            return JSONResponse({"predictions": [{"ready": engine.ready}]})
        if not engine.ready:
            return JSONResponse({"error": "model is still loading"}, status_code=429)
        if not busy.acquire(blocking=False):
            return JSONResponse({"error": "a clone is already running"}, status_code=429)
        job_id = str(instance.get("jobId") or "unknown")[:64]
        try:
            logger.info("GPU clone started for job %s", job_id)
            prediction = await run_in_threadpool(
                _clone_instance, instance, settings, engine, samples
            )
            logger.info(
                "GPU clone finished for job %s: %.1f s audio in %.1f s",
                job_id,
                prediction["audioSeconds"],
                prediction["generateSeconds"],
            )
            return JSONResponse({"predictions": [prediction]})
        except CloneInputError as error:
            return JSONResponse({"error": str(error)}, status_code=400)
        except Exception as error:
            # The type only: a message or traceback could echo request text.
            logger.error("GPU clone failed for job %s: %s", job_id, type(error).__name__)
            return JSONResponse(
                {"error": f"GPU clone failed: {type(error).__name__}"}, status_code=500
            )
        finally:
            busy.release()

    return app


def main() -> None:
    import uvicorn

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    port = int(os.environ.get("AIP_HTTP_PORT") or os.environ.get("PORT") or 8080)
    # One worker: each would load its own copy of the models onto the GPU.
    uvicorn.run(create_vertex_app(), host="0.0.0.0", port=port, workers=1)


if __name__ == "__main__":
    main()
