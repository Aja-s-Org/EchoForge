"""Vertex AI prediction server tests (#52) with a fake engine and storage."""

from __future__ import annotations

import threading

import soundfile as sf
import io
from fastapi.testclient import TestClient

from voice_inference.vertex_server import create_vertex_app

from .conftest import FakeEngine, FakeSampleStorage, wav_bytes

ENV = {"AIP_HEALTH_ROUTE": "/v1/health", "AIP_PREDICT_ROUTE": "/v1/predict"}


def make_client(settings, engine, samples=None, background=False) -> TestClient:
    app = create_vertex_app(
        settings,
        engine,
        samples or FakeSampleStorage(wav_bytes()),
        sync=lambda *_: 0,
        load_in_background=background,
        env=ENV,
    )
    return TestClient(app)


def clone_instance(**overrides):
    instance = {
        "jobId": "a" * 32,
        "sampleObject": "uploads/sample.wav",
        "text": "secret request words",
        "sampleTranscript": "Hi.",
        "outputObject": "voice_results/out.wav",
    }
    instance.update(overrides)
    return instance


def test_health_uses_the_aip_route_and_waits_for_the_models(settings, engine: FakeEngine):
    engine.release_load.clear()
    with make_client(settings, engine, background=True) as client:
        loading = client.get("/v1/health")
        engine.release_load.set()
        for _ in range(50):
            if engine.loaded:
                break
            threading.Event().wait(0.02)
        ready = client.get("/v1/health")
    assert loading.status_code == 503
    assert ready.status_code == 200


def test_ping_answers_without_cloning(settings, engine: FakeEngine):
    with make_client(settings, engine) as client:
        response = client.post("/v1/predict", json={"instances": [{"ping": True}]})
    assert response.status_code == 200
    assert response.json() == {"predictions": [{"ready": True}]}
    assert engine.requests == []


def test_clone_writes_the_wav_to_the_output_object(settings, engine: FakeEngine):
    samples = FakeSampleStorage(wav_bytes())
    with make_client(settings, engine, samples) as client:
        response = client.post("/v1/predict", json={"instances": [clone_instance()]})

    assert response.status_code == 200
    prediction = response.json()["predictions"][0]
    assert prediction["outputFile"] == "voice_results/out.wav"
    assert prediction["audioSeconds"] == 0.1
    assert prediction["transcribed"] is False
    key, data, content_type = samples.uploads[0]
    assert key == "voice_results/out.wav"
    assert content_type == "audio/wav"
    assert sf.info(io.BytesIO(data)).samplerate == 24000
    request = engine.requests[0]
    assert request.text == "secret request words"
    assert (request.language, request.exaggeration, request.cfg_weight) == ("en", 0.5, 0.5)


def test_clone_passes_the_language_and_sliders(settings, engine: FakeEngine):
    with make_client(settings, engine) as client:
        response = client.post(
            "/v1/predict",
            json={"instances": [clone_instance(language="zh", expressiveness=0.8, pacing=0)]},
        )
    assert response.status_code == 200
    request = engine.requests[0]
    assert (request.language, request.exaggeration, request.cfg_weight) == ("zh", 0.8, 0)


def test_a_second_clone_while_one_runs_gets_429(settings, engine: FakeEngine):
    started = threading.Event()
    release = threading.Event()
    original = engine.clone

    def slow_clone(request):
        started.set()
        release.wait(timeout=5)
        return original(request)

    engine.clone = slow_clone  # type: ignore[method-assign]
    with make_client(settings, engine) as client:
        results: list[int] = []
        first = threading.Thread(
            target=lambda: results.append(
                client.post("/v1/predict", json={"instances": [clone_instance()]}).status_code
            )
        )
        first.start()
        assert started.wait(timeout=5)
        second = client.post("/v1/predict", json={"instances": [clone_instance()]})
        release.set()
        first.join(timeout=5)

    assert second.status_code == 429
    assert results == [200]


def test_bad_input_is_400_and_engine_errors_do_not_echo_text(settings, engine: FakeEngine):
    engine.error = RuntimeError("failed on secret request words")
    with make_client(settings, engine) as client:
        missing = client.post("/v1/predict", json={"instances": [clone_instance(text="")]})
        too_fast = client.post("/v1/predict", json={"instances": [clone_instance(speed=3)]})
        too_dramatic = client.post(
            "/v1/predict", json={"instances": [clone_instance(expressiveness=3)]}
        )
        unsupported = client.post("/v1/predict", json={"instances": [clone_instance(language="xx")]})
        not_one = client.post("/v1/predict", json={"instances": []})
        failed = client.post("/v1/predict", json={"instances": [clone_instance()]})

    assert missing.status_code == 400
    assert too_fast.status_code == 400
    assert too_dramatic.status_code == 400
    assert unsupported.status_code == 400
    assert not_one.status_code == 400
    assert failed.status_code == 500
    assert "secret" not in failed.text
    assert failed.json() == {"error": "GPU clone failed: RuntimeError"}


def test_clone_before_the_models_load_gets_429(settings, engine: FakeEngine):
    engine.release_load.clear()
    with make_client(settings, engine, background=True) as client:
        response = client.post("/v1/predict", json={"instances": [clone_instance()]})
        engine.release_load.set()
    assert response.status_code == 429
