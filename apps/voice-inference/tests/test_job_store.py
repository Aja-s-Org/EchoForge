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


def test_parts_are_claimed_once_by_one_execution_and_the_last_joins() -> None:
    from voice_inference.job_store import InMemoryJobStore

    store = InMemoryJobStore()
    store.create(job(partTexts=["one.", "two.", "three."]))
    job_id = "b" * 32

    assert store.claim_part(job_id, "exec-1", 1) is True
    document = store.get(job_id)
    assert document["status"] == "running" and document["executionName"] == "exec-1"
    assert store.claim_part(job_id, "exec-1", 1) is False  # claimed once
    assert store.claim_part(job_id, "exec-2", 0) is False  # other execution
    assert store.claim_part(job_id, "exec-1", 3) is False  # no such part
    assert store.claim_part(job_id, "exec-1", 0) is True
    assert store.claim_part(job_id, "exec-1", 2) is True

    assert store.record_part_output(job_id, 2, "voice_results/x-part2.wav") is False
    assert store.record_part_output(job_id, 0, "voice_results/x-part0.wav") is False
    assert store.record_part_output(job_id, 1, "voice_results/x-part1.wav") is True
    assert store.get(job_id)["assembledBy"] == 1
    # Joining is elected once, even if a part is recorded again.
    assert store.record_part_output(job_id, 1, "voice_results/x-part1.wav") is False


def test_nothing_is_recorded_for_a_finished_job() -> None:
    from voice_inference.job_store import InMemoryJobStore

    store = InMemoryJobStore()
    store.create(job(partTexts=["one.", "two."]))
    job_id = "b" * 32
    assert store.claim_part(job_id, "exec-1", 0) is True
    store.update(job_id, {"status": "failed", "error": "part 1 failed"})
    assert store.record_part_output(job_id, 0, "voice_results/x-part0.wav") is False
    assert store.claim_part(job_id, "exec-1", 1) is False
    assert "partOutputs" not in store.get(job_id)


def test_each_part_heartbeats_under_its_own_key_until_the_job_fails() -> None:
    store = InMemoryJobStore()
    store.create(job(partTexts=["one.", "two."]))
    job_id = "b" * 32
    assert store.claim_part(job_id, "exec-1", 0) is True
    assert store.claim_part(job_id, "exec-1", 1) is True

    first = store.record_part_heartbeat(job_id, 0)
    second = store.record_part_heartbeat(job_id, 1)
    assert first is not None and second is not None
    assert first["status"] == "running"
    document = store.get(job_id)
    validate_job(document)
    assert set(document["partHeartbeats"]) == {"0", "1"}
    assert document["heartbeatAt"] == document["partHeartbeats"]["1"]

    # A failed job is not written to, but the caller learns it failed.
    store.update(job_id, {"status": "failed", "error": "part 1 failed"})
    before = store.get(job_id)["partHeartbeats"]
    assert store.record_part_heartbeat(job_id, 0)["status"] == "failed"
    assert store.get(job_id)["partHeartbeats"] == before
    assert store.record_part_heartbeat("c" * 32, 0) is None


def test_a_part_claim_is_its_first_heartbeat() -> None:
    """#132: the API judges parts by their own heartbeat from the first claim."""
    store = InMemoryJobStore()
    store.create(job(partTexts=["one.", "two."]))
    job_id = "b" * 32
    assert store.claim_part(job_id, "exec-1", 1) is True
    document = store.get(job_id)
    validate_job(document)
    assert document["partHeartbeats"] == {"1": document["partClaims"]["1"]}


def test_a_fallback_terminal_write_never_overwrites_a_terminal_job() -> None:
    store = InMemoryJobStore()
    store.create(job())
    job_id = "b" * 32
    assert store.update(job_id, {"status": "failed", "error": "boom"}, unless_terminal=True)
    assert store.update(job_id, {"status": "completed"}, unless_terminal=True) is None
    assert store.get(job_id)["status"] == "failed"
    # Without the flag the write still goes through, as before.
    assert store.update(job_id, {"status": "completed"})["status"] == "completed"
