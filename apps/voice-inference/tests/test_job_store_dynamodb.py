"""DynamoDB Local contract tests for the worker job store."""

from __future__ import annotations

import os
import threading
import time
from datetime import timedelta

import pytest

boto3 = pytest.importorskip('boto3')

from voice_inference.job_store import DynamoDBJobStore
from voice_inference.job_schema import validate_job
from voice_inference.job_store import _parse_timestamp, iso_timestamp, utc_now

# DynamoDB Local signs requests but ignores the credentials. Defaults keep the
# suite self-contained on a clean developer machine and in CI.
os.environ.setdefault('AWS_ACCESS_KEY_ID', 'test')
os.environ.setdefault('AWS_SECRET_ACCESS_KEY', 'test')

ENDPOINT = os.environ.get('DYNAMODB_ENDPOINT', 'http://127.0.0.1:8002')
REGION = os.environ.get('AWS_REGION', 'us-west-2')
TABLE = os.environ.get('DYNAMODB_TABLE', 'voice-jobs-worker-test')


def _client():
    return boto3.client('dynamodb', endpoint_url=ENDPOINT, region_name=REGION,
                        aws_access_key_id='test', aws_secret_access_key='test')


def _available():
    # GitHub's service container can still be booting when pytest collects the
    # module. Retry briefly instead of silently skipping the contract tests.
    for _ in range(20):
        try:
            _client().list_tables()
            return True
        except Exception:
            time.sleep(0.25)
    return False


pytestmark = pytest.mark.skipif(not _available(), reason='DynamoDB Local not available')


def _recreate_table():
    c = _client()
    try:
        c.delete_table(TableName=TABLE)
        waiter = c.get_waiter('table_not_exists')
        waiter.wait(TableName=TABLE, WaiterConfig={'Delay': 1, 'MaxAttempts': 10})
    except Exception:
        pass
    c.create_table(
        TableName=TABLE,
        BillingMode='PAY_PER_REQUEST',
        AttributeDefinitions=[
            {'AttributeName': 'id', 'AttributeType': 'S'},
            {'AttributeName': 'status', 'AttributeType': 'S'},
            {'AttributeName': 'webSessionId', 'AttributeType': 'S'},
            {'AttributeName': '_heartbeatAtEpoch', 'AttributeType': 'N'},
            {'AttributeName': '_leaseUntilEpoch', 'AttributeType': 'N'},
            {'AttributeName': '_queuedAtEpoch', 'AttributeType': 'N'},
        ],
        KeySchema=[{'AttributeName': 'id', 'KeyType': 'HASH'}],
        GlobalSecondaryIndexes=[
            {'IndexName': 'status-index', 'KeySchema': [{'AttributeName': 'status', 'KeyType': 'HASH'}], 'Projection': {'ProjectionType': 'ALL'}},
            {'IndexName': 'webSessionId-index', 'KeySchema': [{'AttributeName': 'webSessionId', 'KeyType': 'HASH'}], 'Projection': {'ProjectionType': 'ALL'}},
            {'IndexName': 'status-heartbeat-index', 'KeySchema': [{'AttributeName': 'status', 'KeyType': 'HASH'}, {'AttributeName': '_heartbeatAtEpoch', 'KeyType': 'RANGE'}], 'Projection': {'ProjectionType': 'ALL'}},
            {'IndexName': 'status-lease-index', 'KeySchema': [{'AttributeName': 'status', 'KeyType': 'HASH'}, {'AttributeName': '_leaseUntilEpoch', 'KeyType': 'RANGE'}], 'Projection': {'ProjectionType': 'ALL'}},
            {'IndexName': 'status-queued-index', 'KeySchema': [{'AttributeName': 'status', 'KeyType': 'HASH'}, {'AttributeName': '_queuedAtEpoch', 'KeyType': 'RANGE'}], 'Projection': {'ProjectionType': 'ALL'}},
        ],
    )
    waiter = c.get_waiter('table_exists')
    waiter.wait(TableName=TABLE, WaiterConfig={'Delay': 1, 'MaxAttempts': 10})


@pytest.fixture()
def store():
    _recreate_table()
    return DynamoDBJobStore(table_name=TABLE, endpoint_url=ENDPOINT, region=REGION)


def job(**overrides):
    now = utc_now()
    doc = {
        'id': 'b' * 32,
        'voiceSampleFile': 'uploads/sample.wav',
        'transcription': 'secret request words',
        'status': 'queued',
        'createdAt': iso_timestamp(now),
        'updatedAt': iso_timestamp(now),
        'expiresAt': iso_timestamp(now + timedelta(days=1)),
    }
    doc.update(overrides)
    validate_job(doc)
    return doc


