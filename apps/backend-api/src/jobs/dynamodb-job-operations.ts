import {
  DeleteCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { creditSettlement } from './dynamodb-credit-settlement.js';
import { getSlot, slotOwnerUpdate } from './dynamodb-dispatch-slots.js';
import {
  applyPatch,
  AttributeMap,
  INTERNAL_ID_PREFIX,
  jobCondition,
  jobUpdate,
  liveJobs,
  serializeJob,
  toEpochSeconds,
} from './dynamodb-job-codec.js';
import {
  DynamoJobDb,
  isConflict,
  MAX_RETRIES,
  queryAll,
  scanAll,
  waitBeforeRetry,
} from './dynamodb-job-db.js';
import { getJobRecord } from './dynamodb-job-reads.js';
import {
  getJobLimit,
  jobLimitUpdate,
  releaseJobLimit,
} from './dynamodb-web-limits.js';
import {
  claimTransition,
  DeleteOwnedJobOutcome,
  filterAndPaginateJobs,
  InvalidCursorError,
  isRunningStatus,
  isTerminalStatus,
  isWebJobActive,
  ListJobsOptions,
  ListOwnerJobsOptions,
  makeVoiceJob,
  NewVoiceJob,
  OwnerJobsPage,
  VOICE_JOB_STATUSES,
  VoiceJob,
} from './job-store.js';

/**
 * Job reads and writes of the DynamoDB job store: create, claim, update,
 * delete, listings and clone parts.
 */

/** Sparse GSI: hash `ownerSub`, range `createdAt` (ISO string) (#118). */
export const OWNER_INDEX = 'ownerSub-createdAt-index';
const OWNER_QUERY_MAX_ROUNDS = 5;
const OWNER_CURSOR_KEYS = ['createdAt', 'id', 'ownerSub'] as const;

function encodeOwnerCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

/**
 * Accept only a key shaped exactly like this index's LastEvaluatedKey, for
 * the caller's own partition. Anything else (edited, foreign, or from another
 * owner) is refused before it reaches DynamoDB.
 */
function decodeOwnerCursor(
  cursor: string,
  ownerSub: string
): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidCursorError();
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.length !== OWNER_CURSOR_KEYS.length ||
    keys.some((key, index) => key !== OWNER_CURSOR_KEYS[index]) ||
    OWNER_CURSOR_KEYS.some((key) => typeof record[key] !== 'string') ||
    record['ownerSub'] !== ownerSub
  ) {
    throw new InvalidCursorError();
  }
  return record as Record<string, string>;
}

export async function createJob(
  db: DynamoJobDb,
  input: NewVoiceJob
): Promise<VoiceJob> {
  const job = makeVoiceJob(input, {
    id: db.idGenerator(),
    ttlMs: db.ttlMs,
  });

  if (!job.webSessionId) {
    await putJob(db, job);
  } else {
    // Jobs can also be created directly. Keep the per-tab counter in step so
    // later createWebSessionJob calls still see this active job.
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const limit = await getJobLimit(db, job.webSessionId);
      const hourAgo = toEpochSeconds(
        new Date(job.createdAt.getTime() - 60 * 60 * 1000)
      );
      const recent = Object.fromEntries(
        Object.entries(limit.recent).filter(
          ([, createdAt]) => createdAt >= hourAgo
        )
      );
      recent[job.id] = toEpochSeconds(job.createdAt);
      try {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: db.tableName,
                  Item: serializeJob(job, 1),
                  ConditionExpression: 'attribute_not_exists(id)',
                },
              },
              jobLimitUpdate(
                db,
                job.webSessionId,
                limit,
                limit.active + (isWebJobActive(job.status) ? 1 : 0),
                recent
              ),
            ],
          })
        );
        break;
      } catch (error) {
        if (attempt === MAX_RETRIES - 1 || !isConflict(error)) {
          throw error;
        }
        await waitBeforeRetry(attempt);
      }
    }
  }

  db.logger.log(
    `Created voice cloning job ${job.id} with status ${job.status}`
  );
  return job;
}

async function putJob(db: DynamoJobDb, job: VoiceJob): Promise<void> {
  await db.client.send(
    new PutCommand({
      TableName: db.tableName,
      Item: serializeJob(job, 1),
      ConditionExpression: 'attribute_not_exists(id)',
    })
  );
}

