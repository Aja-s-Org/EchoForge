"""Progress events for voice jobs.

``CLOUD_PROVIDER`` picks the transport: Pub/Sub with the job ID as the
ordering key on GCP, or an SQS FIFO queue with the job ID as the message group
on AWS (#75). Every event carries an execution-local ``seq``, which the API
uses to drop duplicates and late events.
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any, Mapping, Protocol

logger = logging.getLogger(__name__)

EventType = str
JobEvent = dict[str, Any]


def utc_now_iso() -> str:
    from datetime import datetime, timezone

    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def make_event(
    job_id: str,
    execution_name: str,
    seq: int,
    event_type: EventType,
    **fields: Any,
) -> JobEvent:
    event: JobEvent = {
        "jobId": job_id,
        "executionName": execution_name,
        "seq": seq,
        "type": event_type,
        "at": utc_now_iso(),
    }
    event.update({key: value for key, value in fields.items() if value is not None})
    return event


class JobEventPublisher(Protocol):
    def publish(self, event: JobEvent) -> None: ...


class PubSubJobEventPublisher:
    """Publishes to ``job-events`` with ``jobId`` as the ordering key."""

    def __init__(
        self,
        project_id: str,
        topic: str,
        *,
        client: Any = None,
        timeout_seconds: float = 30.0,
    ) -> None:
        from google.cloud import pubsub_v1

        self._publisher = client or pubsub_v1.PublisherClient()
        self._topic_path = (
            topic
            if topic.startswith("projects/")
            else self._publisher.topic_path(project_id, topic)
        )
        self._timeout = timeout_seconds

    def publish(self, event: JobEvent) -> None:
        payload = json.dumps(event, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ordering_key = event["jobId"]
        try:
            future = self._publisher.publish(
                self._topic_path,
                data=payload,
                ordering_key=ordering_key,
            )
            future.result(timeout=self._timeout)
        except Exception:
            # A failed ordered publish pauses the key in the client until it
            # is resumed; otherwise every later event for the job is blocked.
            resume = getattr(self._publisher, "resume_publish", None)
            if callable(resume):
                try:
                    resume(self._topic_path, ordering_key)
                except Exception:
                    logger.error("Could not resume Pub/Sub ordering key for job %s", ordering_key)
            raise

    def close(self) -> None:
        self._publisher.stop()


def event_deduplication_id(event: JobEvent) -> str:
    """Stable ID for one event, so a retried send is dropped by SQS FIFO.

    SQS limits the ID to 128 characters, and execution names (ECS task ARNs)
    can be long, so the identifying fields are hashed.
    """
    identity = "|".join(
        str(event.get(key, "")) for key in ("jobId", "executionName", "part", "seq")
    )
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()


class SqsJobEventPublisher:
    """Sends to the ``job-events`` FIFO queue, grouped by ``jobId`` (#75).

    One message group per job keeps a job's events in order, like the Pub/Sub
    ordering key. SQS FIFO does not pause a group after a failed send, so there
    is nothing to resume.
    """

    def __init__(
        self, queue_url: str, *, client: Any = None, region: str | None = None
    ) -> None:
        if not queue_url.endswith(".fifo"):
            raise ValueError("JOB_EVENTS_QUEUE_URL must be the job-events FIFO queue")
        if client is None:
            import boto3

            # boto3 reads AWS_DEFAULT_REGION but not AWS_REGION. Fargate sets
            # both; an ECS task on EC2 (the GPU worker) gets only what the task
            # definition sets, and can't reach instance metadata to find it.
            client = boto3.client("sqs", region_name=region)
        self._client = client
        self._queue_url = queue_url

    def publish(self, event: JobEvent) -> None:
        self._client.send_message(
            QueueUrl=self._queue_url,
            MessageBody=json.dumps(event, separators=(",", ":"), sort_keys=True),
            MessageGroupId=event["jobId"],
            MessageDeduplicationId=event_deduplication_id(event),
        )

    def close(self) -> None:
        return None


def create_event_publisher(
    env: Mapping[str, str] | None = None,
    *,
    client: Any = None,
    credentials: Any = None,
) -> JobEventPublisher:
    import os

    env = os.environ if env is None else env
    provider = (env.get("CLOUD_PROVIDER") or "gcp").strip().lower()
    if provider == "aws":
        queue_url = env.get("JOB_EVENTS_QUEUE_URL")
        if not queue_url:
            raise ValueError("JOB_EVENTS_QUEUE_URL is required to publish job events on AWS")
        region = env.get("AWS_REGION") or env.get("AWS_DEFAULT_REGION") or None
        return SqsJobEventPublisher(queue_url, client=client, region=region)
    if provider != "gcp":
        raise ValueError(f"CLOUD_PROVIDER must be aws or gcp, not {provider!r}")

    project = env.get("GOOGLE_CLOUD_PROJECT") or env.get("GCLOUD_PROJECT")
    topic = env.get("JOB_EVENTS_TOPIC") or "job-events"
    if not project and not topic.startswith("projects/"):
        raise ValueError("GOOGLE_CLOUD_PROJECT is required to publish job events")
    if client is None:
        from google.cloud import pubsub_v1
        from google.cloud.pubsub_v1.types import PublisherOptions

        options = PublisherOptions(enable_message_ordering=True)
        client = (
            pubsub_v1.PublisherClient(
                credentials=credentials, publisher_options=options
            )
            if credentials is not None
            else pubsub_v1.PublisherClient(publisher_options=options)
        )
    return PubSubJobEventPublisher(project or "", topic, client=client)


class EventEmitter:
    """Allocates ordered sequence numbers and dispatches events.

    Non-terminal events are fire-and-forget from the generation thread: they
    are queued onto a single publisher worker, so ordering is preserved but
    inference never waits for Pub/Sub. Terminal events are awaited with a few
    retries; their boolean result tells the worker whether the final status
    must be written straight to the store.
    """

    def __init__(
        self,
        publisher: JobEventPublisher,
        job_id: str,
        execution_name: str,
        *,
        attempts: int = 3,
        retry_delay_seconds: float = 1.0,
        min_progress_interval_seconds: float = 3.0,
        part: int | None = None,
    ) -> None:
        self._publisher = publisher
        self._job_id = job_id
        self._execution_name = execution_name
        # For a split clone (#52), every event names this task's part, and the
        # API orders events per part with this emitter's seq.
        self._part = part
        self._attempts = max(1, attempts)
        self._retry_delay = max(0.0, retry_delay_seconds)
        self._min_progress_interval = max(0.0, min_progress_interval_seconds)
        self._seq = 0
        self._lock = threading.Lock()
        self._last_progress_at: float | None = None
        self._executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix=f"job-events-{job_id[:8]}"
        )

    def emit(
        self,
        event_type: EventType,
        *,
        terminal: bool = False,
        throttled: bool = False,
        **fields: Any,
    ) -> bool:
        """Return whether the event was published (or queued for progress).

        Progress events are fire-and-forget, so ``True`` means they were
        accepted onto the publisher thread; terminal events are awaited, so
        their result is the real publish outcome used for the Firestore
        fallback.
        """
        if throttled and not self._allow_progress():
            return False

        with self._lock:
            self._seq += 1
            seq = self._seq
        event = make_event(
            self._job_id, self._execution_name, seq, event_type, part=self._part, **fields
        )

        future: Future[bool] = self._executor.submit(
            self._publish_with_retries, event, self._attempts if terminal else 1
        )
        if terminal:
            return future.result()
        future.add_done_callback(
            lambda done: logger.error(
                "Progress event %d for job %s could not be published",
                event["seq"],
                self._job_id,
            )
            if done.exception()
            else None
        )
        return True

    def close(self) -> None:
        """Wait for queued progress events, then release the publisher."""
        self._executor.shutdown(wait=True)
        close = getattr(self._publisher, "close", None)
        if callable(close):
            close()

    def _allow_progress(self) -> bool:
        now = time.monotonic()
        with self._lock:
            if (
                self._last_progress_at is not None
                and now - self._last_progress_at < self._min_progress_interval
            ):
                return False
            self._last_progress_at = now
            return True

    def _publish_with_retries(self, event: JobEvent, attempts: int) -> bool:
        for attempt in range(1, attempts + 1):
            try:
                self._publisher.publish(event)
                return True
            except Exception:
                if attempt == attempts:
                    # No exception details: a client error could echo the event
                    # payload, which must never put request text into logs.
                    logger.error(
                        "Event %d (%s) for job %s was not published after %d attempts",
                        event["seq"],
                        event["type"],
                        self._job_id,
                        attempts,
                    )
                    return False
                time.sleep(self._retry_delay * attempt)
        return False
