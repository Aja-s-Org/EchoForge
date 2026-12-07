"""Store-only heartbeat, independent of the event queue.

The worker writes ``heartbeatAt`` directly so #32's sweep can tell a live job
from one abandoned by a dead execution, even when the events queue is down.
A part of a split clone also writes its own ``partHeartbeats.<i>`` (#132), so
the sweep can fail the job when one part dies while the others still run.
Each beat returns the job, so the worker learns of a failure elsewhere (another
part, the sweep) within one interval even in the middle of a long chunk.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Any, Protocol

from .job_store import iso_timestamp

logger = logging.getLogger(__name__)


class HeartbeatStore(Protocol):
    def update(self, job_id: str, patch: dict[str, Any]) -> Any: ...


class Heartbeat:
    """Writes a timestamp every interval while a job is running."""

    def __init__(
        self,
        store: HeartbeatStore,
        job_id: str,
        interval_seconds: float = 30.0,
        *,
        part: int | None = None,
        on_status: Callable[[str | None], None] | None = None,
    ) -> None:
        if interval_seconds <= 0:
            raise ValueError("heartbeat interval must be positive")
        self._store = store
        self._job_id = job_id
        self._interval = interval_seconds
        self._part = part
        self._on_status = on_status
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._run,
            name=f"heartbeat-{self._job_id[:8]}",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=self._interval + 5)
            self._thread = None

    def beat(self) -> None:
        """Write one heartbeat and report the job's status; never raises."""
        try:
            if self._part is None:
                document = self._store.update(
                    self._job_id, {"heartbeatAt": iso_timestamp()}
                )
            else:
                document = self._store.record_part_heartbeat(  # type: ignore[attr-defined]
                    self._job_id, self._part
                )
        except Exception:
            # No exception details: they could echo the job document.
            logger.error("Heartbeat failed for job %s", self._job_id)
            return
        if document is None and self._part is not None:
            # The job is gone, or every retry lost a write race with the other
            # parts. Either way this beat was not recorded; enough lost beats in
            # a row and the sweep fails the job for a stale part.
            logger.warning(
                "Heartbeat for job %s part %d was not recorded", self._job_id, self._part
            )
        if self._on_status is not None and isinstance(document, dict):
            self._on_status(document.get("status"))

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            self.beat()
