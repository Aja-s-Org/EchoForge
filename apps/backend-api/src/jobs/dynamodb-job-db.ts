import { Logger } from '@nestjs/common';
import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { AttributeMap } from './dynamodb-job-codec.js';

/**
 * Table access shared by the DynamoDB job-store modules: the context every
 * operation receives, paged reads, and the optimistic-retry helpers.
 */

/** What every DynamoDB job-store operation needs to reach the tables. */
export interface DynamoJobDb {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly webSessionsTableName: string;
  readonly ttlMs: number;
  readonly idGenerator: () => string;
  readonly logger: Logger;
}

/** BatchGetItem reads at most 100 keys a call. */
const BATCH_GET_MAX_KEYS = 100;

export const MAX_RETRIES = 8;

/** BatchGetItem in chunks of 100, retrying unprocessed keys. */
export async function batchGet(
  db: DynamoJobDb,
  ids: string[]
): Promise<AttributeMap[]> {
  const found: AttributeMap[] = [];
  for (let start = 0; start < ids.length; start += BATCH_GET_MAX_KEYS) {
    let keys: AttributeMap[] = ids
      .slice(start, start + BATCH_GET_MAX_KEYS)
      .map((id) => ({ id }));
    for (let attempt = 0; keys.length > 0; attempt += 1) {
      if (attempt >= MAX_RETRIES) {
        throw new Error('DynamoDB left usage keys unprocessed after retries');
      }
      if (attempt > 0) await waitBeforeRetry(attempt);
      const res = await db.client.send(
        new BatchGetCommand({
          RequestItems: { [db.tableName]: { Keys: keys } },
        })
      );
      found.push(...((res.Responses?.[db.tableName] ?? []) as AttributeMap[]));
      keys = (res.UnprocessedKeys?.[db.tableName]?.Keys ?? []) as AttributeMap[];
    }
  }
  return found;
}

export async function queryAll(
  db: DynamoJobDb,
  params: AttributeMap
): Promise<AttributeMap[]> {
  const items: AttributeMap[] = [];
  let key: AttributeMap | undefined;
  do {
    const res = await db.client.send(
      new QueryCommand({ ...params, ExclusiveStartKey: key } as never)
    );
    items.push(...((res.Items ?? []) as AttributeMap[]));
    key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
  } while (key);
  return items;
}

/** Up to `max` items in pages of at most 100; `truncated` if more remain. */
export async function queryUpTo(
  db: DynamoJobDb,
  params: AttributeMap,
  max: number
): Promise<{ items: AttributeMap[]; truncated: boolean }> {
  const items: AttributeMap[] = [];
  let key: AttributeMap | undefined;
  do {
    if (items.length >= max) return { items, truncated: true };
    const res = await db.client.send(
      new QueryCommand({
        ...params,
        Limit: Math.min(100, max - items.length),
        ExclusiveStartKey: key,
      } as never)
    );
    items.push(...((res.Items ?? []) as AttributeMap[]));
    key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
  } while (key);
  return { items, truncated: false };
}

export async function scanAll(
  db: DynamoJobDb,
  params: AttributeMap
): Promise<AttributeMap[]> {
  const items: AttributeMap[] = [];
  let key: AttributeMap | undefined;
  do {
    const res = await db.client.send(
      new ScanCommand({ ...params, ExclusiveStartKey: key } as never)
    );
    items.push(...((res.Items ?? []) as AttributeMap[]));
    key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
  } while (key);
  return items;
}

export function isConflict(error: unknown): boolean {
  if (
    error instanceof ConditionalCheckFailedException ||
    error instanceof TransactionConflictException
  ) {
    return true;
  }
  if (!(error instanceof TransactionCanceledException)) return false;

  // A canceled transaction is retryable only when another writer won a
  // condition or touched the same item. Validation and throughput errors
  // must surface instead of being reported as an at-cap reservation.
  const reasons = error.CancellationReasons ?? [];
  return reasons.some(
    (reason) =>
      reason.Code === 'ConditionalCheckFailed' ||
      reason.Code === 'TransactionConflict'
  );
}

/**
 * Let the winning transaction become visible to the next strongly
 * consistent read. A short backoff keeps local retries from piling on the
 * same snapshot.
 */
export function waitBeforeRetry(attempt: number): Promise<void> {
  const delay = Math.min(50, 2 ** attempt);
  return new Promise((resolve) => setTimeout(resolve, delay));
}
