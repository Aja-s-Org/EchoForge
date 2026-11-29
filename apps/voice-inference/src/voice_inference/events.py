"""Pub/Sub progress events for voice jobs.

Only the Pub/Sub implementation exists now; the ``JobEventPublisher`` protocol
leaves room for SNS later. Every event carries an execution-local ``seq`` and
uses the job ID as the Pub/Sub ordering key.
"""

from __future__ import annotations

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
        future = self._publisher.publish(
            self._topic_path,
            data=payload,
            ordering_key=event["jobId"],
        )
        future.result(timeout=self._timeout)

    def close(self) -> None:
        self._publisher.stop()


def create_event_publisher(
    env: Mapping[str, str] | None = None,
    *,
    client: Any = None,
) -> JobEventPublisher:
    import os

    env = os.environ if env is None else env
    project = env.get("GOOGLE_CLOUD_PROJECT") or env.get("GCLOUD_PROJECT")
    topic = env.get("JOB_EVENTS_TOPIC") or "job-events"
    if not project and not topic.startswith("projects/"):
        raise ValueError("GOOGLE_CLOUD_PROJECT is required to publish job events")
    return PubSubJobEventPublisher(project or "", topic, client=client)


class EventEmitter:
    """Allocates ordered sequence numbers and dispatches events.

    Non-terminal events are fire-and-forget from the generation thread: they
    are queued onto a single publisher worker, so ordering is preserved but
    inference never waits for Pub/Sub. Terminal events are awaited with a few
    retries so a final status can be written straight to the store if Pub/Sub
    is still unavailable.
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
    ) -> None:
        self._publisher = publisher
        self._job_id = job_id
        self._execution_name = execution_name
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
    ) -> JobEvent | None:
        if throttled and not self._allow_progress():
            return None

        with self._lock:
            self._seq += 1
            seq = self._seq
        event = make_event(
            self._job_id, self._execution_name, seq, event_type, **fields
        )

        future: Future[bool] = self._executor.submit(
            self._publish_with_retries, event, self._attempts if terminal else 1
        )
        if terminal:
            future.result()
        else:
            future.add_done_callback(
                lambda done: logger.error(
                    "Progress event %d for job %s could not be published",
                    event["seq"],
                    self._job_id,
                )
                if done.exception()
                else None
            )
        return event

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
