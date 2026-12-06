"""Voice job persistence shared by the API and the Cloud Run job.

The claim rules mirror ``claimTransition`` in
``apps/backend-api/src/jobs/job-store.ts``: a job can be claimed from
``queued`` or from ``dispatched`` when nobody owns it yet, and only the winning
execution may re-claim it. Claims and updates are transactional in Firestore.
"""

from __future__ import annotations

import os
import threading
import time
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
    # The claim is the part's first heartbeat (#132). It also marks the job as
    # claimed by a worker that beats per part, so the API judges every part by
    # its own heartbeat from the first claim on.
    beats = dict(job.get("partHeartbeats") or {})
    beats[str(part)] = moment
    patch: JobDocument = {
        "partClaims": claims,
        "partHeartbeats": beats,
        "heartbeatAt": moment,
        "updatedAt": moment,
    }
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


def part_heartbeat_transition(
    job: Mapping[str, Any], part: int, now: datetime | None = None
) -> tuple[JobDocument | None, JobDocument]:
    """One part's heartbeat (#132); return (patch, the job after it).

    Writes ``partHeartbeats.<part>`` and the job's ``heartbeatAt``. A finished
    job is left alone, and is returned as it is so the caller sees ``failed``.
    """
    if job.get("status") in TERMINAL_STATUSES:
        return None, dict(job)
    moment = iso_timestamp(now)
    beats = dict(job.get("partHeartbeats") or {})
    beats[str(part)] = moment
    patch: JobDocument = {"partHeartbeats": beats, "heartbeatAt": moment}
    return patch, {**job, **patch}


class JobStore(Protocol):
    """Minimal contract used by the worker; SNS-style stores can come later."""

    def create(self, job: Mapping[str, Any]) -> JobDocument: ...

    def get(self, job_id: str) -> JobDocument | None: ...

    def claim(self, job_id: str, owner_id: str) -> bool: ...

    def update(
        self, job_id: str, patch: Mapping[str, Any], *, unless_terminal: bool = False
    ) -> JobDocument | None:
        """Patch the job; return it, or None if it is missing.

        With ``unless_terminal`` (the worker's fallback terminal write, #132),
        nothing is written to a job that is already completed or failed, and
        None is returned, so a fallback can never flip one into the other.
        """
        ...

    def claim_part(self, job_id: str, owner_id: str, part: int) -> bool: ...

    def record_part_output(self, job_id: str, part: int, output_file: str) -> bool: ...

    def record_part_heartbeat(self, job_id: str, part: int) -> JobDocument | None: ...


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

    def update(
        self, job_id: str, patch: Mapping[str, Any], *, unless_terminal: bool = False
    ) -> JobDocument | None:
        with self._lock:
            current = self._jobs.get(job_id)
            if current is None:
                return None
            if unless_terminal and current.get("status") in TERMINAL_STATUSES:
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

    def record_part_heartbeat(self, job_id: str, part: int) -> JobDocument | None:
        return self._modify(job_id, lambda job: part_heartbeat_transition(job, part))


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

    def update(
        self, job_id: str, patch: Mapping[str, Any], *, unless_terminal: bool = False
    ) -> JobDocument | None:
        ref = self._collection.document(job_id)

        @self._firestore.transactional
        def update_in_transaction(transaction: Any) -> JobDocument | None:
            snapshot = _transaction_snapshot(transaction, ref)
            if snapshot is None or not snapshot.exists:
                return None
            current = self._deserialize(snapshot.to_dict() or {}, job_id)
            if unless_terminal and current.get("status") in TERMINAL_STATUSES:
                return None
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

    def record_part_heartbeat(self, job_id: str, part: int) -> JobDocument | None:
        return self._modify(job_id, lambda job: part_heartbeat_transition(job, part))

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




