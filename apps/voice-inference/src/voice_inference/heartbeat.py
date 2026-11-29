"""Store-only heartbeat, independent of Pub/Sub.

The worker writes ``heartbeatAt`` directly so #32's sweep can tell a live job
from one abandoned by a dead execution, even when the events topic is down.
"""

from __future__ import annotations

import logging
import threading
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
    ) -> None:
        if interval_seconds <= 0:
            raise ValueError("heartbeat interval must be positive")
        self._store = store
        self._job_id = job_id
        self._interval = interval_seconds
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

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            try:
                self._store.update(
                    self._job_id, {"heartbeatAt": iso_timestamp()}
                )
            except Exception:
                # No exception details: they could echo the job document.
                logger.error("Heartbeat failed for job %s", self._job_id)
