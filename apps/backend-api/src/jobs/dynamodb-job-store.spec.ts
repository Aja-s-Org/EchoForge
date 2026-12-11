import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CreateTableCommand,
  DeleteItemCommand,
  DeleteTableCommand,
  DynamoDBClient,
  GetItemCommand,
  ListTablesCommand,
  ScanCommand,
  UpdateItemCommand,
  waitUntilTableExists,
  waitUntilTableNotExists,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBJobStore, OWNER_INDEX } from './dynamodb-job-store.js';
import { creditStoreContract } from './credit-store-contract.js';
import { sweepStoreContract } from './sweep-store-contract.js';
import { notificationStoreContract } from './notification-store-contract.js';
import {
  InvalidCursorError,
  OWNED_VOICE_JOB_TTL_MS,
  VOICE_JOB_TTL_MS,
} from './job-store.js';

// DynamoDB Local signs requests but ignores the credentials. Setting them here
// keeps the contract suite self-contained on a clean developer machine.
process.env['AWS_ACCESS_KEY_ID'] ??= 'test';
process.env['AWS_SECRET_ACCESS_KEY'] ??= 'test';

const endpoint = process.env['DYNAMODB_ENDPOINT'] ?? '';
const region = process.env['AWS_REGION'] ?? 'us-west-2';
const JOBS_TABLE = 'voice-jobs-api-contract';
const SESSIONS_TABLE = 'web-sessions-api-contract';

let client: DynamoDBClient;

const newJob = {
  voiceSampleFile: 'uploads/1234567890-audio.wav',
  transcription: 'Hello, this is a test.',
  language: 'en',
  speed: 1,
};

