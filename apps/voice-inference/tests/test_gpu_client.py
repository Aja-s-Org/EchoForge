"""Vertex AI GPU endpoint client tests (#52) with a scripted fake HTTP post."""

from __future__ import annotations

from typing import Any

import pytest

from voice_inference.gpu_client import (
    GpuClient,
    GpuEndpointError,
    GpuScaleUpTimeout,
    GpuSettings,
)


class Response:
    def __init__(self, status_code: int, body: Any = None) -> None:
        self.status_code = status_code
        self._body = body

    def json(self) -> Any:
        if self._body is None:
            raise ValueError("no body")
        return self._body


class Clock:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def scripted(responses: list[Any]):
    calls: list[tuple[dict[str, Any], float]] = []

    def post(url: str, body: dict[str, Any], timeout: float):
        calls.append((body, timeout))
        item = responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    return post, calls


def client(responses: list[Any], scaleup: float = 300.0) -> tuple[GpuClient, list, Clock]:
    clock = Clock()
    post, calls = scripted(responses)
    settings = GpuSettings(predict_url="https://gpu.example/predict", scaleup_timeout_seconds=scaleup)
    return GpuClient(settings, post, sleep=clock.sleep, monotonic=clock.monotonic), calls, clock


def ready() -> Response:
    return Response(200, {"predictions": [{"ready": True}]})


def test_waits_through_scale_up_and_notifies_once():
    gpu, calls, clock = client(
        [
            Response(429, {"error": {"message": "Model is not yet ready for inference."}}),
            ConnectionError("reset"),
            Response(503),
            Response(200, {"predictions": [{"ready": False}]}),
            ready(),
        ]
    )
    notified: list[bool] = []

    waited = gpu.wait_until_ready(lambda: notified.append(True), lambda: 3600)

    assert notified == [True]
    assert len(calls) == 5
    assert all(body == {"instances": [{"ping": True}]} for body, _ in calls)
    assert waited == sum(clock.sleeps)
    assert clock.sleeps[0] == 5.0 and clock.sleeps[1] > clock.sleeps[0]


def test_ready_at_once_does_not_notify():
    gpu, _calls, _clock = client([ready()])
    notified: list[bool] = []
    assert gpu.wait_until_ready(lambda: notified.append(True), lambda: 3600) == 0
    assert notified == []


def test_scale_up_gives_up_at_its_limit():
    gpu, _calls, clock = client([Response(429)] * 100, scaleup=60)
    with pytest.raises(GpuScaleUpTimeout, match="not ready after"):
        gpu.wait_until_ready(lambda: None, lambda: 3600)
    assert clock.now <= 60


def test_scale_up_is_also_bounded_by_the_deadline():
    gpu, _calls, clock = client([Response(429)] * 100, scaleup=900)
    with pytest.raises(GpuScaleUpTimeout):
        gpu.wait_until_ready(lambda: None, lambda: 20)
    assert clock.now <= 20


def test_an_unexpected_ping_status_fails_at_once():
    gpu, _calls, _clock = client([Response(403, {"error": "denied"})])
    with pytest.raises(GpuEndpointError, match="403"):
        gpu.wait_until_ready(lambda: None, lambda: 3600)


def test_clone_retries_a_busy_node_and_uses_the_time_left_as_timeout():
    prediction = {"outputFile": "voice_results/out.wav", "audioSeconds": 9.5}
    gpu, calls, _clock = client(
        [Response(429, {"error": "a clone is already running"}), Response(200, {"predictions": [prediction]})]
    )
    assert gpu.clone({"text": "hi"}, lambda: 1234) == prediction
    assert [timeout for _, timeout in calls] == [1234, 1234]
    assert calls[0][0] == {"instances": [{"text": "hi"}]}


def test_clone_errors_carry_the_server_error_only():
    gpu, _calls, _clock = client([Response(500, {"error": "GPU clone failed: RuntimeError"})])
    with pytest.raises(GpuEndpointError) as raised:
        gpu.clone({"text": "secret request words"}, lambda: 100)
    assert str(raised.value) == "the GPU endpoint answered 500: GPU clone failed: RuntimeError"


def test_clone_without_an_output_file_fails():
    gpu, _calls, _clock = client([Response(200, {"predictions": [{}]})])
    with pytest.raises(GpuEndpointError, match="no output file"):
        gpu.clone({}, lambda: 100)


def test_settings_from_env():
    assert GpuSettings.from_env({}) is None
    settings = GpuSettings.from_env(
        {"VOICE_GPU_PREDICT_URL": " https://x/predict ", "VOICE_GPU_SCALEUP_TIMEOUT_SECONDS": "1200"}
    )
    assert settings == GpuSettings(predict_url="https://x/predict", scaleup_timeout_seconds=1200)