class DynamoDBJobStore:
    """DynamoDB implementation of the shared worker job store.

    Claims and part ownership are conditional writes: the item is only mutated
    when the read snapshot still matches the owner/state rules. That keeps the
    same "two workers, one winner" guarantee the in-memory and Firestore stores
    provide. Internal bookkeeping fields are stripped before validation.
    """

    _INTERNAL_FIELDS = {
        "_version",
        "_leaseUntilEpoch",
        "_heartbeatAtEpoch",
        "_queuedAtEpoch",
    }

    _MAX_RETRIES = 8

    def __init__(
        self,
        table_name: str = "echoforge-voice-jobs",
        *,
        endpoint_url: str | None = None,
        region: str | None = None,
    ) -> None:
        import boto3
        from botocore.exceptions import ClientError

        self._table_name = table_name
        self._ClientError = ClientError
        self._client = boto3.client(
            "dynamodb",
            endpoint_url=endpoint_url,
            region_name=region or os.environ.get("AWS_REGION") or "us-west-2",
        )

    @staticmethod
    def _to_epoch(value: str | datetime | int | float | None) -> int | None:
        if value is None:
            return None
        if isinstance(value, (int, float)):
            return int(value)
        if isinstance(value, datetime):
            return int(value.timestamp())
        if isinstance(value, str):
            return int(_parse_timestamp(value).timestamp())
        return None

    def _serialize(self, document: Mapping[str, Any]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in document.items():
            if value is None or key in self._INTERNAL_FIELDS:
                continue
            if key in TIMESTAMP_FIELDS and isinstance(value, str):
                if key == "expiresAt":
                    epoch = self._to_epoch(value)
                    if epoch is not None:
                        result[key] = epoch
                else:
                    result[key] = value
            elif isinstance(value, datetime):
                if key == "expiresAt":
                    result[key] = int(value.timestamp())
                else:
                    result[key] = iso_timestamp(value)
            else:
                result[key] = value
        return result

    def _deserialize(self, data: Mapping[str, Any], job_id: str) -> JobDocument:
        result: JobDocument = {}
        for key, value in data.items():
            if key in self._INTERNAL_FIELDS:
                continue
            if key in TIMESTAMP_FIELDS:
                if isinstance(value, (int, float)):
                    result[key] = iso_timestamp(
                        datetime.fromtimestamp(int(value), tz=timezone.utc)
                    )
                elif isinstance(value, str):
                    result[key] = value
                else:
                    result[key] = value
            else:
                result[key] = value
        result["id"] = job_id
        return result

    @staticmethod
    def _is_expired(document: Mapping[str, Any]) -> bool:
        expires = document.get("expiresAt")
        if isinstance(expires, str):
            try:
                return _parse_timestamp(expires) <= utc_now()
            except ValueError:
                return False
        if isinstance(expires, (int, float)):
            return int(expires) <= int(utc_now().timestamp())
        return False

    def _item_version(self, item: Mapping[str, Any]) -> int:
        version = item.get("_version")
        if isinstance(version, dict) and "N" in version:
            try:
                return int(version["N"])
            except ValueError:
                return 1
        if isinstance(version, (int, float)):
            return int(version)
        return 1

    @staticmethod
    def _job_limit_id(web_session_id: str) -> str:
        return f"__limit:tab:{web_session_id}"

    def _is_conflict(self, exc: Exception) -> bool:
        if not isinstance(exc, self._ClientError):
            return False
        response = exc.response
        code = response.get("Error", {}).get("Code")
        if code in {
            "ConditionalCheckFailedException",
            "TransactionConflictException",
        }:
            return True
        if code != "TransactionCanceledException":
            return False

        # Retry only a lost condition or an item-level transaction conflict.
        # Validation and throughput errors must surface to the caller.
        reasons = response.get("CancellationReasons", [])
        return any(
            reason.get("Code") in {"ConditionalCheckFailed", "TransactionConflict"}
            for reason in reasons
        )

    @staticmethod
    def _wait_before_retry(attempt: int) -> None:
        time.sleep(min(0.05, 0.001 * (2**attempt)))

    def _get_job_limit(self, web_session_id: str) -> tuple[int, int, dict[str, int]]:
        response = self._client.get_item(
            TableName=self._table_name,
            Key={"id": {"S": self._job_limit_id(web_session_id)}},
            ConsistentRead=True,
        )
        item = self._from_dynamo(response.get("Item") or {})
        version = int(item.get("_version") or 0)
        active = int(item.get("active") or 0)
        recent = item.get("recent")
        return version, active, recent if isinstance(recent, dict) else {}

    def _job_limit_update(
        self,
        web_session_id: str,
        version: int,
        active: int,
        recent: Mapping[str, int],
    ) -> dict[str, Any]:
        return {
            "TableName": self._table_name,
            "Key": {"id": {"S": self._job_limit_id(web_session_id)}},
            "UpdateExpression": (
                "SET #active = :active, #recent = :recent, "
                "#expiresAt = :expiresAt, #version = :next"
            ),
            "ConditionExpression": (
                "attribute_not_exists(#version) OR #version = :expected"
            ),
            "ExpressionAttributeNames": {
                "#active": "active",
                "#recent": "recent",
                "#expiresAt": "expiresAt",
                "#version": "_version",
            },
            "ExpressionAttributeValues": {
                ":active": {"N": str(active)},
                ":recent": self._to_dynamo_value(dict(recent)),
                ":expiresAt": {
                    "N": str(
                        int((utc_now() + timedelta(hours=25)).timestamp())
                    )
                },
                ":next": {"N": str(version + 1)},
                ":expected": {"N": str(version)},
            },
        }

    def _release_job_limit(
        self,
        web_session_id: str,
        job_id: str,
        *,
        remove_recent: bool = False,
        decrement_active: bool = True,
    ) -> dict[str, Any] | None:
        version, active, recent = self._get_job_limit(web_session_id)
        if version == 0:
            return None
        if remove_recent:
            recent.pop(job_id, None)
        return self._job_limit_update(
            web_session_id,
            version,
            max(0, active - 1) if decrement_active else active,
            recent,
        )

    def _read_item(self, job_id: str) -> tuple[JobDocument, int] | None:
        response = self._client.get_item(
            TableName=self._table_name,
            Key={"id": {"S": job_id}},
            ConsistentRead=True,
        )
        item = response.get("Item")
        if not item:
            return None
        raw = self._from_dynamo(item)
        document = self._deserialize(raw, job_id)
        if self._is_expired(document):
            version = self._item_version(item)
            web_session_id = document.get("webSessionId")
            release = (
                self._release_job_limit(
                    web_session_id,
                    job_id,
                    remove_recent=True,
                    decrement_active=document.get("status") not in TERMINAL_STATUSES,
                )
                if isinstance(web_session_id, str)
                else None
            )
            try:
                if release is None:
                    self._client.delete_item(
                        TableName=self._table_name,
                        Key={"id": {"S": job_id}},
                        ConditionExpression="#version = :expected",
                        ExpressionAttributeNames={"#version": "_version"},
                        ExpressionAttributeValues={
                            ":expected": {"N": str(version)}
                        },
                    )
                else:
                    self._client.transact_write_items(
                        TransactItems=[
                            {
                                "Delete": {
                                    "TableName": self._table_name,
                                    "Key": {"id": {"S": job_id}},
                                    "ConditionExpression": "#version = :expected",
                                    "ExpressionAttributeNames": {
                                        "#version": "_version"
                                    },
                                    "ExpressionAttributeValues": {
                                        ":expected": {"N": str(version)}
                                    },
                                }
                            },
                            {"Update": release},
                        ]
                    )
            except self._ClientError as exc:
                if not self._is_conflict(exc):
                    raise
            return None
        validate_job(document)
        return document, self._item_version(item)

    def create(self, job: Mapping[str, Any]) -> JobDocument:
        now = utc_now()
        document = _clean(job)
        document.setdefault("id", uuid4().hex)
        document.setdefault("status", "queued")
        document.setdefault("createdAt", iso_timestamp(now))
        document.setdefault("updatedAt", iso_timestamp(now))
        document.setdefault("expiresAt", iso_timestamp(now + timedelta(days=1)))
        validate_job(document)

        item = self._to_dynamo(self._serialize(document))
        item["_version"] = {"N": "1"}
        heartbeat = self._to_epoch(document.get("heartbeatAt") or document.get("startedAt") or document.get("updatedAt"))
        queued = self._to_epoch(document.get("lastQueuedPublishAt") or document.get("createdAt"))
        lease = self._to_epoch(document.get("leaseUntil"))
        if heartbeat is not None:
            item["_heartbeatAtEpoch"] = {"N": str(heartbeat)}
        if queued is not None:
            item["_queuedAtEpoch"] = {"N": str(queued)}
        if lease is not None:
            item["_leaseUntilEpoch"] = {"N": str(lease)}

        web_session_id = document.get("webSessionId")
        if not isinstance(web_session_id, str):
            self._client.put_item(
                TableName=self._table_name,
                Item=item,
                ConditionExpression="attribute_not_exists(id)",
            )
            return document

        # Keep the API's per-tab counter in step when a job is created through
        # this store. Production jobs are created by the API, but the worker and
        # API must not leave different bookkeeping shapes behind.
        created_epoch = self._to_epoch(document["createdAt"])
        hour_ago = int(utc_now().timestamp()) - 60 * 60
        active_increment = (
            0 if document["status"] in TERMINAL_STATUSES else 1
        )
        for attempt in range(self._MAX_RETRIES):
            version, active, recent = self._get_job_limit(web_session_id)
            recent = {
                job_id: epoch
                for job_id, epoch in recent.items()
                if isinstance(epoch, int) and epoch >= hour_ago
            }
            if created_epoch is not None:
                recent[str(document["id"])] = created_epoch
            try:
                self._client.transact_write_items(
                    TransactItems=[
                        {
                            "Put": {
                                "TableName": self._table_name,
                                "Item": item,
                                "ConditionExpression": "attribute_not_exists(id)",
                            }
                        },
                        {
                            "Update": self._job_limit_update(
                                web_session_id,
                                version,
                                active + active_increment,
                                recent,
                            )
                        },
                    ]
                )
                return document
            except self._ClientError as exc:
                if not self._is_conflict(exc):
                    raise
                self._wait_before_retry(attempt)
        raise RuntimeError("could not create DynamoDB job because of contention")

    def get(self, job_id: str) -> JobDocument | None:
        read = self._read_item(job_id)
        return read[0] if read else None

    def _derived_epoch_fields(
        self, current: Mapping[str, Any], patch: Mapping[str, Any]
    ) -> dict[str, int | None]:
        """Keep the API sweep-index attributes in step with visible dates."""
        updated = {**current, **{k: v for k, v in patch.items() if v is not None}}
        heartbeat = (
            updated.get("heartbeatAt")
            or updated.get("startedAt")
            or updated.get("updatedAt")
        )
        queued = updated.get("lastQueuedPublishAt") or updated.get("createdAt")
        lease = updated.get("leaseUntil")
        result: dict[str, int | None] = {
            "_heartbeatAtEpoch": self._to_epoch(heartbeat),
            "_queuedAtEpoch": self._to_epoch(queued),
        }
        if "leaseUntil" in patch and patch["leaseUntil"] is None:
            result["_leaseUntilEpoch"] = None
        elif lease is not None:
            result["_leaseUntilEpoch"] = self._to_epoch(lease)
        return result

    def _update(
        self,
        job_id: str,
        patch: Mapping[str, Any],
        *,
        expected_version: int,
        current: Mapping[str, Any],
        extra_condition: str | None = None,
        extra_names: Mapping[str, str] | None = None,
        extra_values: Mapping[str, Any] | None = None,
    ) -> bool:
        serialized = self._serialize(patch)
        # _serialize intentionally drops private fields; add the derived ones
        # after it so DynamoDB still receives them.
        removes: list[str] = []
        for key, value in self._derived_epoch_fields(current, patch).items():
            if value is None:
                removes.append(f"#{key}")
                continue
            serialized[key] = value
        names = {f"#{k}": k for k in serialized}
        for key in removes:
            names[f"#{key}"] = key
        values = {
            f":{k}": self._to_dynamo_value(v) for k, v in serialized.items()
        }
        set_parts = [f"#{k} = :{k}" for k in serialized]
        names["#version"] = "_version"
        values[":nextVersion"] = {"N": str(expected_version + 1)}
        values[":expectedVersion"] = {"N": str(expected_version)}
        set_parts.append("#version = :nextVersion")
        condition = "attribute_exists(id) AND #version = :expectedVersion"
        if extra_condition:
            condition += f" AND {extra_condition}"
        if extra_names:
            names.update(extra_names)
        if extra_values:
            for key, value in extra_values.items():
                values[key] = (
                    value
                    if isinstance(value, dict)
                    and set(value.keys())
                    & {"S", "N", "BOOL", "L", "M", "NULL"}
                    else self._to_dynamo_value(value)
                )
        expression = "SET " + ", ".join(set_parts)
        if removes:
            expression += " REMOVE " + ", ".join(removes)
        try:
            self._client.update_item(
                TableName=self._table_name,
                Key={"id": {"S": job_id}},
                UpdateExpression=expression,
                ConditionExpression=condition,
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values,
            )
            return True
        except self._ClientError as exc:
            if self._is_conflict(exc):
                return False
            raise

    def claim(self, job_id: str, owner_id: str) -> bool:
        for attempt in range(self._MAX_RETRIES):
            read = self._read_item(job_id)
            if read is None:
                return False
            current, version = read
            patch = claim_transition(current, owner_id)
            if patch is None:
                return False
            if self._update(
                job_id,
                patch,
                expected_version=version,
                current=current,
                extra_condition=(
                    "#status IN (:queued, :dispatched) AND "
                    "(attribute_not_exists(executionName) OR executionName = :owner)"
                ),
                extra_names={"#status": "status"},
                extra_values={
                    ":queued": {"S": "queued"},
                    ":dispatched": {"S": "dispatched"},
                    ":owner": {"S": owner_id},
                },
            ):
                return True
            self._wait_before_retry(attempt)
        return False

    def update(
        self, job_id: str, patch: Mapping[str, Any], *, unless_terminal: bool = False
    ) -> JobDocument | None:
        for attempt in range(self._MAX_RETRIES):
            updated, retry = self._update_once(
                job_id, patch, unless_terminal=unless_terminal
            )
            if not retry:
                return updated
            self._wait_before_retry(attempt)
        return None

    def _update_once(
        self,
        job_id: str,
        patch: Mapping[str, Any],
        *,
        unless_terminal: bool = False,
    ) -> tuple[JobDocument | None, bool]:
        read = self._read_item(job_id)
        if read is None:
            return None, False
        current, version = read
        if unless_terminal and current.get("status") in TERMINAL_STATUSES:
            # Already completed or failed: the fallback has nothing to do.
            return None, False
        immutable = {"id", "createdAt"}
        changes = {k: v for k, v in patch.items() if k not in immutable}
        updated = {**current, **changes}
        for key, value in changes.items():
            if value is None:
                updated.pop(key, None)
        updated["updatedAt"] = iso_timestamp()
        validate_job(updated)

        names = {"#version": "_version"}
        values = {
            ":nextVersion": {"N": str(version + 1)},
            ":expectedVersion": {"N": str(version)},
        }
        sets = ["#version = :nextVersion"]
        removes = []
        for key, value in changes.items():
            names[f"#{key}"] = key
            if value is None:
                removes.append(f"#{key}")
            else:
                serialized = self._serialize({key: value})[key]
                values[f":{key}"] = self._to_dynamo_value(serialized)
                sets.append(f"#{key} = :{key}")
        names["#updatedAt"] = "updatedAt"
        values[":updatedAt"] = self._to_dynamo_value(updated["updatedAt"])
        sets.append("#updatedAt = :updatedAt")

        # Keep the API sweep GSIs current. Without these attributes a worker
        # heartbeat would leave the heartbeat index pointing at creation time.
        for key, value in self._derived_epoch_fields(current, changes).items():
            names[f"#{key}"] = key
            if value is None:
                removes.append(f"#{key}")
            else:
                values[f":{key}"] = self._to_dynamo_value(value)
                sets.append(f"#{key} = :{key}")

        expression = "SET " + ", ".join(sets)
        if removes:
            expression += " REMOVE " + ", ".join(removes)

        # The worker writes a terminal status directly only when it cannot
        # publish the event. Release the API's per-tab active count in the same
        # transaction so the fallback cannot strand a tab at its cap.
        becomes_terminal = changes.get("status") in TERMINAL_STATUSES
        was_active = current.get("status") not in TERMINAL_STATUSES
        web_session_id = current.get("webSessionId")
        release = (
            self._release_job_limit(web_session_id, job_id)
            if becomes_terminal
            and was_active
            and isinstance(web_session_id, str)
            else None
        )
        condition = "attribute_exists(id) AND #version = :expectedVersion"
        if unless_terminal:
            # The version check already rules out a concurrent write; this
            # states the rule in the write itself. A failed condition is a
            # conflict: the retry re-reads the item and, finding it terminal,
            # returns None ("already terminal") instead of writing.
            condition += " AND NOT #status IN (:completed, :failed)"
            names["#status"] = "status"
            values[":completed"] = {"S": "completed"}
            values[":failed"] = {"S": "failed"}
        job_update = {
            "TableName": self._table_name,
            "Key": {"id": {"S": job_id}},
            "UpdateExpression": expression,
            "ConditionExpression": condition,
            "ExpressionAttributeNames": names,
            "ExpressionAttributeValues": values,
        }
        try:
            if release is None:
                self._client.update_item(**job_update)
            else:
                self._client.transact_write_items(
                    TransactItems=[
                        {"Update": job_update},
                        {"Update": release},
                    ]
                )
        except self._ClientError as exc:
            if self._is_conflict(exc):
                return None, True
            raise
        return updated, False

    def claim_part(self, job_id: str, owner_id: str, part: int) -> bool:
        for attempt in range(self._MAX_RETRIES):
            read = self._read_item(job_id)
            if read is None:
                return False
            current, version = read
            patch = claim_part_transition(current, owner_id, part)
            if patch is None:
                return False
            if self._update(
                job_id,
                patch,
                expected_version=version,
                current=current,
                extra_condition=(
                    "(attribute_not_exists(partClaims) OR "
                    "attribute_not_exists(partClaims.#part))"
                ),
                extra_names={"#part": str(part)},
            ):
                return True
            self._wait_before_retry(attempt)
        return False

    def record_part_output(
        self, job_id: str, part: int, output_file: str
    ) -> bool:
        for attempt in range(self._MAX_RETRIES):
            read = self._read_item(job_id)
            if read is None:
                return False
            current, version = read
            if current.get("partOutputs", {}).get(str(part)) is not None:
                return False
            patch, elected = record_part_transition(
                current, part, output_file
            )
            if patch is None:
                return False
            extra_condition = "attribute_not_exists(partOutputs.#part)"
            extra_names = {"#part": str(part)}
            if elected:
                extra_condition += " AND attribute_not_exists(assembledBy)"
            if self._update(
                job_id,
                patch,
                expected_version=version,
                current=current,
                extra_condition=extra_condition,
                extra_names=extra_names,
            ):
                return elected
            self._wait_before_retry(attempt)
        return False

    def record_part_heartbeat(
        self, job_id: str, part: int
    ) -> JobDocument | None:
        """Write this part's heartbeat (#132) with the same version guard as a
        claim, so parallel parts merge their keys instead of overwriting."""
        for attempt in range(self._MAX_RETRIES):
            read = self._read_item(job_id)
            if read is None:
                return None
            current, version = read
            patch, updated = part_heartbeat_transition(current, part)
            if patch is None:
                return updated
            if self._update(
                job_id, patch, expected_version=version, current=current
            ):
                return updated
            self._wait_before_retry(attempt)
        return None

    @staticmethod
    def _to_dynamo_value(value: Any) -> Any:
        if isinstance(value, bool):
            return {"BOOL": value}
        if isinstance(value, str):
            return {"S": value}
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if isinstance(value, float) and value.is_integer():
                value = int(value)
            return {"N": str(value)}
        if isinstance(value, (list, tuple)):
            return {"L": [DynamoDBJobStore._to_dynamo_value(v) for v in value]}
        if isinstance(value, dict):
            return {
                "M": {
                    str(k): DynamoDBJobStore._to_dynamo_value(v)
                    for k, v in value.items()
                    if v is not None
                }
            }
        if value is None:
            return {"NULL": True}
        return {"S": str(value)}

    @staticmethod
    def _to_dynamo(document: Mapping[str, Any]) -> dict[str, Any]:
        return {k: DynamoDBJobStore._to_dynamo_value(v) for k, v in document.items() if v is not None}

    @staticmethod
    def _from_dynamo(item: Mapping[str, Any]) -> dict[str, Any]:
        def convert(value: Any) -> Any:
            if isinstance(value, dict):
                if "S" in value:
                    return value["S"]
                if "N" in value:
                    raw = value["N"]
                    try:
                        if "." in raw:
                            return float(raw)
                        return int(raw)
                    except ValueError:
                        return float(raw)
                if "BOOL" in value:
                    return bool(value["BOOL"])
                if "L" in value:
                    return [convert(v) for v in value["L"]]
                if "M" in value:
                    return {k: convert(v) for k, v in value["M"].items()}
                if "NULL" in value:
                    return None
            return value

        return {k: convert(v) for k, v in item.items()}

def create_job_store(env=None):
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
    if store_type == "dynamodb":
        return DynamoDBJobStore(
            table_name=env.get("DYNAMODB_TABLE") or "echoforge-voice-jobs",
            endpoint_url=env.get("DYNAMODB_ENDPOINT") or env.get("AWS_ENDPOINT_URL"),
            region=env.get("AWS_REGION") or env.get("AWS_DEFAULT_REGION"),
        )
    raise ValueError(f"Unsupported JOB_STORE type: {store_type}")