export async function claimJob(
  db: DynamoJobDb,
  jobId: string,
  ownerId: string
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record) return false;
    const patch = claimTransition(record.job, ownerId);
    if (!patch) return false;

    const slot = await getSlot(db, jobId);
    const update = jobUpdate(record, patch);
    const condition = jobCondition(
      record,
      `attribute_exists(id) AND #status IN (:queued, :dispatched) AND (attribute_not_exists(executionName) OR executionName = :owner)`
    );
    const names = {
      ...update.names,
      '#status': 'status',
    };
    const values = {
      ...update.values,
      ':queued': 'queued',
      ':dispatched': 'dispatched',
      ':owner': ownerId,
    };

    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: db.tableName,
                Key: { id: jobId },
                UpdateExpression: update.expression,
                ConditionExpression: condition,
                ExpressionAttributeNames: names as Record<string, string>,
                ExpressionAttributeValues: values,
              },
            },
            ...(slot ? [slotOwnerUpdate(db, slot, ownerId)] : []),
          ],
        })
      );
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

export async function updateJob(
  db: DynamoJobDb,
  jobId: string,
  patch: Partial<VoiceJob>
): Promise<VoiceJob | null> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record) return null;
    const { id: _id, createdAt: _createdAt, ...changes } = patch;
    let withTimestamp: Partial<VoiceJob> = {
      ...changes,
      updatedAt: patch.updatedAt ?? new Date(),
    };
    const becomesTerminal =
      withTimestamp.status !== undefined &&
      isTerminalStatus(withTimestamp.status);
    const releaseLimit =
      becomesTerminal &&
      isWebJobActive(record.job.status) &&
      record.job.webSessionId
        ? await releaseJobLimit(db, record.job.webSessionId, jobId)
        : null;
    // A job turning completed or failed settles its credits in this write.
    const settlement =
      becomesTerminal && !isTerminalStatus(record.job.status)
        ? await creditSettlement(
            db,
            jobId,
            applyPatch(record.job, withTimestamp)
          )
        : null;
    if (settlement) withTimestamp = { ...withTimestamp, ...settlement.patch };
    const update = jobUpdate(record, withTimestamp);
    const extraItems = [
      ...(releaseLimit ? [releaseLimit] : []),
      ...(settlement?.items ?? []),
    ];

    try {
      if (extraItems.length > 0) {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: db.tableName,
                  Key: { id: jobId },
                  UpdateExpression: update.expression,
                  ConditionExpression: jobCondition(record),
                  ExpressionAttributeNames: update.names,
                  ExpressionAttributeValues: {
                    ...update.values,
                    ':expected': record.version,
                  },
                },
              },
              ...extraItems,
            ],
          })
        );
      } else {
        await db.client.send(
          new UpdateCommand({
            TableName: db.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: jobCondition(record),
            ExpressionAttributeNames: update.names,
            ExpressionAttributeValues: {
              ...update.values,
              ':expected': record.version,
            },
          })
        );
      }
      return applyPatch(record.job, withTimestamp);
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return null;
}

export async function deleteJob(
  db: DynamoJobDb,
  jobId: string
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record) return false;
    const releaseLimit = record.job.webSessionId
      ? await releaseJobLimit(
          db,
          record.job.webSessionId,
          jobId,
          true,
          isWebJobActive(record.job.status)
        )
      : null;
    // Deleting an unfinished job refunds its credits; a completed one that
    // still holds them (the worker wrote it directly) is charged.
    const settlement = await creditSettlement(db, jobId, record.job);
    const extraItems = [
      ...(releaseLimit ? [releaseLimit] : []),
      ...(settlement?.items ?? []),
    ];
    try {
      if (extraItems.length > 0) {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: db.tableName,
                  Key: { id: jobId },
                  ConditionExpression: jobCondition(record),
                  ExpressionAttributeNames: {
                    '#version': '_version',
                  } as Record<string, string>,
                  ExpressionAttributeValues: {
                    ':expected': record.version,
                  },
                },
              },
              ...extraItems,
            ],
          })
        );
      } else {
        await db.client.send(
          new DeleteCommand({
            TableName: db.tableName,
            Key: { id: jobId },
            ConditionExpression: jobCondition(record),
            ExpressionAttributeNames: {
              '#version': '_version',
            } as Record<string, string>,
            ExpressionAttributeValues: { ':expected': record.version },
          })
        );
      }
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

export async function listJobs(
  db: DynamoJobDb,
  options: ListJobsOptions = {}
): Promise<VoiceJob[]> {
  const items = options.status
    ? await queryAll(db, {
        TableName: db.tableName,
        IndexName: 'status-index',
        KeyConditionExpression: '#status = :status',
        ExpressionAttributeNames: { '#status': 'status' } as Record<
          string,
          string
        >,
        ExpressionAttributeValues: { ':status': options.status },
      })
    : await scanAll(db, {
        TableName: db.tableName,
        FilterExpression: 'NOT begins_with(#id, :internal)',
        ExpressionAttributeNames: { '#id': 'id' } as Record<string, string>,
        ExpressionAttributeValues: { ':internal': INTERNAL_ID_PREFIX },
      });
  const jobs = liveJobs(items);
  return filterAndPaginateJobs(jobs, options);
}

