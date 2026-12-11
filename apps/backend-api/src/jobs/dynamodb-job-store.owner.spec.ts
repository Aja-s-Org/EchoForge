import { describe, expect, it } from 'vitest';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBJobStore, OWNER_INDEX } from './dynamodb-job-store.js';
import {
  InvalidCursorError,
  OWNED_VOICE_JOB_TTL_MS,
  VOICE_JOB_TTL_MS,
} from './job-store.js';

/**
 * Clone history (#118) against a scripted DynamoDB client, so it runs on any
 * machine. The DynamoDB Local contract suite (dynamodb-job-store.spec.ts)
 * runs the same paths against a real table with the index in CI.
 */
type Sent = { name: string; input: Record<string, unknown> };

function fakeClient(
  respond: (command: Sent) => Record<string, unknown> = () => ({})
) {
  const sent: Sent[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      const entry = { name: command.constructor.name, input: command.input };
      sent.push(entry);
      return respond(entry);
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, sent };
}

function item(id: string, ownerSub: string, createdAt: string) {
  return {
    id,
    ownerSub,
    createdAt,
    updatedAt: createdAt,
    voiceSampleFile: 'uploads/x/sample.wav',
    transcription: 'Hello there',
    status: 'completed',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    _version: 2,
  };
}

const cursorFor = (key: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(key)).toString('base64url');

