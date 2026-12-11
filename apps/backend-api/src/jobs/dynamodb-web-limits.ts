import { GetCommand, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  AttributeMap,
  ipMap,
  numberMap,
  numberValue,
  toEpochSeconds,
} from './dynamodb-job-codec.js';
import { DynamoJobDb } from './dynamodb-job-db.js';

/**
 * Per-tab job limits and per-IP session limits of the DynamoDB job store.
 */

export const LIMIT_PREFIX = '__limit:';

/**
 * Limit counters outlive the hour they rate-limit, but not the jobs they
 * count. DynamoDB TTL then removes idle per-tab and per-IP bookkeeping.
 */
const LIMIT_TTL_MS = 25 * 60 * 60 * 1000;

interface JobLimitRecord {
  version: number;
  active: number;
  /** Job ID to creation epoch; one hour of IDs is small and bounded. */
  recent: Record<string, number>;
}

interface IpLimitRecord {
  version: number;
  /** Session ID to creation/expiry epochs. */
  recent: Record<string, { createdAt: number; expiresAt: number }>;
}

function jobLimitId(webSessionId: string): string {
  return `${LIMIT_PREFIX}tab:${webSessionId}`;
}

function ipLimitId(clientIp: string): string {
  return `${LIMIT_PREFIX}ip:${clientIp}`;
}

export async function getJobLimit(
  db: DynamoJobDb,
  webSessionId: string
): Promise<JobLimitRecord> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: jobLimitId(webSessionId) },
      ConsistentRead: true,
    })
  );
  const item = (res.Item ?? {}) as AttributeMap;
  return {
    version: numberValue(item['_version']) ?? 0,
    active: numberValue(item['active']) ?? 0,
    recent: numberMap(item['recent']),
  };
}

export async function getIpLimit(
  db: DynamoJobDb,
  clientIp: string
): Promise<IpLimitRecord> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.webSessionsTableName,
      Key: { sessionId: ipLimitId(clientIp) },
      ConsistentRead: true,
    })
  );
  const item = (res.Item ?? {}) as AttributeMap;
  return {
    version: numberValue(item['_version']) ?? 0,
    recent: ipMap(item['recent']),
  };
}

export function jobLimitUpdate(
  db: DynamoJobDb,
  webSessionId: string,
  record: JobLimitRecord,
  active: number,
  recent: Record<string, number>
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: db.tableName,
      Key: { id: jobLimitId(webSessionId) },
      UpdateExpression:
        'SET #active = :active, #recent = :recent, #expiresAt = :expiresAt, #version = :next',
      ConditionExpression:
        'attribute_not_exists(#version) OR #version = :expected',
      ExpressionAttributeNames: {
        '#active': 'active',
        '#recent': 'recent',
        '#expiresAt': 'expiresAt',
        '#version': '_version',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':active': active,
        ':recent': recent,
        ':expiresAt': limitExpiresAt(),
        ':next': record.version + 1,
        ':expected': record.version,
      },
    },
  };
}

export function ipLimitUpdate(
  db: DynamoJobDb,
  clientIp: string,
  record: IpLimitRecord,
  recent: Record<string, { createdAt: number; expiresAt: number }>
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: db.webSessionsTableName,
      Key: { sessionId: ipLimitId(clientIp) },
      UpdateExpression:
        'SET #recent = :recent, #expiresAt = :expiresAt, #version = :next',
      ConditionExpression:
        'attribute_not_exists(#version) OR #version = :expected',
      ExpressionAttributeNames: {
        '#recent': 'recent',
        '#expiresAt': 'expiresAt',
        '#version': '_version',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':recent': recent,
        ':expiresAt': limitExpiresAt(),
        ':next': record.version + 1,
        ':expected': record.version,
      },
    },
  };
}

export async function releaseJobLimit(
  db: DynamoJobDb,
  webSessionId: string,
  jobId: string,
  removeRecent = false,
  decrementActive = true
): Promise<
  NonNullable<TransactWriteCommandInput['TransactItems']>[number] | null
> {
  const record = await getJobLimit(db, webSessionId);
  if (record.version === 0) return null;
  const recent = { ...record.recent };
  if (removeRecent) delete recent[jobId];
  return jobLimitUpdate(
    db,
    webSessionId,
    record,
    decrementActive ? Math.max(0, record.active - 1) : record.active,
    recent
  );
}

export async function removeIpLimit(
  db: DynamoJobDb,
  clientIp: string,
  sessionId: string
): Promise<
  NonNullable<TransactWriteCommandInput['TransactItems']>[number] | null
> {
  const record = await getIpLimit(db, clientIp);
  if (record.version === 0) return null;
  const recent = { ...record.recent };
  delete recent[sessionId];
  return ipLimitUpdate(db, clientIp, record, recent);
}

function limitExpiresAt(): number {
  return toEpochSeconds(new Date(Date.now() + LIMIT_TTL_MS));
}