/**
 * One page of an account's clone history, newest first (#118). A Query on
 * the sparse `ownerSub-createdAt-index` (only owned jobs carry `ownerSub`),
 * never a Scan. The cursor is the index's LastEvaluatedKey, base64url
 * encoded; it is checked to belong to the same owner before use.
 */
export async function listOwnerJobs(
  db: DynamoJobDb,
  ownerSub: string,
  options: ListOwnerJobsOptions
): Promise<OwnerJobsPage> {
  let startKey: AttributeMap | undefined = options.cursor
    ? decodeOwnerCursor(options.cursor, ownerSub)
    : undefined;
  const jobs: VoiceJob[] = [];
  // TTL deletion can lag by a day or two, so expired items are dropped here
  // and the query continues; a few rounds is plenty to fill a page.
  for (let round = 0; round < OWNER_QUERY_MAX_ROUNDS; round += 1) {
    const res = await db.client.send(
      new QueryCommand({
        TableName: db.tableName,
        IndexName: OWNER_INDEX,
        KeyConditionExpression: '#owner = :owner',
        ExpressionAttributeNames: { '#owner': 'ownerSub' },
        ExpressionAttributeValues: { ':owner': ownerSub },
        ScanIndexForward: false,
        Limit: options.limit - jobs.length,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      })
    );
    jobs.push(...liveJobs((res.Items ?? []) as AttributeMap[]));
    startKey = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
    if (!startKey || jobs.length >= options.limit) break;
  }
  return {
    jobs,
    ...(startKey ? { nextCursor: encodeOwnerCursor(startKey) } : {}),
  };
}

export async function deleteOwnedJob(
  db: DynamoJobDb,
  jobId: string,
  ownerSub: string
): Promise<DeleteOwnedJobOutcome> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record || record.job.ownerSub !== ownerSub) return 'not-found';
    if (!isTerminalStatus(record.job.status)) return 'active';
    // A finished job normally has no hold left; settle one the sweep has
    // not reached yet (the worker wrote the result directly) on the way out.
    const settlement = await creditSettlement(db, jobId, record.job);
    try {
      // The per-tab limit item is deliberately left alone: the job still
      // counts towards the tab's hourly allowance it was created under.
      const remove = {
        TableName: db.tableName,
        Key: { id: jobId },
        ConditionExpression: `${jobCondition(record)} AND #owner = :owner`,
        ExpressionAttributeNames: {
          '#version': '_version',
          '#owner': 'ownerSub',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':expected': record.version,
          ':owner': ownerSub,
        },
      };
      if (settlement) {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [{ Delete: remove }, ...settlement.items],
          })
        );
      } else {
        await db.client.send(new DeleteCommand(remove));
      }
      return 'deleted';
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  // Still changing after every retry: report it as busy, not gone.
  return 'active';
}

export async function countRunning(db: DynamoJobDb): Promise<number> {
  let count = 0;
  for (const status of VOICE_JOB_STATUSES) {
    if (!isRunningStatus(status)) continue;
    count += liveJobs(
      await queryAll(db, {
        TableName: db.tableName,
        IndexName: 'status-index',
        KeyConditionExpression: '#status = :status',
        ExpressionAttributeNames: { '#status': 'status' } as Record<
          string,
          string
        >,
        ExpressionAttributeValues: { ':status': status },
      })
    ).length;
  }
  return count;
}

/**
 * Fail a job only while it is still queued (#117). The write is guarded by
 * `#status = :queued` and the record's version, and carries the credit
 * refund and the per-tab limit release in the same transaction. A job
 * the dispatcher reserved in the meantime fails the condition: the retry
 * re-reads it, sees it is no longer queued, and leaves it alone.
 */
export async function cancelQueuedJob(
  db: DynamoJobDb,
  jobId: string,
  error: string,
  now: Date = new Date()
): Promise<VoiceJob | null> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record || record.job.status !== 'queued') return null;
    let patch: Partial<VoiceJob> = {
      status: 'failed',
      error,
      completedAt: now,
      updatedAt: now,
    };
    const releaseLimit = record.job.webSessionId
      ? await releaseJobLimit(db, record.job.webSessionId, jobId)
      : null;
    const settlement = await creditSettlement(
      db,
      jobId,
      applyPatch(record.job, patch)
    );
    if (settlement) patch = { ...patch, ...settlement.patch };
    const update = jobUpdate(record, patch);
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: db.tableName,
                Key: { id: jobId },
                UpdateExpression: update.expression,
                ConditionExpression: jobCondition(
                  record,
                  '#status = :queued'
                ),
                ExpressionAttributeNames: {
                  ...update.names,
                  '#status': 'status',
                } as Record<string, string>,
                ExpressionAttributeValues: {
                  ...update.values,
                  ':queued': 'queued',
                },
              },
            },
            ...(releaseLimit ? [releaseLimit] : []),
            ...(settlement?.items ?? []),
          ],
        })
      );
      return applyPatch(record.job, patch);
    } catch (caught) {
      if (isConflict(caught)) {
        await waitBeforeRetry(attempt);
        continue;
      }
      throw caught;
    }
  }
  // Still contended after every retry: report it as not cancelled.
  return null;
}