def test_claim_is_atomic(store):
    created = store.create(job())
    barrier = threading.Barrier(2)
    results = []

    def attempt(owner):
        barrier.wait(timeout=10)
        results.append(store.claim(created['id'], owner))

    threads = [threading.Thread(target=attempt, args=(o,)) for o in ('exec-1', 'exec-2')]
    for t in threads: t.start()
    for t in threads: t.join(timeout=20)
    assert sorted(results) == [False, True]
    doc = store.get(created['id'])
    assert doc['executionName'] in {'exec-1', 'exec-2'}
    validate_job(doc)


def test_expired_job_treated_as_gone(store):
    created = store.create(job(expiresAt=iso_timestamp(utc_now() - timedelta(seconds=1))))
    # get must check expiry before schema validation, then treat the item as gone.
    assert store.get(created['id']) is None


def test_multi_field_update_and_lease_round_trip(store):
    lease_until = iso_timestamp(utc_now() + timedelta(minutes=10))
    created = store.create(job(status='dispatched', leaseUntil=lease_until))

    # A dispatched job must survive schema validation with leaseUntil as an
    # ISO string, not an epoch value that the API would read as milliseconds.
    document = store.get(created['id'])
    assert document is not None
    validate_job(document)
    assert document['leaseUntil'] == lease_until

    updated = store.update(
        created['id'],
        {
            'status': 'running',
            'heartbeatAt': iso_timestamp(),
            'progress': {'stage': 'generating', 'current': 1, 'total': 3},
        },
    )
    assert updated is not None
    validate_job(updated)
    assert updated['status'] == 'running'
    assert updated['progress'] == {'stage': 'generating', 'current': 1, 'total': 3}

    # The worker must also refresh the private attributes behind the API's
    # heartbeat and lease sweep indexes, or a stale sweep can relaunch a job.
    item = store._client.get_item(
        TableName=TABLE, Key={'id': {'S': created['id']}}
    )['Item']
    assert int(item['_heartbeatAtEpoch']['N']) == int(
        _parse_timestamp(updated['heartbeatAt']).timestamp()
    )
    assert int(item['_leaseUntilEpoch']['N']) == int(
        _parse_timestamp(lease_until).timestamp()
    )


def test_terminal_and_expired_updates_release_web_session_counter(store):
    session_id = 'd' * 32
    created = store.create(job(webSessionId=session_id))

    def limit() -> tuple[int, int]:
        item = store._client.get_item(
            TableName=TABLE,
            Key={'id': {'S': f'__limit:tab:{session_id}'}},
        )['Item']
        now = int(utc_now().timestamp())
        expires = int(item['expiresAt']['N'])
        # The counter outlives the jobs it counts, then TTL removes it.
        assert now + 24 * 60 * 60 < expires <= now + 25 * 60 * 60
        return int(item['_version']['N']), int(item['active']['N'])

    assert limit()[1] == 1
    updated = store.update(
        created['id'],
        {
            'status': 'failed',
            'error': 'event publisher unavailable',
            'completedAt': iso_timestamp(),
        },
    )
    assert updated is not None
    assert limit()[1] == 0

    expired = store.create(
        job(
            id='e' * 32,
            webSessionId=session_id,
            expiresAt=iso_timestamp(utc_now() - timedelta(seconds=1)),
        )
    )
    assert limit()[1] == 1
    assert store.get(expired['id']) is None
    assert limit()[1] == 0


def test_part_claim_and_output(store):
    created = store.create(job(partTexts=['one', 'two', 'three']))
    jid = created['id']
    assert store.claim_part(jid, 'exec-1', 1) is True
    assert store.claim_part(jid, 'exec-1', 1) is False
    assert store.claim_part(jid, 'exec-2', 0) is False
    assert store.claim_part(jid, 'exec-1', 0) is True
    assert store.claim_part(jid, 'exec-1', 2) is True
    assert store.record_part_output(jid, 0, 'r/0.wav') is False
    assert store.record_part_output(jid, 2, 'r/2.wav') is False
    assert store.record_part_output(jid, 1, 'r/1.wav') is True
    doc = store.get(jid)
    validate_job(doc)
    assert doc['assembledBy'] == 1


