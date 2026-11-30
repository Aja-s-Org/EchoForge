"""Voice job persistence shared by the API and the Cloud Run job.

The claim rules mirror ``claimTransition`` in
``apps/backend-api/src/jobs/job-store.ts``: a job can be claimed from
``queued`` or from ``dispatched`` when nobody owns it yet, and only the winning
execution may re-claim it. Claims and updates are transactional in Firestore.
"""

from __future__ import annotations

import os
import threading
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping, Protocol
from uuid import uuid4

from .job_schema import validate_job

JobDocument = dict[str, Any]

TIMESTAMP_FIELDS = frozenset(
    {
        "createdAt",
        "startedAt",
        "completedAt",
        "updatedAt",
        "expiresAt",
        "heartbeatAt",
        "leaseUntil",
        "dispatchedAt",
        "lastQueuedPublishAt",
    }
)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_timestamp(value: datetime | None = None) -> str:
    """Use the same wire format as ``Date.toISOString()`` in the API."""
    return (value or utc_now()).astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_timestamp(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _clean(document: Mapping[str, Any]) -> JobDocument:
    """Drop unset fields: Firestore documents follow the schema exactly."""
    return {key: value for key, value in document.items() if value is not None}


def _transaction_snapshot(transaction: Any, ref: Any) -> Any:
    """Read one document in a transaction across Firestore client versions.

    google-cloud-firestore 2.21 returns a one-element generator from
    ``Transaction.get(document_ref)``; older clients return the snapshot.
    """
    result = transaction.get(ref)
    if hasattr(result, "__next__"):
        return next(result, None)
    return result


def claim_transition(
    job: Mapping[str, Any],
    owner_id: str,
    now: datetime | None = None,
) -> JobDocument | None:
    """Return the fields a successful claim writes, or ``None`` if it loses."""
    status = job.get("status")
    owner = job.get("executionName")
    claimable = status == "queued" or (
        status == "dispatched" and (not owner or owner == owner_id)
    )
    if not claimable:
        return None

    moment = now or utc_now()
    started_at = job.get("startedAt")
    return {
        "status": "running",
        "executionName": owner_id,
        "startedAt": started_at if started_at is not None else iso_timestamp(moment),
        "heartbeatAt": iso_timestamp(moment),
        "updatedAt": iso_timestamp(moment),
    }


TERMINAL_STATUSES = frozenset({"completed", "failed"})


def claim_part_transition(
    job: Mapping[str, Any],
    owner_id: str,
    part: int,
    now: datetime | None = None,
) -> JobDocument | None:
    """Claim one part of a split clone (#52) for a task of ``owner_id``.

    Every task of the execution claims its own part. The first claim also
    moves the job to ``running`` like ``claim_transition``; later claims need
    the same execution to own the job already. A part is claimed once, so a
    retried task finds its part taken and exits.
    """
    status = job.get("status")
    owner = job.get("executionName")
    if status in TERMINAL_STATUSES:
        return None
    if owner and owner != owner_id:
        return None
    if not owner and status not in ("queued", "dispatched"):
        return None
    texts = job.get("partTexts") or []
    if not 0 <= part < len(texts):
        return None
    claims = dict(job.get("partClaims") or {})
    if str(part) in claims:
        return None

    moment = iso_timestamp(now)
    claims[str(part)] = moment
    patch: JobDocument = {"partClaims": claims, "heartbeatAt": moment, "updatedAt": moment}
    if status in ("queued", "dispatched"):
        patch.update(
            {
                "status": "running",
                "executionName": owner_id,
                "startedAt": job.get("startedAt") or moment,
            }
        )
    return patch


def record_part_transition(
    job: Mapping[str, Any], part: int, output_file: str
) -> tuple[JobDocument | None, bool]:
    """Record a finished part; return (patch, whether this task joins the parts).

    The task that records the last missing part is elected to join them, once.
    Nothing is recorded for a job that has already failed or completed.
    """
    if job.get("status") in TERMINAL_STATUSES:
        return None, False
    outputs = dict(job.get("partOutputs") or {})
    outputs[str(part)] = output_file
    patch: JobDocument = {"partOutputs": outputs}
    count = len(job.get("partTexts") or [])
    elected = len(outputs) >= count and job.get("assembledBy") is None
    if elected:
        patch["assembledBy"] = part
    return patch, elected


class JobStore(Protocol):
    """Minimal contract used by the worker; SNS-style stores can come later."""

    def create(self, job: Mapping[str, Any]) -> JobDocument: ...

    def get(self, job_id: str) -> JobDocument | None: ...

    def claim(self, job_id: str, owner_id: str) -> bool: ...

    def update(self, job_id: str, patch: Mapping[str, Any]) -> JobDocument | None: ...

    def claim_part(self, job_id: str, owner_id: str, part: int) -> bool: ...

    def record_part_output(self, job_id: str, part: int, output_file: str) -> bool: ...


class InMemoryJobStore:
    """Synchronous test/local implementation with atomic claims."""

    def __init__(self) -> None:
        self._jobs: dict[str, JobDocument] = {}
        self._lock = threading.RLock()

    def create(self, job: Mapping[str, Any]) -> JobDocument:
        now = utc_now()
        document = _clean(job)
        document.setdefault("id", uuid4().hex)
        document.setdefault("status", "queued")
        document.setdefault("createdAt", iso_timestamp(now))
        document.setdefault("updatedAt", iso_timestamp(now))
        document.setdefault("expiresAt", iso_timestamp(now + timedelta(days=1)))
        validate_job(document)

        with self._lock:
            self._jobs[str(document["id"])] = deepcopy(document)
        return deepcopy(document)

    def get(self, job_id: str) -> JobDocument | None:
        with self._lock:
            document = self._jobs.get(job_id)
            return deepcopy(document) if document else None

    def claim(self, job_id: str, owner_id: str) -> bool:
        with self._lock:
            current = self._jobs.get(job_id)
            if current is None:
                return False
            patch = claim_transition(current, owner_id)
            if patch is None:
                return False
            updated = {**current, **patch}
            validate_job(updated)
            self._jobs[job_id] = updated
            return True

    def update(self, job_id: str, patch: Mapping[str, Any]) -> JobDocument | None:
        with self._lock:
            current = self._jobs.get(job_id)
            if current is None:
                return None
            immutable = {"id", "createdAt"}
            changes = {
                key: value
                for key, value in patch.items()
                if key not in immutable
            }
            updated = {**current, **changes}
            for key, value in changes.items():
                if value is None:
                    updated.pop(key, None)
            updated["updatedAt"] = iso_timestamp()
            validate_job(updated)
            self._jobs[job_id] = updated
            return deepcopy(updated)

    def _modify(self, job_id: str, decide: Any) -> Any:
        """Atomically apply ``decide(current) -> (patch | None, result)``."""
        with self._lock:
            current = self._jobs.get(job_id)
            if current is None:
                return None
            patch, result = decide(deepcopy(current))
            if patch:
                updated = {**current, **patch}
                validate_job(updated)
                self._jobs[job_id] = updated
            return result

    def claim_part(self, job_id: str, owner_id: str, part: int) -> bool:
        def decide(job: JobDocument) -> tuple[JobDocument | None, bool]:
            patch = claim_part_transition(job, owner_id, part)
            return patch, patch is not None

        return bool(self._modify(job_id, decide))

    def record_part_output(self, job_id: str, part: int, output_file: str) -> bool:
        return bool(
            self._modify(job_id, lambda job: record_part_transition(job, part, output_file))
        )


class FirestoreJobStore:
    """Native Firestore implementation. One document per job in a collection."""

    def __init__(
        self,
        collection_name: str = "voice-jobs",
        *,
        project: str | None = None,
        client: Any = None,
    ) -> None:
        # Imported lazily: unit tests with fakes need no Google client library.
        from google.cloud import firestore

        self._firestore = firestore
        self._db = client or firestore.Client(project=project)
        self._collection_name = collection_name

    def create(self, job: Mapping[str, Any]) -> JobDocument:
        now = utc_now()
        document = _clean(job)
        document.setdefault("id", uuid4().hex)
        document.setdefault("status", "queued")
        document.setdefault("createdAt", iso_timestamp(now))
        document.setdefault("updatedAt", iso_timestamp(now))
        document.setdefault("expiresAt", iso_timestamp(now + timedelta(days=1)))
        validate_job(document)
        self._collection.document(str(document["id"])).set(self._serialize(document))
        return document

    def get(self, job_id: str) -> JobDocument | None:
        snapshot = self._collection.document(job_id).get()
        if not snapshot.exists:
            return None
        document = self._deserialize(snapshot.to_dict() or {}, job_id)
        validate_job(document)
        return document

    def claim(self, job_id: str, owner_id: str) -> bool:
        ref = self._collection.document(job_id)

        @self._firestore.transactional
        def claim_in_transaction(transaction: Any) -> bool:
            snapshot = _transaction_snapshot(transaction, ref)
            if snapshot is None or not snapshot.exists:
                return False
            current = self._deserialize(snapshot.to_dict() or {}, job_id)
            patch = claim_transition(current, owner_id)
            if patch is None:
                return False
            transaction.update(ref, self._serialize(patch))
            return True

        return claim_in_transaction(self._db.transaction())

    def update(self, job_id: str, patch: Mapping[str, Any]) -> JobDocument | None:
        ref = self._collection.document(job_id)

        @self._firestore.transactional
        def update_in_transaction(transaction: Any) -> JobDocument | None:
            snapshot = _transaction_snapshot(transaction, ref)
            if snapshot is None or not snapshot.exists:
                return None
            current = self._deserialize(snapshot.to_dict() or {}, job_id)
            changes = dict(patch)
            updated = {**current, **changes}
            for key, value in changes.items():
                if value is None:
                    updated.pop(key, None)
            updated["updatedAt"] = iso_timestamp()
            validate_job(updated)

            serialized = {
                key: self._firestore.DELETE_FIELD if value is None else self._serialize({key: value})[key]
                for key, value in changes.items()
            }
            serialized["updatedAt"] = self._serialize({"updatedAt": updated["updatedAt"]})["updatedAt"]
            transaction.update(ref, serialized)
            return updated

        return update_in_transaction(self._db.transaction())

    def _modify(self, job_id: str, decide: Any) -> Any:
        """Atomically apply ``decide(current) -> (patch | None, result)``.

        Only the fields in the patch are written, so this never overwrites
        fields the API writes from events (``parts``, ``status`` on events).
        """
        ref = self._collection.document(job_id)

        @self._firestore.transactional
        def modify_in_transaction(transaction: Any) -> Any:
            snapshot = _transaction_snapshot(transaction, ref)
            if snapshot is None or not snapshot.exists:
                return None
            current = self._deserialize(snapshot.to_dict() or {}, job_id)
            patch, result = decide(current)
            if patch:
                validate_job({**current, **patch})
                transaction.update(ref, self._serialize(patch))
            return result

        return modify_in_transaction(self._db.transaction())

    def claim_part(self, job_id: str, owner_id: str, part: int) -> bool:
        def decide(job: JobDocument) -> tuple[JobDocument | None, bool]:
            patch = claim_part_transition(job, owner_id, part)
            return patch, patch is not None

        return bool(self._modify(job_id, decide))

    def record_part_output(self, job_id: str, part: int, output_file: str) -> bool:
        return bool(
            self._modify(job_id, lambda job: record_part_transition(job, part, output_file))
        )

    @property
    def _collection(self) -> Any:
        return self._db.collection(self._collection_name)

    def _serialize(self, document: Mapping[str, Any]) -> JobDocument:
        result: JobDocument = {}
        for key, value in document.items():
            if key in TIMESTAMP_FIELDS and isinstance(value, str):
                result[key] = _parse_timestamp(value)
            else:
                result[key] = value
        return result

    def _deserialize(self, data: Mapping[str, Any], job_id: str) -> JobDocument:
        result: JobDocument = {}
        for key, value in data.items():
            if key in TIMESTAMP_FIELDS and isinstance(value, datetime):
                result[key] = iso_timestamp(value)
            else:
                result[key] = value
        result["id"] = job_id
        return result


def create_job_store(env: Mapping[str, str] | None = None) -> JobStore:
    """The Cloud Run job uses Firestore; ``JOB_STORE=memory`` aids local runs."""
    env = os.environ if env is None else env
    store_type = (env.get("JOB_STORE") or "firestore").lower()
    collection = env.get("FIRESTORE_COLLECTION") or "voice-jobs"
    if store_type == "memory":
        return InMemoryJobStore()
    if store_type == "firestore":
        return FirestoreJobStore(
            collection,
            project=env.get("GOOGLE_CLOUD_PROJECT") or env.get("GCLOUD_PROJECT"),
        )
    raise ValueError(f"Unsupported JOB_STORE type: {store_type}")