/**
 * Newest jobs across every caller (#117), without a Scan: one Query per
 * job status on `status-queued-index` (range `_queuedAtEpoch`, the
 * creation or last publish time), newest first and limited to `limit`
 * items each, then merged by creation time.
 */
export async function listRecentJobs(
  db: DynamoJobDb,
  limit: number
): Promise<VoiceJob[]> {
  if (limit <= 0) return [];
  const perStatus = await Promise.all(
    VOICE_JOB_STATUSES.map(async (status) => {
      const res = await db.client.send(
        new QueryCommand({
          TableName: db.tableName,
          IndexName: 'status-queued-index',
          KeyConditionExpression: '#status = :status',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':status': status },
          ScanIndexForward: false,
          Limit: limit,
        })
      );
      return liveJobs((res.Items ?? []) as AttributeMap[]);
    })
  );
  return perStatus
    .flat()
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    )
    .slice(0, limit);
}

/** Claim one part of a split clone; only one task can win each part. */
export async function claimPart(
  db: DynamoJobDb,
  jobId: string,
  ownerId: string,
  part: number
): Promise<boolean> {
  const now = new Date();
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record) return false;
    const job = record.job;
    const claims = { ...(job.partClaims ?? {}) };
    const key = String(part);
    const texts = job.partTexts ?? [];
    if (
      isTerminalStatus(job.status) ||
      part < 0 ||
      part >= texts.length ||
      claims[key] !== undefined ||
      (job.executionName !== undefined && job.executionName !== ownerId) ||
      (job.executionName === undefined &&
        job.status !== 'queued' &&
        job.status !== 'dispatched')
    ) {
      return false;
    }

    claims[key] = now.toISOString();
    const patch: Partial<VoiceJob> = {
      partClaims: claims,
      heartbeatAt: now,
      updatedAt: now,
    };
    if (job.status === 'queued' || job.status === 'dispatched') {
      patch.status = 'running';
      patch.executionName = ownerId;
      if (!job.startedAt) patch.startedAt = now;
    }

    const update = jobUpdate(record, patch);
    const condition =
      'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#claims.#part)';
    const names = {
      ...update.names,
      '#claims': 'partClaims',
      '#part': key,
    };
    const slot = await getSlot(db, jobId);
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: db.tableName,
                Key: { id: jobId },
                UpdateExpression: update.expression,
                ConditionExpression: condition,
                ExpressionAttributeNames: names as Record<string, string>,
                ExpressionAttributeValues: {
                  ...update.values,
                  ':expected': record.version,
                },
              },
            },
            ...(slot ? [slotOwnerUpdate(db, slot, ownerId)] : []),
          ],
        })
      );
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

/** Record a finished part; true only for the task elected to join them. */
export async function recordPartOutput(
  db: DynamoJobDb,
  jobId: string,
  part: number,
  outputFile: string
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record || isTerminalStatus(record.job.status)) return false;
    const job = record.job;
    const outputs = { ...(job.partOutputs ?? {}) };
    const key = String(part);
    if (outputs[key] !== undefined) return false;
    outputs[key] = outputFile;

    const count = job.partTexts?.length ?? Object.keys(outputs).length;
    const elected =
      Object.keys(outputs).length >= count && job.assembledBy === undefined;
    const patch: Partial<VoiceJob> = {
      partOutputs: outputs,
      ...(elected ? { assembledBy: part } : {}),
    };
    const update = jobUpdate(record, patch);
    const condition = elected
      ? 'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#outputs.#part) AND attribute_not_exists(#assembled)'
      : 'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#outputs.#part)';
    try {
      await db.client.send(
        new UpdateCommand({
          TableName: db.tableName,
          Key: { id: jobId },
          UpdateExpression: update.expression,
          ConditionExpression: condition,
          ExpressionAttributeNames: {
            ...update.names,
            '#outputs': 'partOutputs',
            '#part': key,
            ...(elected ? { '#assembled': 'assembledBy' } : {}),
          },
          ExpressionAttributeValues: {
            ...update.values,
            ':expected': record.version,
          },
        })
      );
      return elected;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}