describe('DynamoDBJobStore clone history (scripted client)', () => {
  it('queries the owner index newest first and turns LastEvaluatedKey into a cursor', async () => {
    const lastKey = {
      id: 'b'.repeat(32),
      ownerSub: 'sub-a',
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const { client, sent } = fakeClient(() => ({
      Items: [
        item('a'.repeat(32), 'sub-a', '2026-12-01T11:00:00.000Z'),
        item('b'.repeat(32), 'sub-a', '2026-12-01T10:00:00.000Z'),
      ],
      LastEvaluatedKey: lastKey,
    }));
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    const page = await store.listOwnerJobs('sub-a', { limit: 2 });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.name).toBe(QueryCommand.name);
    expect(sent[0]!.input).toMatchObject({
      TableName: 'jobs',
      IndexName: OWNER_INDEX,
      KeyConditionExpression: '#owner = :owner',
      ExpressionAttributeNames: { '#owner': 'ownerSub' },
      ExpressionAttributeValues: { ':owner': 'sub-a' },
      ScanIndexForward: false,
      Limit: 2,
    });
    expect(sent[0]!.input['ExclusiveStartKey']).toBeUndefined();
    expect(page.jobs.map((job) => job.id)).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
    expect(page.jobs[0]!.createdAt).toBeInstanceOf(Date);
    expect(page.nextCursor).toBe(cursorFor(lastKey));
  });

  it('resumes from the cursor and reports the last page without one', async () => {
    const startKey = {
      createdAt: '2026-12-01T10:00:00.000Z',
      id: 'b'.repeat(32),
      ownerSub: 'sub-a',
    };
    const { client, sent } = fakeClient(() => ({
      Items: [item('c'.repeat(32), 'sub-a', '2026-12-01T09:00:00.000Z')],
    }));
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    const page = await store.listOwnerJobs('sub-a', {
      limit: 2,
      cursor: cursorFor(startKey),
    });

    expect(sent[0]!.input['ExclusiveStartKey']).toEqual(startKey);
    expect(page.jobs.map((job) => job.id)).toEqual(['c'.repeat(32)]);
    expect(page.nextCursor).toBeUndefined();
  });

  it('keeps querying past expired items to fill the page', async () => {
    const expired = {
      ...item('d'.repeat(32), 'sub-a', '2026-12-01T12:00:00.000Z'),
      expiresAt: Math.floor(Date.now() / 1000) - 10,
    };
    const firstKey = { id: expired.id, ownerSub: 'sub-a', createdAt: expired.createdAt };
    let call = 0;
    const { client, sent } = fakeClient(() => {
      call += 1;
      return call === 1
        ? { Items: [expired], LastEvaluatedKey: firstKey }
        : { Items: [item('e'.repeat(32), 'sub-a', '2026-12-01T11:00:00.000Z')] };
    });
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    const page = await store.listOwnerJobs('sub-a', { limit: 1 });

    expect(sent).toHaveLength(2);
    expect(sent[1]!.input).toMatchObject({ ExclusiveStartKey: firstKey, Limit: 1 });
    expect(page.jobs.map((job) => job.id)).toEqual(['e'.repeat(32)]);
  });

  it('never scans the table', async () => {
    const { client, sent } = fakeClient(() => ({ Items: [] }));
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    await store.listOwnerJobs('sub-a', { limit: 20 });

    expect(sent.some((entry) => entry.name === ScanCommand.name)).toBe(false);
  });

  it.each([
    ['garbage', 'not base64 json'],
    ['another owner', cursorFor({ createdAt: 'x', id: 'y', ownerSub: 'sub-b' })],
    ['extra keys', cursorFor({ createdAt: 'x', id: 'y', ownerSub: 'sub-a', status: 'z' })],
    ['a non-string key', cursorFor({ createdAt: 1, id: 'y', ownerSub: 'sub-a' })],
    ['an array', cursorFor(['sub-a'] as unknown as Record<string, unknown>)],
  ])('refuses a cursor with %s before calling DynamoDB', async (_name, cursor) => {
    const { client, sent } = fakeClient();
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    await expect(
      store.listOwnerJobs('sub-a', { limit: 5, cursor })
    ).rejects.toBeInstanceOf(InvalidCursorError);
    expect(sent).toHaveLength(0);
  });

  it('writes ownerSub (the index key) only on owned jobs, with a 30-day TTL', async () => {
    const { client, sent } = fakeClient();
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    const owned = await store.create({
      voiceSampleFile: 'uploads/a.wav',
      transcription: 'Hi',
      ownerSub: 'sub-a',
    });
    const anonymous = await store.create({
      voiceSampleFile: 'uploads/b.wav',
      transcription: 'Hi',
    });

    const puts = sent.filter((entry) => entry.name === PutCommand.name);
    const ownedItem = puts[0]!.input['Item'] as Record<string, unknown>;
    const anonymousItem = puts[1]!.input['Item'] as Record<string, unknown>;
    expect(ownedItem['ownerSub']).toBe('sub-a');
    expect(typeof ownedItem['createdAt']).toBe('string');
    expect('ownerSub' in anonymousItem).toBe(false);
    expect(owned.expiresAt.getTime() - owned.createdAt.getTime()).toBe(
      OWNED_VOICE_JOB_TTL_MS
    );
    expect(anonymous.expiresAt.getTime() - anonymous.createdAt.getTime()).toBe(
      VOICE_JOB_TTL_MS
    );
  });

  it('writes the voice-consent record as a map and reads it back unchanged (#119)', async () => {
    const voiceConsent = {
      version: 'consent-v1',
      acceptedAt: '2026-12-06T10:00:00.000Z',
      ownerSub: 'sub-a',
      webSessionId: 'a'.repeat(32),
      ipHash: 'f'.repeat(64),
    };
    const { client, sent } = fakeClient((entry) =>
      entry.name === QueryCommand.name
        ? {
            Items: [
              {
                ...item('a'.repeat(32), 'sub-a', '2026-12-01T11:00:00.000Z'),
                voiceConsent,
              },
            ],
          }
        : {}
    );
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    await store.create({
      voiceSampleFile: 'uploads/a.wav',
      transcription: 'Hi',
      ownerSub: 'sub-a',
      voiceConsent,
    });
    const put = sent.find((entry) => entry.name === PutCommand.name)!;
    expect((put.input['Item'] as Record<string, unknown>)['voiceConsent']).toEqual(
      voiceConsent
    );

    const page = await store.listOwnerJobs('sub-a', { limit: 1 });
    expect(page.jobs[0]!.voiceConsent).toEqual(voiceConsent);
  });

  it('writes the voice-consent exemption marker and reads it back (#119)', async () => {
    const { client, sent } = fakeClient((entry) =>
      entry.name === QueryCommand.name
        ? {
            Items: [
              {
                ...item('a'.repeat(32), 'sub-root', '2026-12-01T11:00:00.000Z'),
                voiceConsentExempt: 'admin',
              },
            ],
          }
        : {}
    );
    const store = new DynamoDBJobStore({ client, tableName: 'jobs' });

    await store.create({
      voiceSampleFile: 'uploads/a.wav',
      transcription: 'Hi',
      ownerSub: 'sub-root',
      voiceConsentExempt: 'admin',
    });
    const put = sent.find((entry) => entry.name === PutCommand.name)!;
    expect((put.input['Item'] as Record<string, unknown>)['voiceConsentExempt']).toBe('admin');

    const page = await store.listOwnerJobs('sub-root', { limit: 1 });
    expect(page.jobs[0]!.voiceConsentExempt).toBe('admin');
  });

  describe('deleteOwnedJob', () => {
    function storeWith(stored: Record<string, unknown> | undefined) {
      const { client, sent } = fakeClient((entry) =>
        entry.name === GetCommand.name ? { Item: stored } : {}
      );
      return { store: new DynamoDBJobStore({ client, tableName: 'jobs' }), sent };
    }

    it('deletes a finished owned job with an owner and version condition', async () => {
      const { store, sent } = storeWith(
        item('a'.repeat(32), 'sub-a', '2026-12-01T10:00:00.000Z')
      );

      expect(await store.deleteOwnedJob('a'.repeat(32), 'sub-a')).toBe('deleted');

      const deletes = sent.filter((entry) => entry.name === DeleteCommand.name);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.input['ConditionExpression']).toContain('#owner = :owner');
      expect(deletes[0]!.input['ExpressionAttributeValues']).toMatchObject({
        ':owner': 'sub-a',
        ':expected': 2,
      });
      // The per-tab limit counters are left alone.
      expect(sent.some((entry) => entry.name === TransactWriteCommand.name)).toBe(false);
    });

    it('treats another owner’s job and an unknown ID the same', async () => {
      const foreign = storeWith(item('a'.repeat(32), 'sub-b', '2026-12-01T10:00:00.000Z'));
      expect(await foreign.store.deleteOwnedJob('a'.repeat(32), 'sub-a')).toBe('not-found');
      expect(foreign.sent.some((entry) => entry.name === DeleteCommand.name)).toBe(false);

      const missing = storeWith(undefined);
      expect(await missing.store.deleteOwnedJob('a'.repeat(32), 'sub-a')).toBe('not-found');
    });

    it('refuses to delete a job that is still running', async () => {
      const { store, sent } = storeWith({
        ...item('a'.repeat(32), 'sub-a', '2026-12-01T10:00:00.000Z'),
        status: 'running',
      });

      expect(await store.deleteOwnedJob('a'.repeat(32), 'sub-a')).toBe('active');
      expect(sent.some((entry) => entry.name === DeleteCommand.name)).toBe(false);
    });
  });
});
