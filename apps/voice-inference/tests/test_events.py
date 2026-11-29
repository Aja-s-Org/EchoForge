"""Pub/Sub event publishing and emitter retry behaviour."""

from __future__ import annotations

import json
from typing import Any

from voice_inference.events import EventEmitter, PubSubJobEventPublisher, make_event
from voice_inference.job_schema import validate_event


class FakeFuture:
    def result(self, timeout: float | None = None) -> None:
        return None


class FakePubSubClient:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.stopped = False

    def topic_path(self, project: str, topic: str) -> str:
        return f"projects/{project}/topics/{topic}"

    def publish(self, topic: str, **kwargs: Any) -> FakeFuture:
        self.calls.append({"topic": topic, **kwargs})
        return FakeFuture()

    def stop(self) -> None:
        self.stopped = True


class FlakyPublisher:
    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.calls = 0

    def publish(self, event: dict[str, Any]) -> None:
        self.calls += 1
        if self.calls <= self.failures:
            raise RuntimeError("pubsub unavailable")


def test_pubsub_publisher_uses_job_id_as_ordering_key() -> None:
    client = FakePubSubClient()
    publisher = PubSubJobEventPublisher("echoforge-test", "job-events", client=client)
    event = make_event("a" * 32, "exec-1", 1, "running")

    publisher.publish(event)
    publisher.close()

    assert len(client.calls) == 1
    call = client.calls[0]
    assert call["topic"] == "projects/echoforge-test/topics/job-events"
    assert call["ordering_key"] == event["jobId"]
    assert json.loads(call["data"].decode("utf-8")) == event
    validate_event(event)
    assert client.stopped is True


def test_terminal_events_are_awaited_with_retries() -> None:
    publisher = FlakyPublisher(failures=2)
    emitter = EventEmitter(
        publisher,
        "a" * 32,
        "exec-1",
        attempts=3,
        retry_delay_seconds=0.0,
    )

    event = emitter.emit("completed", terminal=True, outputFile="voice_results/a.wav")
    emitter.close()

    assert event is not None
    validate_event(event)
    assert publisher.calls == 3
