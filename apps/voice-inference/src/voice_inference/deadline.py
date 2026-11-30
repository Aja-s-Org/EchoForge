"""Stop a job just before Cloud Run's task timeout kills it.

Cloud Run kills the container at the task timeout without a signal the worker
can act on, so no terminal event is published and the sweep only notices
about three minutes later. Terraform passes ``VOICE_JOB_DEADLINE_SECONDS``, a
few minutes under the timeout; when it passes, the worker reports a timeout
failure itself and exits.

F5-TTS generation cannot be interrupted from Python, so the deadline runs on a
timer thread. ``TerminalGuard`` makes sure only one of the worker and the
timer publishes the job's terminal event.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable


class TerminalGuard:
    """Lets exactly one caller publish the terminal event."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._owner: str | None = None
        self.timed_out_done = threading.Event()

    def take(self, owner: str) -> bool:
        with self._lock:
            if self._owner is None:
                self._owner = owner
                return True
            return False

    @property
    def owner(self) -> str | None:
        with self._lock:
            return self._owner


class Deadline:
    """Calls ``on_expire`` once after ``seconds`` unless cancelled first."""

    def __init__(self, seconds: float, on_expire: Callable[[], None]) -> None:
        if seconds <= 0:
            raise ValueError("deadline must be positive")
        self.seconds = seconds
        self._timer = threading.Timer(seconds, on_expire)
        self._timer.daemon = True
        self._timer.name = "job-deadline"
        self._started: float | None = None

    def start(self) -> None:
        self._started = time.monotonic()
        self._timer.start()

    def remaining(self) -> float:
        """Seconds until the deadline fires; the full span before ``start``."""
        if self._started is None:
            return self.seconds
        return max(0.0, self.seconds - (time.monotonic() - self._started))

    def cancel(self) -> None:
        self._timer.cancel()


def timeout_error(seconds: float) -> str:
    """The failed event's error; the API shows it to the client as-is."""
    return (
        f"TimeoutError: the voice job did not finish within its {int(seconds)} s "
        "time limit and was stopped; use a shorter text"
    )