def test_parallel_part_heartbeats_keep_every_key_and_stop_once_failed(store):
    """#132: each part writes partHeartbeats.<i>; racing parts must merge."""
    created = store.create(job(partTexts=['one', 'two', 'three']))
    jid = created['id']
    for part in range(3):
        assert store.claim_part(jid, 'exec-1', part) is True

    barrier = threading.Barrier(3)
    results = []

    def beat(part):
        barrier.wait()
        results.append(store.record_part_heartbeat(jid, part))

    threads = [threading.Thread(target=beat, args=(part,)) for part in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert all(result and result['status'] == 'running' for result in results)
    doc = store.get(jid)
    validate_job(doc)
    assert set(doc['partHeartbeats']) == {'0', '1', '2'}
    # The sweep index follows the newest heartbeat.
    item = _client().get_item(TableName=TABLE, Key={'id': {'S': jid}})['Item']
    assert int(item['_heartbeatAtEpoch']['N']) == int(
        _parse_timestamp(doc['heartbeatAt']).timestamp()
    )

    store.update(jid, {'status': 'failed', 'error': 'part 1 failed'})
    assert store.record_part_heartbeat(jid, 0)['status'] == 'failed'
    assert store.get(jid)['partHeartbeats'] == doc['partHeartbeats']


def test_fallback_terminal_write_never_flips_a_terminal_job(store):
    """#132: a worker's fallback `completed` must not overwrite `failed`."""
    created = store.create(job())
    jid = created['id']
    assert store.update(jid, {'status': 'failed', 'error': 'boom'}, unless_terminal=True)
    assert store.update(
        jid, {'status': 'completed', 'outputFile': 'voice_results/x.wav'}, unless_terminal=True
    ) is None
    doc = store.get(jid)
    assert doc['status'] == 'failed'
    assert 'outputFile' not in doc


def test_fallback_terminal_condition_treats_a_racing_failure_as_terminal(store, monkeypatch):
    """The job fails between the read and the write: the condition refuses it."""
    created = store.create(job())
    jid = created['id']
    store.update(jid, {'status': 'running'})
    original = store._read_item
    raced = []

    def read_then_race(job_id):
        result = original(job_id)
        if not raced:
            raced.append(True)
            # Another writer fails the job right after this read.
            store.update(jid, {'status': 'failed', 'error': 'part 1 failed'})
        return result

    monkeypatch.setattr(store, '_read_item', read_then_race)
    assert store.update(jid, {'status': 'completed'}, unless_terminal=True) is None
    assert store.get(jid)['status'] == 'failed'


def test_a_part_claim_writes_its_first_heartbeat(store):
    created = store.create(job(partTexts=['one', 'two']))
    jid = created['id']
    assert store.claim_part(jid, 'exec-1', 0) is True
    doc = store.get(jid)
    assert doc['partHeartbeats'] == {'0': doc['partClaims']['0']}


def test_concurrent_split_tasks_keep_every_part(store):
    created = store.create(job(partTexts=['one', 'two', 'three']))
    jid = created['id']
    claim_barrier = threading.Barrier(3)
    output_barrier = threading.Barrier(3)
    claims: list[bool] = []
    outputs: list[bool] = []
    lock = threading.Lock()

    def claim(part: int) -> None:
        claim_barrier.wait(timeout=10)
        won = store.claim_part(jid, 'exec-1', part)
        with lock:
            claims.append(won)

    threads = [
        threading.Thread(target=claim, args=(part,)) for part in range(3)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()

    assert sorted(claims) == [True, True, True]

    def record(part: int) -> None:
        output_barrier.wait(timeout=10)
        elected = store.record_part_output(
            jid, part, f'voice_results/{jid}-part{part}.wav'
        )
        with lock:
            outputs.append(elected)

    threads = [
        threading.Thread(target=record, args=(part,)) for part in range(3)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()

    assert sorted(outputs) == [False, False, True]
    document = store.get(jid)
    validate_job(document)
    assert set(document['partClaims']) == {'0', '1', '2'}
    assert set(document['partOutputs']) == {'0', '1', '2'}
    assert document['assembledBy'] in {0, 1, 2}


def test_ten_concurrent_split_clones_keep_all_parts(store):
    """Stress the retry loop with the concurrency level from the review repro."""
    for clone in range(10):
        created = store.create(
            job(
                id=f'{clone:032x}',
                partTexts=['one.', 'two.', 'three.'],
            )
        )
        jid = created['id']
        claim_barrier = threading.Barrier(3)
        output_barrier = threading.Barrier(3)
        claims: list[bool] = []
        outputs: list[bool] = []
        lock = threading.Lock()

        def claim(part: int) -> None:
            claim_barrier.wait(timeout=10)
            won = store.claim_part(jid, 'exec-1', part)
            with lock:
                claims.append(won)

        threads = [
            threading.Thread(target=claim, args=(part,)) for part in range(3)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
            assert not thread.is_alive()
        assert sorted(claims) == [True, True, True]

        def record(part: int) -> None:
            output_barrier.wait(timeout=10)
            elected = store.record_part_output(
                jid, part, f'voice_results/{jid}-part{part}.wav'
            )
            with lock:
                outputs.append(elected)

        threads = [
            threading.Thread(target=record, args=(part,)) for part in range(3)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
            assert not thread.is_alive()
        assert sorted(outputs) == [False, False, True]

        document = store.get(jid)
        validate_job(document)
        assert set(document['partClaims']) == {'0', '1', '2'}
        assert set(document['partOutputs']) == {'0', '1', '2'}
        assert document['assembledBy'] in {0, 1, 2}
