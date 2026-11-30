"""Client for the Vertex AI GPU endpoint, used by the Cloud Run job (#52).

A deployment that has scaled to zero answers 429 ("Model is not yet ready for
inference") and starts a node; the request is dropped, not queued. The client
therefore pings until the node answers, then sends the clone once. Both waits
are bounded by the job deadline the caller passes in.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol

logger = logging.getLogger(__name__)

# Statuses that mean "not ready yet, try again": scale-up from zero (429),
# a node that is starting or busy, and gateway errors while it comes up.
RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})


class GpuEndpointError(RuntimeError):
    """The endpoint refused or failed the clone; the job ends ``failed``."""


class GpuScaleUpTimeout(GpuEndpointError):
    """No node answered within the scale-up limit."""


class HttpResponse(Protocol):
    status_code: int

    def json(self) -> Any: ...


PostFunction = Callable[[str, dict[str, Any], float], HttpResponse]


@dataclass(frozen=True)
class GpuSettings:
    predict_url: str
    scaleup_timeout_seconds: float = 900.0
    ping_timeout_seconds: float = 30.0

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> GpuSettings | None:
        url = (env.get("VOICE_GPU_PREDICT_URL") or "").strip()
        if not url:
            return None
        try:
            scaleup = float(env.get("VOICE_GPU_SCALEUP_TIMEOUT_SECONDS") or 900)
        except ValueError:
            scaleup = 900.0
        return cls(predict_url=url, scaleup_timeout_seconds=max(60.0, scaleup))


def authorized_post() -> PostFunction:
    """POST with the job's service account credentials (Application Default Credentials)."""
    import google.auth
    from google.auth.transport.requests import AuthorizedSession

    credentials, _project = google.auth.default(
        scopes=["https://www.googleapis.com/auth/cloud-platform"]
    )
    session = AuthorizedSession(credentials)

    def post(url: str, body: dict[str, Any], timeout: float) -> HttpResponse:
        return session.post(url, json=body, timeout=timeout)

    return post


class GpuClient:
    def __init__(
        self,
        settings: GpuSettings,
        post: PostFunction | None = None,
        *,
        sleep: Callable[[float], None] = time.sleep,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._settings = settings
        self._post = post
        self._sleep = sleep
        self._monotonic = monotonic

    @property
    def post(self) -> PostFunction:
        if self._post is None:
            self._post = authorized_post()
        return self._post

    def wait_until_ready(
        self,
        on_waiting: Callable[[], None],
        time_left: Callable[[], float],
    ) -> float:
        """Ping until a node answers. Returns the seconds spent waiting.

        ``on_waiting`` runs once, on the first answer that isn't ready, so the
        job can tell the user it is waiting for the GPU.
        """
        started = self._monotonic()
        limit = min(self._settings.scaleup_timeout_seconds, max(0.0, time_left()))
        delay = 5.0
        notified = False
        while True:
            status = self._ping()
            if status == "ready":
                return self._monotonic() - started
            if not notified:
                notified = True
                on_waiting()
            waited = self._monotonic() - started
            if waited + delay > limit:
                raise GpuScaleUpTimeout(
                    f"the GPU endpoint was not ready after {int(waited)} s; try again later"
                )
            self._sleep(delay)
            delay = min(delay * 1.5, 30.0)

    def _ping(self) -> str:
        try:
            response = self.post(
                self._settings.predict_url,
                {"instances": [{"ping": True}]},
                self._settings.ping_timeout_seconds,
            )
        except Exception as error:  # connection reset or timeout while scaling
            logger.info("GPU endpoint ping failed: %s", type(error).__name__)
            return "waiting"
        if response.status_code in RETRYABLE_STATUSES:
            return "waiting"
        if response.status_code != 200:
            raise GpuEndpointError(f"the GPU endpoint answered {response.status_code}")
        predictions = _predictions(response)
        return "ready" if predictions and predictions[0].get("ready") else "waiting"

    def clone(self, instance: dict[str, Any], time_left: Callable[[], float]) -> dict[str, Any]:
        """Send one clone. A 429 (busy or scaled down again) is retried within the deadline."""
        delay = 10.0
        while True:
            timeout = max(1.0, time_left())
            response = self.post(
                self._settings.predict_url, {"instances": [instance]}, timeout
            )
            if response.status_code == 200:
                predictions = _predictions(response)
                if not predictions or not predictions[0].get("outputFile"):
                    raise GpuEndpointError("the GPU endpoint returned no output file")
                return predictions[0]
            if response.status_code in RETRYABLE_STATUSES and time_left() > delay:
                logger.info("GPU endpoint busy (%d); retrying", response.status_code)
                self._sleep(delay)
                delay = min(delay * 1.5, 60.0)
                continue
            raise GpuEndpointError(
                f"the GPU endpoint answered {response.status_code}: {_error_text(response)}"
            )


def _predictions(response: HttpResponse) -> list[dict[str, Any]]:
    try:
        body = response.json()
    except Exception:
        return []
    predictions = body.get("predictions") if isinstance(body, dict) else None
    return [p for p in predictions or [] if isinstance(p, dict)]


def _error_text(response: HttpResponse) -> str:
    """The server's short error field only; never the request."""
    try:
        body = response.json()
    except Exception:
        return "no details"
    if isinstance(body, dict):
        error = body.get("error")
        if isinstance(error, dict):
            error = error.get("message")
        if isinstance(error, str):
            return error[:200]
    return "no details"
