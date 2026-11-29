"""Python JobStore tests, including a transactional Firestore emulator check."""

from __future__ import annotations

import os
import threading
from datetime import timedelta
from typing import Any

import pytest

from voice_inference.job_schema import validate_job
from voice_inference.job_store import (
    FirestoreJobStore,
    InMemoryJobStore,
    claim_transition,
    iso_timestamp,
    utc_now,
)


def job(**overrides: Any) -> dict[str, Any]:
    now = utc_now()
    document: dict[str, Any] = {
        "id": "b" * 32,
        "voiceSampleFile": "uploads/sample.wav",
        "transcription": "secret request words",
        "status": "queued",
        "createdAt": iso_timestamp(now),
        "updatedAt": iso_timestamp(now),
        "expiresAt": iso_timestamp(now + timedelta(days=1)),
    }
    document.update(overrides)
    validate_job(document)
    return document


def test_claim_transition_matches_the_typescript_rules() -> None:
    assert claim_transition(job(), "exec-1")["status"] == "running"

    started_at = iso_timestamp()
    preserved = claim_transition(job(startedAt=started_at), "exec-1")
    assert preserved is not None
    assert preserved["startedAt"] == started_at

    dispatched = job(status="dispatched", executionName="exec-1")
    assert claim_transition(dispatched, "exec-1") is not None
    assert claim_transition(dispatched, "exec-2") is None

    unowned = job(status="dispatched")
    assert claim_transition(unowned, "exec-2") is not None

    for status in ("running", "generating", "completed", "failed"):
        assert claim_transition(job(status=status), "exec-1") is None


def test_in_memory_store_claims_once_and_validates_writes() -> None:
    store = InMemoryJobStore()
    created = store.create(job())

    assert store.claim(created["id"], "exec-1") is True
    assert store.claim(created["id"], "exec-2") is False
    document = store.get(created["id"])
    assert document is not None
    assert document["executionName"] == "exec-1"
    validate_job(document)

    updated = store.update(
        created["id"],
        {"heartbeatAt": iso_timestamp(), "progress": {"stage": "generating", "current": 1, "total": 3}},
    )
    assert updated is not None
    assert updated["heartbeatAt"]
    validate_job(updated)


@pytest.mark.skipif(
    not os.environ.get("FIRESTORE_EMULATOR_HOST"),
    reason="set FIRESTORE_EMULATOR_HOST to run the Firestore transaction test",
)
def test_firestore_claim_is_atomic_against_emulator() -> None:
    store = FirestoreJobStore(
        "voice-jobs-python-test",
        project=os.environ.get("GOOGLE_CLOUD_PROJECT", "echoforge-test"),
    )
    created = store.create(job())
    barrier = threading.Barrier(2)
    results: list[bool] = []

    def attempt(owner: str) -> None:
        barrier.wait(timeout=10)
        results.append(store.claim(created["id"], owner))

    threads = [threading.Thread(target=attempt, args=(owner,)) for owner in ("exec-1", "exec-2")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()

    assert sorted(results) == [False, True]
    document = store.get(created["id"])
    assert document is not None
    assert document["executionName"] in {"exec-1", "exec-2"}
    validate_job(document)

    updated = store.update(created["id"], {"heartbeatAt": iso_timestamp()})
    assert updated is not None
    validate_job(updated)
    assert store.get(created["id"])["heartbeatAt"] == updated["heartbeatAt"]

    store._collection.document(created["id"]).delete()
