import { describe, expect, it } from 'vitest';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBJobStore } from './dynamodb-job-store.js';

/**
 * Deleting an account's credit balances (#116): each balance is deleted only
 * while no reservation holds it, and a held one is reported back instead of
 * failing the others.
 */
function scriptedStore(held: Set<string>) {
  const sent: Record<string, unknown>[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      expect(command.constructor.name).toBe(DeleteCommand.name);
      sent.push(command.input);
      const key = (command.input['Key'] as { id: string }).id;
      if (held.has(key)) {
        throw new ConditionalCheckFailedException({
          message: 'held',
          $metadata: {},
        });
      }
      return {};
    },
  };
  const store = new DynamoDBJobStore({
    client: client as unknown as DynamoDBDocumentClient,
    tableName: 'jobs',
  });
  return { store, sent };
}

describe('DynamoDBJobStore.deleteCreditBalances (#116)', () => {
  it('deletes each balance only while it holds no reservation', async () => {
    const { store, sent } = scriptedStore(new Set());

    await expect(
      store.deleteCreditBalances(['user:ada:2026-12-06', 'user:ada:2026-12-05'])
    ).resolves.toEqual({ inUse: [] });

    expect(sent).toEqual([
      expect.objectContaining({
        TableName: 'jobs',
        Key: { id: '__credits:user:ada:2026-12-06' },
        ConditionExpression: 'attribute_not_exists(#holds)',
        ExpressionAttributeNames: { '#holds': 'holds' },
      }),
      expect.objectContaining({
        Key: { id: '__credits:user:ada:2026-12-05' },
      }),
    ]);
  });

  it('reports a held balance and still deletes the rest', async () => {
    const { store, sent } = scriptedStore(
      new Set(['__credits:user:ada:2026-12-06'])
    );

    await expect(
      store.deleteCreditBalances(['user:ada:2026-12-06', 'user:ada:2026-12-05'])
    ).resolves.toEqual({ inUse: ['user:ada:2026-12-06'] });
    expect(sent).toHaveLength(2);
  });
});
