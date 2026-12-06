"""The between-chunk job status check (#132)."""

from __future__ import annotations

from typing import Any

import pytest

from voice_inference.heartbeat import Heartbeat
from voice_inference.job_store import InMemoryJobStore
from voice_inference.job_watch import JobCancelledError, JobWatch

JOB_ID = "a" * 32


class CountingStore:
    def __init__(self, status: str | None = "running") -> None:
        self.status = status
        self.reads = 0
        self.error: Exception | None = None

    def get(self, job_id: str) -> dict[str, Any] | None:
        self.reads += 1
        if self.error:
            raise self.error
        return None if self.status is None else {"id": job_id, "status": self.status}


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def test_reads_the_status_at_most_once_per_interval() -> None:
    store, clock = CountingStore(), Clock()
    watch = JobWatch(store, JOB_ID, min_interval_seconds=10.0, clock=clock)

    watch.check()
    clock.now = 9.0
    watch.check()
    assert store.reads == 1
    clock.now = 10.0
    watch.check()
    assert store.reads == 2
    watch.check(force=True)
    assert store.reads == 3


def test_stops_between_chunks_once_the_job_failed_elsewhere() -> None:
    store, clock = CountingStore(), Clock()
    watch = JobWatch(store, JOB_ID, min_interval_seconds=10.0, clock=clock)
    watch.check()

    store.status = "failed"
    clock.now = 10.0
    with pytest.raises(JobCancelledError):
        watch.check()
    assert watch.cancelled
    # Once cancelled, every later check stops without another read.
    with pytest.raises(JobCancelledError):
        watch.check()
    assert store.reads == 2


def test_stops_when_the_job_is_gone() -> None:
    watch = JobWatch(CountingStore(status=None), JOB_ID)
    with pytest.raises(JobCancelledError):
        watch.check()


def test_a_read_error_does_not_stop_the_part() -> None:
    store = CountingStore()
    store.error = RuntimeError("throttled")
    watch = JobWatch(store, JOB_ID)
    watch.check(force=True)
    assert not watch.cancelled


def test_a_heartbeat_that_sees_failed_cancels_without_a_read() -> None:
    store, clock = CountingStore(), Clock()
    watch = JobWatch(store, JOB_ID, min_interval_seconds=10.0, clock=clock)
    watch.check()

    watch.note_status("running")
    watch.check()
    watch.note_status("failed")
    with pytest.raises(JobCancelledError):
        watch.check()
    assert store.reads == 1


def test_part_heartbeat_reports_the_job_status_to_the_watch() -> None:
    store = InMemoryJobStore()
    store.create(
        {
            "id": JOB_ID,
            "voiceSampleFile": "uploads/sample.wav",
            "transcription": "One. Two.",
            "partTexts": ["One.", "Two."],
            "status": "queued",
        }
    )
    assert store.claim_part(JOB_ID, "exec-1", 1) is True
    watch = JobWatch(store, JOB_ID)
    heartbeat = Heartbeat(store, JOB_ID, 30.0, part=1, on_status=watch.note_status)

    heartbeat.beat()
    assert "1" in store.get(JOB_ID)["partHeartbeats"]
    assert not watch.cancelled

    store.update(JOB_ID, {"status": "failed", "error": "part 0 failed"})
    heartbeat.beat()
    assert watch.cancelled


def test_a_lost_part_heartbeat_is_logged(caplog: pytest.LogCaptureFixture) -> None:
    """#132: a beat that lost every write race (or a missing job) is not silent."""

    class LosingStore:
        def record_part_heartbeat(self, job_id: str, part: int) -> None:
            return None

    with caplog.at_level("WARNING", logger="voice_inference.heartbeat"):
        Heartbeat(LosingStore(), JOB_ID, 30.0, part=1).beat()  # type: ignore[arg-type]

    assert f"Heartbeat for job {JOB_ID} part 1 was not recorded" in caplog.text
