"""Pub/Sub event publishing and emitter retry behaviour."""

from __future__ import annotations

import json
from typing import Any

import pytest

from voice_inference.events import (
    EventEmitter,
    JobEvent,
    PubSubJobEventPublisher,
    SqsJobEventPublisher,
    create_event_publisher,
    event_deduplication_id,
    make_event,
)
from voice_inference.job_schema import validate_event


class FakeFuture:
    def result(self, timeout: float | None = None) -> None:
        return None


class FakePubSubClient:
    def __init__(self, *, fail: bool = False) -> None:
        self.calls: list[dict[str, Any]] = []
        self.resumed: list[tuple[str, str]] = []
        self.stopped = False
        self.fail = fail

    def topic_path(self, project: str, topic: str) -> str:
        return f"projects/{project}/topics/{topic}"

    def publish(self, topic: str, **kwargs: Any) -> FakeFuture:
        if self.fail:
            raise RuntimeError("pubsub unavailable")
        self.calls.append({"topic": topic, **kwargs})
        return FakeFuture()

    def resume_publish(self, topic: str, ordering_key: str) -> None:
        self.resumed.append((topic, ordering_key))

    def stop(self) -> None:
        self.stopped = True


class FlakyPublisher:
    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.calls = 0
        self.events: list[JobEvent] = []

    def publish(self, event: JobEvent) -> None:
        self.calls += 1
        if self.calls <= self.failures:
            raise RuntimeError("pubsub unavailable")
        self.events.append(event)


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


def test_failed_ordered_publish_resumes_the_ordering_key() -> None:
    client = FakePubSubClient(fail=True)
    publisher = PubSubJobEventPublisher("echoforge-test", "job-events", client=client)
    event = make_event("a" * 32, "exec-1", 1, "running")

    with pytest.raises(RuntimeError, match="pubsub unavailable"):
        publisher.publish(event)

    assert client.resumed == [
        ("projects/echoforge-test/topics/job-events", event["jobId"])
    ]


def test_real_publisher_client_enables_ordering() -> None:
    """The library rejects ordering keys unless this flag is set at creation."""
    from google.auth.credentials import AnonymousCredentials

    publisher = create_event_publisher(
        {"GOOGLE_CLOUD_PROJECT": "echoforge-test", "JOB_EVENTS_TOPIC": "job-events"},
        credentials=AnonymousCredentials(),
    )
    assert isinstance(publisher, PubSubJobEventPublisher)
    # The synchronous check that used to raise ValueError must now pass.
    future = publisher._publisher.publish(
        publisher._topic_path, data=b"{}", ordering_key="a" * 32
    )
    future.cancel()
    publisher.close()


def test_terminal_events_are_awaited_with_retries() -> None:
    publisher = FlakyPublisher(failures=2)
    emitter = EventEmitter(
        publisher,
        "a" * 32,
        "exec-1",
        attempts=3,
        retry_delay_seconds=0.0,
    )

    assert emitter.emit("completed", terminal=True, outputFile="voice_results/a.wav") is True
    emitter.close()

    assert publisher.calls == 3
    assert len(publisher.events) == 1
    validate_event(publisher.events[0])


def test_exhausted_terminal_publish_returns_false() -> None:
    publisher = FlakyPublisher(failures=3)
    emitter = EventEmitter(
        publisher,
        "a" * 32,
        "exec-1",
        attempts=3,
        retry_delay_seconds=0.0,
    )

    assert emitter.emit("failed", terminal=True, error="boom") is False
    emitter.close()

    assert publisher.calls == 3


class FakeSqsClient:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def send_message(self, **kwargs: Any) -> dict[str, str]:
        self.calls.append(kwargs)
        return {"MessageId": str(len(self.calls))}


QUEUE_URL = "https://sqs.us-west-2.amazonaws.com/123456789012/echoforge-job-events.fifo"


def test_sqs_publisher_groups_by_job_and_deduplicates_retries() -> None:
    client = FakeSqsClient()
    publisher = create_event_publisher(
        {"CLOUD_PROVIDER": "aws", "JOB_EVENTS_QUEUE_URL": QUEUE_URL}, client=client
    )
    assert isinstance(publisher, SqsJobEventPublisher)

    event = make_event("a" * 32, "exec-1", 1, "running")
    publisher.publish(event)
    publisher.publish(event)  # a retry of the same event
    publisher.publish(make_event("a" * 32, "exec-1", 2, "generating", current=1, total=2))
    publisher.close()

    first, retry, second = client.calls
    assert first["QueueUrl"] == QUEUE_URL
    assert first["MessageGroupId"] == "a" * 32
    assert json.loads(first["MessageBody"]) == event
    assert retry["MessageDeduplicationId"] == first["MessageDeduplicationId"]
    assert second["MessageDeduplicationId"] != first["MessageDeduplicationId"]
    assert len(first["MessageDeduplicationId"]) <= 128


def test_sqs_publisher_takes_the_region_from_aws_region(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    # An ECS task on EC2 (the GPU worker) has AWS_REGION from its task
    # definition but no AWS_DEFAULT_REGION, and can't reach instance metadata.
    # boto3 alone ignores AWS_REGION and raises NoRegionError there.
    pytest.importorskip("boto3")
    for name in ("AWS_DEFAULT_REGION", "AWS_REGION", "AWS_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "missing-config"))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")

    publisher = create_event_publisher(
        {
            "CLOUD_PROVIDER": "aws",
            "JOB_EVENTS_QUEUE_URL": QUEUE_URL,
            "AWS_REGION": "us-west-2",
        }
    )

    assert isinstance(publisher, SqsJobEventPublisher)
    assert publisher._client.meta.region_name == "us-west-2"


def test_dedup_id_tells_split_parts_apart() -> None:
    part0 = make_event("a" * 32, "exec-1", 1, "running", part=0)
    part1 = make_event("a" * 32, "exec-1", 1, "running", part=1)
    assert event_deduplication_id(part0) != event_deduplication_id(part1)


def test_aws_publisher_needs_the_fifo_queue() -> None:
    with pytest.raises(ValueError, match="JOB_EVENTS_QUEUE_URL"):
        create_event_publisher({"CLOUD_PROVIDER": "aws"}, client=FakeSqsClient())
    with pytest.raises(ValueError, match="FIFO"):
        create_event_publisher(
            {"CLOUD_PROVIDER": "aws", "JOB_EVENTS_QUEUE_URL": QUEUE_URL.removesuffix(".fifo")},
            client=FakeSqsClient(),
        )
    with pytest.raises(ValueError, match="CLOUD_PROVIDER"):
        create_event_publisher({"CLOUD_PROVIDER": "azure"})
