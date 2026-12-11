import { GetCommand, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { AttributeMap, numberValue, stringValue } from './dynamodb-job-codec.js';
import { DynamoJobDb } from './dynamodb-job-db.js';

/**
 * Dispatch slot items and the per-backend task counters of the DynamoDB job
 * store.
 */

export const SLOT_PREFIX = '__slot:';
const COUNTER_PREFIX = '__counter:';

const CPU_COUNTER_ID = `${COUNTER_PREFIX}cpu`;
const GPU_COUNTER_ID = `${COUNTER_PREFIX}gpu`;

interface SlotRecord {
  jobId: string;
  leaseUntil: Date;
  backend: 'cpu' | 'gpu';
  tasks: number;
  executionName?: string;
  version: number;
}

export function slotId(jobId: string): string {
  return `${SLOT_PREFIX}${jobId}`;
}

export async function getSlot(
  db: DynamoJobDb,
  jobId: string
): Promise<SlotRecord | null> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: slotId(jobId) },
      ConsistentRead: true,
    })
  );
  return res.Item ? deserializeSlot(res.Item as AttributeMap) : null;
}

export function deserializeSlot(item: AttributeMap): SlotRecord | null {
  const jobId = stringValue(item['jobId']);
  const rawLease = item['leaseUntil'];
  if (!jobId || rawLease === undefined) return null;
  const leaseUntil =
    typeof rawLease === 'number'
      ? new Date(rawLease * 1000)
      : new Date(String(rawLease));
  return {
    jobId,
    leaseUntil,
    backend: item['backend'] === 'gpu' ? 'gpu' : 'cpu',
    tasks: numberValue(item['tasks']) ?? 1,
    ...(typeof item['executionName'] === 'string'
      ? { executionName: item['executionName'] }
      : {}),
    version: numberValue(item['version']) ?? 1,
  };
}

export function slotDelete(
  db: DynamoJobDb,
  slot: SlotRecord,
  owner?: string
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  const names: AttributeMap = { '#version': 'version' };
  const values: AttributeMap = { ':expected': slot.version };
  let condition = 'attribute_exists(id) AND #version = :expected';
  if (owner) {
    names['#owner'] = 'executionName';
    values[':owner'] = owner;
    condition += ' AND (attribute_not_exists(#owner) OR #owner = :owner)';
  }
  return {
    Delete: {
      TableName: db.tableName,
      Key: { id: slotId(slot.jobId) },
      ConditionExpression: condition,
      ExpressionAttributeNames: names as Record<string, string>,
      ExpressionAttributeValues: values,
    },
  };
}

export function slotOwnerUpdate(
  db: DynamoJobDb,
  slot: SlotRecord,
  owner: string
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: db.tableName,
      Key: { id: slotId(slot.jobId) },
      UpdateExpression:
        'SET #owner = :owner, #version = :next, leaseUntil = :lease',
      ConditionExpression:
        '#version = :expected AND (attribute_not_exists(#owner) OR #owner = :current)',
      ExpressionAttributeNames: {
        '#owner': 'executionName',
        '#version': 'version',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':owner': owner,
        ':current': owner,
        ':next': slot.version + 1,
        ':expected': slot.version,
        ':lease': slot.leaseUntil.toISOString(),
      },
    },
  };
}

export async function counterValue(
  db: DynamoJobDb,
  backend: 'cpu' | 'gpu'
): Promise<number> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID },
      ConsistentRead: true,
    })
  );
  return numberValue(res.Item?.['tasks']) ?? 0;
}

export function counterReserve(
  db: DynamoJobDb,
  backend: 'cpu' | 'gpu',
  tasks: number,
  cap: number
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: db.tableName,
      Key: {
        id: backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID,
      },
      UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :tasks',
      ConditionExpression: 'attribute_not_exists(#count) OR #count <= :limit',
      ExpressionAttributeNames: { '#count': 'tasks' } as Record<
        string,
        string
      >,
      ExpressionAttributeValues: {
        ':zero': 0,
        ':tasks': tasks,
        // A split clone larger than the cap still runs when nothing else is
        // running; the cap then blocks every further reservation.
        ':limit': Math.max(0, cap - tasks),
      },
    },
  };
}

export function counterRelease(
  db: DynamoJobDb,
  slot: SlotRecord
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Update: {
      TableName: db.tableName,
      Key: {
        id: slot.backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID,
      },
      UpdateExpression: 'SET #count = #count - :tasks',
      ConditionExpression: 'attribute_exists(#count) AND #count >= :tasks',
      ExpressionAttributeNames: { '#count': 'tasks' } as Record<
        string,
        string
      >,
      ExpressionAttributeValues: { ':tasks': slot.tasks },
    },
  };
}
