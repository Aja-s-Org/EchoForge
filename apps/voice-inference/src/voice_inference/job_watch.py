"""Stop a part between chunks once its job has failed elsewhere (#132).

When one part of a split clone fails, the API marks the job failed and stops
the job's other ECS tasks. If a stop is missed, each running part still finds
out here: the heartbeat thread reports the job's status every beat, and the
progress callback reads it again between chunks (at most every
``min_interval_seconds``). Either way the next chunk boundary raises
``JobCancelledError``, which the worker treats as a quiet exit: the job is
already failed, so it publishes nothing and uploads nothing.

The reads use the job store the worker already has (DynamoDB ``GetItem`` on
AWS), so no new permission or service is involved.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from typing import Any, Protocol

logger = logging.getLogger(__name__)


class JobCancelledError(RuntimeError):
    """The job failed or disappeared while this task was still working on it."""


class WatchStore(Protocol):
    def get(self, job_id: str) -> Any: ...


class JobWatch:
    """Tracks whether the job this task works on is still alive."""

    def __init__(
        self,
        store: WatchStore,
        job_id: str,
        *,
        min_interval_seconds: float = 10.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._store = store
        self._job_id = job_id
        self._min_interval = max(0.0, min_interval_seconds)
        self._clock = clock
        self._last_read: float | None = None
        self._cancelled = threading.Event()

    @property
    def cancelled(self) -> bool:
        return self._cancelled.is_set()

    def note_status(self, status: str | None) -> None:
        """Called with the status each heartbeat wrote against."""
        if status == "failed" and not self._cancelled.is_set():
            logger.info("Job %s failed elsewhere; stopping at the next chunk", self._job_id)
            self._cancelled.set()

    def check(self, *, force: bool = False) -> None:
        """Raise ``JobCancelledError`` if the job has failed or is gone.

        Reads the store at most once per interval unless ``force``; a read
        error is not a reason to stop, so it is ignored.
        """
        if self._cancelled.is_set():
            raise JobCancelledError(f"job {self._job_id} is no longer running")
        now = self._clock()
        if not force and self._last_read is not None and now - self._last_read < self._min_interval:
            return
        self._last_read = now
        try:
            document = self._store.get(self._job_id)
        except Exception:
            # No exception details: they could echo the job document.
            logger.warning("Could not read the status of job %s", self._job_id)
            return
        if document is None:
            self._cancelled.set()
        else:
            self.note_status(document.get("status"))
        if self._cancelled.is_set():
            raise JobCancelledError(f"job {self._job_id} is no longer running")