async function recreateTables(): Promise<void> {
  for (const tableName of [JOBS_TABLE, SESSIONS_TABLE]) {
    try {
      await client.send(new DeleteTableCommand({ TableName: tableName }));
      await waitUntilTableNotExists(
        { client, maxWaitTime: 30 },
        { TableName: tableName }
      );
    } catch {
      // The table does not exist the first time this suite runs.
    }
  }

  await client.send(
    new CreateTableCommand({
      TableName: JOBS_TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'id', AttributeType: 'S' },
        { AttributeName: 'status', AttributeType: 'S' },
        { AttributeName: 'webSessionId', AttributeType: 'S' },
        { AttributeName: '_heartbeatAtEpoch', AttributeType: 'N' },
        { AttributeName: '_leaseUntilEpoch', AttributeType: 'N' },
        { AttributeName: '_queuedAtEpoch', AttributeType: 'N' },
        { AttributeName: 'ownerSub', AttributeType: 'S' },
        { AttributeName: 'createdAt', AttributeType: 'S' },
      ],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'status-index',
          KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'webSessionId-index',
          KeySchema: [{ AttributeName: 'webSessionId', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'status-heartbeat-index',
          KeySchema: [
            { AttributeName: 'status', KeyType: 'HASH' },
            { AttributeName: '_heartbeatAtEpoch', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'status-lease-index',
          KeySchema: [
            { AttributeName: 'status', KeyType: 'HASH' },
            { AttributeName: '_leaseUntilEpoch', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'status-queued-index',
          KeySchema: [
            { AttributeName: 'status', KeyType: 'HASH' },
            { AttributeName: '_queuedAtEpoch', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        // Mirrors infrastructure/aws/dynamodb.tf (#118).
        {
          IndexName: OWNER_INDEX,
          KeySchema: [
            { AttributeName: 'ownerSub', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    })
  );
  await waitUntilTableExists(
    { client, maxWaitTime: 30 },
    { TableName: JOBS_TABLE }
  );

  await client.send(
    new CreateTableCommand({
      TableName: SESSIONS_TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'sessionId', AttributeType: 'S' },
        { AttributeName: 'clientIp', AttributeType: 'S' },
      ],
      KeySchema: [{ AttributeName: 'sessionId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'clientIp-index',
          KeySchema: [{ AttributeName: 'clientIp', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    })
  );
  await waitUntilTableExists(
    { client, maxWaitTime: 30 },
    { TableName: SESSIONS_TABLE }
  );
}

/** Contract tests mutate counters and locks, so every test starts clean. */
async function clearTables(): Promise<void> {
  for (const [tableName, keyName] of [
    [JOBS_TABLE, 'id'],
    [SESSIONS_TABLE, 'sessionId'],
  ] as const) {
    let exclusiveStartKey: Record<string, AttributeValue> | undefined;
    do {
      const result = await client.send(
        new ScanCommand({
          TableName: tableName,
          ExclusiveStartKey: exclusiveStartKey,
        })
      );
      for (const item of result.Items ?? []) {
        await client.send(
          new DeleteItemCommand({
            TableName: tableName,
            Key: { [keyName]: item[keyName] },
          })
        );
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);
  }
}

function makeStore(): DynamoDBJobStore {
  return new DynamoDBJobStore({
    tableName: JOBS_TABLE,
    webSessionsTableName: SESSIONS_TABLE,
    endpoint,
    region,
  });
}

describe.skipIf(!endpoint)('DynamoDBJobStore (DynamoDB Local)', () => {
  beforeAll(async () => {
    client = new DynamoDBClient({
      endpoint,
      region,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });

    let reachable = false;
    for (let attempt = 0; attempt < 20 && !reachable; attempt += 1) {
      try {
        await client.send(new ListTablesCommand({}));
        reachable = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!reachable) {
      throw new Error(`DynamoDB Local is not reachable at ${endpoint}`);
    }
    await recreateTables();
  }, 30_000);

  beforeEach(async () => {
    await clearTables();
  });

  afterAll(async () => {
    for (const tableName of [JOBS_TABLE, SESSIONS_TABLE]) {
      try {
        await client.send(new DeleteTableCommand({ TableName: tableName }));
        await waitUntilTableNotExists(
          { client, maxWaitTime: 30 },
          { TableName: tableName }
        );
      } catch {
        // The suite may have already removed the tables.
      }
    }
    client.destroy();
  });

  it('creates and reads a job with a one-day expiry', async () => {
    const store = makeStore();
    const job = await store.create(newJob);
    const stored = await store.get(job.id);

    expect(stored).not.toBeNull();
    expect(stored!.status).toBe('queued');
    // DynamoDB TTL attributes are epoch seconds, so the round trip can lose
    // the sub-second part of createdAt. Everything else must stay exact.
    const age = stored!.expiresAt.getTime() - stored!.createdAt.getTime();
    expect(age).toBeGreaterThanOrEqual(VOICE_JOB_TTL_MS - 1_000);
    expect(age).toBeLessThanOrEqual(VOICE_JOB_TTL_MS);
  });

  it('lets exactly one of two racing workers claim a job', async () => {
    const store = makeStore();
    const job = await store.create(newJob);

    const results = await Promise.all([
      store.claim(job.id, 'execution-a'),
      store.claim(job.id, 'execution-b'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = (await store.get(job.id))!;
    expect(stored.status).toBe('running');
    expect(['execution-a', 'execution-b']).toContain(stored.executionName);
  });

  it('treats an expired item as gone even when TTL has not run', async () => {
    const store = makeStore();
    const job = await store.create(newJob);
    await store.update(job.id, {
      expiresAt: new Date(Date.now() - 1_000),
    });

    expect(await store.get(job.id)).toBeNull();
  });

  it('reserves one of two racing dispatches and stores the lease in milliseconds', async () => {
    const store = makeStore();
    const first = await store.create(newJob);
    const second = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);

    const results = await Promise.all([
      store.reserveDispatch({
        jobId: first.id,
        maxConcurrent: 1,
        leaseUntil,
      }),
      store.reserveDispatch({
        jobId: second.id,
        maxConcurrent: 1,
        leaseUntil,
      }),
    ]);

    expect(results.map((result) => result.outcome).sort()).toEqual([
      'at-cap',
      'reserved',
    ]);
    const winner = results.find(
      (result) => result.outcome === 'reserved'
    )!.job!;
    expect((await store.get(winner.id))!.leaseUntil).toEqual(leaseUntil);
  });

  it('lets an oversized split clone run alone and frees its tasks on release', async () => {
    const store = makeStore();
    const split = await store.create({
      ...newJob,
      partTexts: ['one.', 'two.', 'three.'],
    });
    const other = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);

    expect(
      (
        await store.reserveDispatch({
          jobId: split.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
    expect(
      (
        await store.reserveDispatch({
          jobId: other.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('at-cap');

    await store.releaseDispatch(split.id);
    expect(
      (
        await store.reserveDispatch({
          jobId: other.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
  });

  it('applies events in order and ignores stale, foreign and terminal events', async () => {
    const store = makeStore();
    const job = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);
    expect(
      (
        await store.reserveDispatch({
          jobId: job.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
    expect(await store.claim(job.id, 'execution-1')).toBe(true);

    const event = (seq: number, executionName = 'execution-1') => ({
      jobId: job.id,
      executionName,
      seq,
      type: 'generating' as const,
      at: new Date().toISOString(),
    });

    expect((await store.applyEvent(event(2))).outcome).toBe('applied');
    expect(await store.applyEvent(event(1))).toMatchObject({
      outcome: 'ignored',
      reason: 'stale',
    });
    expect(await store.applyEvent(event(3, 'other'))).toMatchObject({
      outcome: 'ignored',
      reason: 'execution-mismatch',
    });

    const completed = await store.applyEvent({
      jobId: job.id,
      executionName: 'execution-1',
      seq: 4,
      type: 'completed',
      at: new Date().toISOString(),
      outputFile: 'voice_results/out.wav',
    });
    expect(completed.outcome).toBe('applied');
    expect(await store.applyEvent(event(5))).toMatchObject({
      outcome: 'ignored',
      reason: 'terminal',
    });
    expect((await store.get(job.id))!.lastEventSeq).toBe(4);

    // The terminal event must release the slot and its task count in the same
    // transaction, not only the visible job status.
    const next = await store.create(newJob);
    expect(
      (
        await store.reserveDispatch({
          jobId: next.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
  });

  it('enforces the per-IP and per-tab session limits when requests race', async () => {
    const store = makeStore();
    const sessionId = 'a'.repeat(32);
    const sessionInput = {
      sessionId,
      clientIp: '10.0.0.1',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      rateLimitSince: new Date(Date.now() - 60 * 60 * 1000),
      maxPerIp: 1,
    };

    const sessionResults = await Promise.all([
      store.createWebSession(sessionInput),
      store.createWebSession({
        ...sessionInput,
        sessionId: 'b'.repeat(32),
      }),
    ]);
    // Either request may win the lock; both must not.
    expect(sessionResults.filter(Boolean)).toHaveLength(1);

    const now = new Date();
    const jobResults = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        store.createWebSessionJob({
          voiceSampleFile: `uploads/${sessionId}/${index}.wav`,
          transcription: 'parallel request',
          webSessionId: sessionId,
          maxActiveJobs: 2,
          maxClonesPerHour: 10,
          clonesSince: new Date(now.getTime() - 60 * 60 * 1000),
          now,
        })
      )
    );

    expect(
      jobResults.filter((result) => result.outcome === 'created')
    ).toHaveLength(2);
    expect(
      jobResults.filter((result) => result.outcome === 'active-limit')
    ).toHaveLength(3);

    const createdJobs = jobResults.filter(
      (result) => result.outcome === 'created'
    );
    await store.update(createdJobs[0]!.job.id, { status: 'completed' });
    expect(
      (
        await store.createWebSessionJob({
          voiceSampleFile: `uploads/${sessionId}/released.wav`,
          transcription: 'after terminal status',
          webSessionId: sessionId,
          maxActiveJobs: 2,
          maxClonesPerHour: 10,
          clonesSince: new Date(now.getTime() - 60 * 60 * 1000),
        })
      ).outcome
    ).toBe('created');
  });

  it('releases a per-tab active count when an expired job is cleaned up', async () => {
    const store = makeStore();
    const sessionId = 'c'.repeat(32);
    const input = {
      voiceSampleFile: 'uploads/expired.wav',
      transcription: 'expired request',
      webSessionId: sessionId,
      maxActiveJobs: 1,
      maxClonesPerHour: 10,
      clonesSince: new Date(Date.now() - 60 * 60 * 1000),
    };

    const first = await store.createWebSessionJob(input);
    expect(first.outcome).toBe('created');
    if (first.outcome !== 'created') return;
    await store.update(first.job.id, {
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(await store.get(first.job.id)).toBeNull();

    expect((await store.createWebSessionJob(input)).outcome).toBe('created');
  });

  it('claims each split part once and elects exactly one joiner', async () => {
    const store = makeStore();
    const job = await store.create({
      ...newJob,
      partTexts: ['one.', 'two.', 'three.'],
    });

    const claimResults = await Promise.all([
      store.claimPart(job.id, 'execution-1', 1),
      store.claimPart(job.id, 'execution-1', 1),
    ]);
    // The two claims race, so either may win; exactly one must.
    expect(claimResults.filter(Boolean)).toHaveLength(1);
    expect(await store.claimPart(job.id, 'execution-2', 0)).toBe(false);
    expect(await store.claimPart(job.id, 'execution-1', 0)).toBe(true);
    expect(await store.claimPart(job.id, 'execution-1', 2)).toBe(true);

    expect(await store.recordPartOutput(job.id, 0, 'voice_results/0.wav')).toBe(
      false
    );
    expect(await store.recordPartOutput(job.id, 2, 'voice_results/2.wav')).toBe(
      false
    );
    expect(await store.recordPartOutput(job.id, 1, 'voice_results/1.wav')).toBe(
      true
    );
    expect((await store.get(job.id))!.assembledBy).toBe(1);
  });

  it('follows query and scan pagination instead of stopping at one page', async () => {
    const store = makeStore();
    // Twelve ~100 KB items force DynamoDB Local to return more than one
    // 1 MB scan page while staying well under the 400 KB item limit.
    const created = await Promise.all(
      Array.from({ length: 12 }, () =>
        store.create({
          ...newJob,
          metadata: { padding: 'x'.repeat(100_000) },
        })
      )
    );

    expect(await store.list()).toHaveLength(created.length);
    expect(
      (await store.list({ status: 'queued' })).map((job) => job.id)
    ).toHaveLength(created.length);
  });

  describe('clone history (#118)', () => {
    const webSessionId = 'a'.repeat(32);
    const limits = {
      maxActiveJobs: 100,
      maxClonesPerHour: 100,
      clonesSince: new Date(Date.now() - 60 * 60 * 1000),
    };

    async function owned(store: DynamoDBJobStore, ownerSub: string, at: Date) {
      const result = await store.createWebSessionJob({
        ...newJob,
        ...limits,
        webSessionId,
        ownerSub,
        now: at,
      });
      if (result.outcome !== 'created') throw new Error(result.outcome);
      return result.job;
    }

    it('round-trips the voice-consent record of a web clone (#119)', async () => {
      const store = makeStore();
      const voiceConsent = {
        version: 'consent-v1',
        acceptedAt: '2026-12-06T10:00:00.000Z',
        ownerSub: 'sub-a',
        webSessionId,
        ipHash: 'f'.repeat(64),
      };
      const result = await store.createWebSessionJob({
        ...newJob,
        ...limits,
        webSessionId,
        ownerSub: 'sub-a',
        voiceConsent,
      });
      if (result.outcome !== 'created') throw new Error(result.outcome);

      expect((await store.get(result.job.id))!.voiceConsent).toEqual(voiceConsent);
      const page = await store.listOwnerJobs('sub-a', { limit: 10 });
      expect(page.jobs[0]!.voiceConsent).toEqual(voiceConsent);
    });

    it('gives owned jobs a 30-day record and anonymous jobs one day', async () => {
      const store = makeStore();
      const mine = await owned(store, 'sub-a', new Date());
      const anonymous = await store.create(newJob);

      const ownedAge =
        (await store.get(mine.id))!.expiresAt.getTime() - mine.createdAt.getTime();
      expect(ownedAge).toBeGreaterThanOrEqual(OWNED_VOICE_JOB_TTL_MS - 1_000);
      expect(ownedAge).toBeLessThanOrEqual(OWNED_VOICE_JOB_TTL_MS);
      const anonymousAge =
        (await store.get(anonymous.id))!.expiresAt.getTime() -
        anonymous.createdAt.getTime();
      expect(anonymousAge).toBeLessThanOrEqual(VOICE_JOB_TTL_MS);
    });

    it('pages one owner through the index, newest first, and leaves others out', async () => {
      const store = makeStore();
      const base = Date.now() - 10 * 60 * 1000;
      const mine = [];
      for (let i = 0; i < 5; i += 1) {
        mine.push(await owned(store, 'sub-a', new Date(base + i * 1000)));
      }
      await owned(store, 'sub-b', new Date(base + 500));
      await store.create(newJob);

      const first = await store.listOwnerJobs('sub-a', { limit: 2 });
      expect(first.jobs.map((job) => job.id)).toEqual([mine[4]!.id, mine[3]!.id]);
      expect(first.nextCursor).toBeDefined();

      const second = await store.listOwnerJobs('sub-a', {
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(second.jobs.map((job) => job.id)).toEqual([mine[2]!.id, mine[1]!.id]);

      const third = await store.listOwnerJobs('sub-a', {
        limit: 2,
        cursor: second.nextCursor,
      });
      expect(third.jobs.map((job) => job.id)).toEqual([mine[0]!.id]);
      expect(third.nextCursor).toBeUndefined();

      // Another owner's cursor never reaches DynamoDB.
      await expect(
        store.listOwnerJobs('sub-b', { limit: 2, cursor: first.nextCursor })
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });

    it('drops expired owned jobs that TTL has not removed yet', async () => {
      const store = makeStore();
      const job = await owned(store, 'sub-a', new Date());
      await store.update(job.id, { expiresAt: new Date(Date.now() - 1_000) });

      expect((await store.listOwnerJobs('sub-a', { limit: 10 })).jobs).toEqual([]);
    });

    it('deletes only the owner’s finished jobs', async () => {
      const store = makeStore();
      const job = await owned(store, 'sub-a', new Date());

      expect(await store.deleteOwnedJob(job.id, 'sub-a')).toBe('active');
      await store.update(job.id, { status: 'completed' });
      expect(await store.deleteOwnedJob(job.id, 'sub-b')).toBe('not-found');
      expect(await store.deleteOwnedJob(job.id, 'sub-a')).toBe('deleted');
      expect(await store.get(job.id)).toBeNull();
      expect(await store.deleteOwnedJob(job.id, 'sub-a')).toBe('not-found');
    });
  });

  it('counts account allowances atomically, per account and window (#116)', async () => {
    const store = makeStore();
    const now = new Date('2026-12-06T10:15:00.000Z');
    const input = {
      action: 'email-change',
      ownerSub: 'sub-a',
      max: 3,
      windowSeconds: 3600,
      now,
    };

    const results = await Promise.all(
      Array.from({ length: 6 }, () => store.takeAccountAllowance(input))
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(3);
    const refused = results.find((result) => !result.allowed);
    // 45 minutes are left in the 10:00 window.
    expect(refused).toEqual({ allowed: false, retryAfterSeconds: 45 * 60 });

    // The counter item lives next to the per-IP limits, with a TTL.
    const taken = results.find((result) => result.allowed);
    if (!taken?.allowed) throw new Error('expected an allowance');
    const bucket = taken.bucket;
    const item = await client.send(
      new GetItemCommand({
        TableName: SESSIONS_TABLE,
        Key: { sessionId: { S: bucket } },
      })
    );
    expect(item.Item?.['count']).toEqual({ N: '3' });
    expect(Number(item.Item?.['expiresAt']?.N)).toBe(
      Date.parse('2026-12-06T12:00:00.000Z') / 1000
    );

    // Another account and the next window are separate.
    expect(
      (await store.takeAccountAllowance({ ...input, ownerSub: 'sub-b' }))
        .allowed
    ).toBe(true);
    expect(
      (
        await store.takeAccountAllowance({
          ...input,
          now: new Date('2026-12-06T11:00:00.000Z'),
        })
      ).allowed
    ).toBe(true);

    // Giving one back frees one use, and never goes below zero.
    await store.returnAccountAllowance(bucket);
    expect((await store.takeAccountAllowance(input)).allowed).toBe(true);
    expect((await store.takeAccountAllowance(input)).allowed).toBe(false);
    const fresh = await store.takeAccountAllowance({
      ...input,
      ownerSub: 'sub-c',
    });
    if (!fresh.allowed) throw new Error('expected an allowance');
    await store.returnAccountAllowance(fresh.bucket);
    await store.returnAccountAllowance(fresh.bucket);
    const after = await client.send(
      new GetItemCommand({
        TableName: SESSIONS_TABLE,
        Key: { sessionId: { S: fresh.bucket } },
      })
    );
    expect(after.Item?.['count']).toEqual({ N: '0' });
  });

  it('finds sweep candidates, repairs them and frees terminal slots', async () => {
    const store = makeStore();
    const staleRunning = await store.create({
      ...newJob,
      status: 'running',
      heartbeatAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    const expired = await store.create({
      ...newJob,
      status: 'dispatched',
      leaseUntil: new Date(Date.now() - 1_000),
    });
    const staleQueued = await store.create({
      ...newJob,
      lastQueuedPublishAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    const cutoffs = {
      heartbeatBefore: new Date(Date.now() - 3 * 60 * 1000),
      leaseBefore: new Date(),
      queuedBefore: new Date(Date.now() - 3 * 60 * 1000),
    };

    const candidates = await store.findSweepCandidates(cutoffs);
    expect(candidates.staleRunning.map((job) => job.id)).toContain(
      staleRunning.id
    );
    expect(candidates.expiredDispatched.map((job) => job.id)).toContain(
      expired.id
    );
    expect(candidates.staleQueued.map((job) => job.id)).toContain(
      staleQueued.id
    );

    expect(
      await store.failStaleRunning({
        jobId: staleRunning.id,
        heartbeatBefore: cutoffs.heartbeatBefore,
        error: 'heartbeat timed out',
      })
    ).toBe(true);
    expect((await store.get(staleRunning.id))!.status).toBe('failed');

    expect(
      await store.requeueExpiredDispatch({
        jobId: expired.id,
        leaseBefore: cutoffs.leaseBefore,
      })
    ).toBe(true);
    const requeued = await store.get(expired.id);
    expect(requeued!.status).toBe('queued');
    expect(requeued!.leaseUntil).toBeUndefined();

    expect(
      await store.markQueuedPublished({
        jobId: staleQueued.id,
        publishedAt: new Date(),
      })
    ).toBe(true);

    const dispatched = await store.create(newJob);
    await store.reserveDispatch({
      jobId: dispatched.id,
      maxConcurrent: 1,
      leaseUntil: new Date(Date.now() + 10 * 60 * 1000),
    });
    await store.update(dispatched.id, { status: 'completed' });
    expect(await store.releaseTerminalSlots()).toBe(1);

    const next = await store.create(newJob);
    expect(
      (
        await store.reserveDispatch({
          jobId: next.id,
          maxConcurrent: 1,
          leaseUntil: new Date(Date.now() + 10 * 60 * 1000),
        })
      ).outcome
    ).toBe('reserved');
  });

  // Running-job listing and the atomic fail behind the #132 sweep checks.
  // Shared with the in-memory suite.
  describe('sweep checks (#132)', () => {
    sweepStoreContract(makeStore);
  });

  // The "clone finished" email claim (#120). Shared with the in-memory suite.
  describe('email claim (#120)', () => {
    notificationStoreContract(makeStore);

    it('claims a job a worker finished by writing directly, without a version bump', async () => {
      const store = makeStore();
      const job = await store.create({ ...newJob, ownerSub: 'sub-direct' });
      // The worker's fallback write when its `completed` publish failed.
      await client.send(
        new UpdateItemCommand({
          TableName: JOBS_TABLE,
          Key: { id: { S: job.id } },
          UpdateExpression: 'SET #status = :completed',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':completed': { S: 'completed' } },
        })
      );
      expect(await store.claimNotification(job.id)).toBe(true);
      expect(await store.claimNotification(job.id)).toBe(false);
    });

    it('never claims an internal item', async () => {
      const store = makeStore();
      expect(await store.claimNotification(`__slot:${'a'.repeat(32)}`)).toBe(false);
    });
  });

  // Reserve, settle, refund, claim and the parallel overspend race (#115),
  // against a real table. Shared with the in-memory suite.
  describe('credits (#115)', () => {
    creditStoreContract(makeStore);

    it('lets the sweep settle a clone the worker finished by writing directly', async () => {
      const store = makeStore();
      const sid = 'e'.repeat(32);
      const result = await store.createWebSessionJob({
        voiceSampleFile: `uploads/${sid}/a.wav`,
        transcription: 'Hello',
        webSessionId: sid,
        maxActiveJobs: 5,
        maxClonesPerHour: 5,
        clonesSince: new Date(0),
        creditReservation: {
          seconds: 60,
          accounts: [
            {
              id: 'user:k:d',
              allowanceSeconds: 900,
              expiresAt: new Date(Date.now() + 86_400_000),
            },
          ],
        },
      });
      if (result.outcome !== 'created') throw new Error(result.outcome);
      // The worker's fallback write when its `completed` publish failed.
      await client.send(
        new UpdateItemCommand({
          TableName: JOBS_TABLE,
          Key: { id: { S: result.job.id } },
          UpdateExpression:
            'SET #status = :completed, outputFile = :file, audioDurationMs = :ms',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':completed': { S: 'completed' },
            ':file': { S: 'voice_results/x.wav' },
            ':ms': { N: '30500' },
          },
        })
      );

      expect(await store.settleTerminalCredits()).toBe(1);
      expect(await store.settleTerminalCredits()).toBe(0);
      expect((await store.getCreditBalances(['user:k:d']))[0]?.usedSeconds).toBe(31);
      expect((await store.get(result.job.id))?.credits).toEqual({
        reservedSeconds: 60,
        chargedSeconds: 31,
      });
      // Holds and balances are internal items: never listed as jobs.
      expect((await store.list()).map((job) => job.id)).toEqual([result.job.id]);
    });

    it('caps an enhancement the sweep settles at its quote (#162)', async () => {
      const store = makeStore();
      const sid = 'a'.repeat(32);
      const result = await store.createWebSessionJob({
        voiceSampleFile: `uploads/${sid}/a.wav`,
        transcription: '',
        webSessionId: sid,
        maxActiveJobs: 5,
        maxClonesPerHour: 5,
        clonesSince: new Date(0),
        kind: 'enhance',
        enhancement: {
          mode: 'denoise',
          durationSeconds: 61,
          creditRate: 0.25,
          sampleRate: 48000,
          outputFormat: 'wav',
        },
        creditReservation: {
          seconds: 16,
          accounts: [
            {
              id: 'user:e:d',
              allowanceSeconds: 900,
              expiresAt: new Date(Date.now() + 86_400_000),
            },
          ],
        },
      });
      if (result.outcome !== 'created') throw new Error(result.outcome);
      // 64.5 s × 0.25 would be 17, more than the 16 quoted.
      await client.send(
        new UpdateItemCommand({
          TableName: JOBS_TABLE,
          Key: { id: { S: result.job.id } },
          UpdateExpression:
            'SET #status = :completed, outputFile = :file, audioDurationMs = :ms',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':completed': { S: 'completed' },
            ':file': { S: 'voice_results/x.wav' },
            ':ms': { N: '64500' },
          },
        })
      );

      expect(await store.settleTerminalCredits()).toBe(1);
      expect((await store.getCreditBalances(['user:e:d']))[0]?.usedSeconds).toBe(16);
      expect((await store.get(result.job.id))?.credits).toEqual({
        reservedSeconds: 16,
        chargedSeconds: 16,
      });
    });
  });
});
