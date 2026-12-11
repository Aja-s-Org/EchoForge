import {
  DeleteCommand,
  GetCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  AttributeMap,
  deserializeJob,
  isExpired,
  JobRecord,
} from './dynamodb-job-codec.js';
import {
  DynamoJobDb,
  isConflict,
  MAX_RETRIES,
  queryAll,
} from './dynamodb-job-db.js';
import { releaseJobLimit } from './dynamodb-web-limits.js';
import { isWebJobActive, VoiceJob } from './job-store.js';

/**
 * Strongly consistent job reads for the DynamoDB job store, including the
 * cleanup of expired jobs that TTL has not removed yet.
 */

export async function getJob(
  db: DynamoJobDb,
  jobId: string
): Promise<VoiceJob | null> {
  const record = await getJobRecord(db, jobId);
  return record?.job ?? null;
}

export async function getJobRecord(
  db: DynamoJobDb,
  jobId: string
): Promise<JobRecord | null> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: jobId },
      ConsistentRead: true,
    })
  );
  if (!res.Item) return null;
  const record = deserializeJob(res.Item as AttributeMap);
  if (!isExpired(record.job)) return record;

  // TTL can lag, so reading an expired job is also its cleanup point. Release
  // its per-tab active count in the same transaction as the delete.
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const releaseLimit = record.job.webSessionId
      ? await releaseJobLimit(
          db,
          record.job.webSessionId,
          jobId,
          true,
          isWebJobActive(record.job.status)
        )
      : null;
    try {
      if (releaseLimit) {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: db.tableName,
                  Key: { id: jobId },
                  ConditionExpression: '#version = :expected',
                  ExpressionAttributeNames: { '#version': '_version' },
                  ExpressionAttributeValues: {
                    ':expected': record.version,
                  },
                },
              },
              releaseLimit,
            ],
          })
        );
      } else {
        await db.client.send(
          new DeleteCommand({
            TableName: db.tableName,
            Key: { id: jobId },
            ConditionExpression: '#version = :expected',
            ExpressionAttributeNames: { '#version': '_version' },
            ExpressionAttributeValues: { ':expected': record.version },
          })
        );
      }
      return null;
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
  return null;
}

export async function queryWebSessionJobs(
  db: DynamoJobDb,
  webSessionId: string
): Promise<AttributeMap[]> {
  // Public counts can use the GSI: creation caps use transactional counter
  // items, so this eventual-consistency window only affects reporting.
  return queryAll(db, {
    TableName: db.tableName,
    IndexName: 'webSessionId-index',
    KeyConditionExpression: '#session = :session',
    ExpressionAttributeNames: { '#session': 'webSessionId' },
    ExpressionAttributeValues: { ':session': webSessionId },
  });
}
