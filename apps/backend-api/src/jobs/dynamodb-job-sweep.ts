import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { creditSettlement } from './dynamodb-credit-settlement.js';
import {
  counterRelease,
  deserializeSlot,
  getSlot,
  SLOT_PREFIX,
  slotDelete,
} from './dynamodb-dispatch-slots.js';
import {
  applyPatch,
  INTERNAL_ID_PREFIX,
  jobCondition,
  jobUpdate,
  liveJobs,
  toEpochSeconds,
} from './dynamodb-job-codec.js';
import {
  DynamoJobDb,
  isConflict,
  MAX_RETRIES,
  queryAll,
  queryUpTo,
  scanAll,
} from './dynamodb-job-db.js';
import { getJob, getJobRecord } from './dynamodb-job-reads.js';
import { releaseJobLimit } from './dynamodb-web-limits.js';
import { activeSweepLimit, activeSweepLimitWarning } from './job-health.js';
import {
  FailActiveJobInput,
  isTerminalStatus,
  isWebJobActive,
  isWorkerActiveStatus,
  SweepCandidates,
  SweepCutoffs,
  VOICE_JOB_STATUSES,
  VoiceJob,
} from './job-store.js';

/**
 * Sweep support for the DynamoDB job store: finding stale jobs, failing or
 * requeueing them with their slot, and notification claims.
 */

export async function findSweepCandidates(
  db: DynamoJobDb,
  cutoffs: SweepCutoffs
): Promise<SweepCandidates> {
  const staleRunning: VoiceJob[] = [];
  for (const status of VOICE_JOB_STATUSES) {
    if (!isWorkerActiveStatus(status)) continue;
    const items = await queryAll(db, {
      TableName: db.tableName,
      IndexName: 'status-heartbeat-index',
      KeyConditionExpression: '#status = :status AND #heartbeat <= :before',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#heartbeat': '_heartbeatAtEpoch',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':status': status,
        ':before': toEpochSeconds(cutoffs.heartbeatBefore),
      },
    });
    staleRunning.push(
      ...liveJobs(items).filter((job) => {
        const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
        return heartbeat.getTime() < cutoffs.heartbeatBefore.getTime();
      })
    );
  }

  const expiredDispatched = liveJobs(
    await queryAll(db, {
      TableName: db.tableName,
      IndexName: 'status-lease-index',
      KeyConditionExpression: '#status = :status AND #lease <= :before',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#lease': '_leaseUntilEpoch',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':status': 'dispatched',
        ':before': toEpochSeconds(cutoffs.leaseBefore),
      },
    })
  );

  const staleQueued = liveJobs(
    await queryAll(db, {
      TableName: db.tableName,
      IndexName: 'status-queued-index',
      KeyConditionExpression: '#status = :status AND #queued <= :before',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#queued': '_queuedAtEpoch',
      } as Record<string, string>,
      ExpressionAttributeValues: {
        ':status': 'queued',
        ':before': toEpochSeconds(cutoffs.queuedBefore),
      },
    })
  );

  // Every running job, for the per-part and hard-limit checks (#132). A
  // Query per status on the status index: only jobs inside the concurrency
  // caps match, so this stays a handful of items a minute. Capped all the
  // same (the index has no sort key, so in no particular order).
  const limit = activeSweepLimit();
  const active: VoiceJob[] = [];
  let read = 0;
  let truncated = false;
  for (const status of VOICE_JOB_STATUSES) {
    if (!isWorkerActiveStatus(status)) continue;
    const page = await queryUpTo(
      db,
      {
        TableName: db.tableName,
        IndexName: 'status-index',
        KeyConditionExpression: '#status = :status',
        ExpressionAttributeNames: { '#status': 'status' } as Record<string, string>,
        ExpressionAttributeValues: { ':status': status },
      },
      limit - read
    );
    read += page.items.length;
    active.push(...liveJobs(page.items));
    if (page.truncated) {
      truncated = true;
      break;
    }
  }
  if (truncated) db.logger.warn(activeSweepLimitWarning(limit));

  return { staleRunning, expiredDispatched, staleQueued, active };
}

export async function failActiveJob(
  db: DynamoJobDb,
  input: FailActiveJobInput
): Promise<boolean> {
  const now = input.now ?? new Date();
  const patch: Partial<VoiceJob> = {
    status: 'failed',
    error: input.error,
    completedAt: now,
    updatedAt: now,
  };
  // The version guard in modifyWithSlot means `shouldFail` was true for
  // exactly the record that gets written.
  return modifyWithSlot(db, input.jobId, patch, (record) =>
    isWorkerActiveStatus(record.status) && input.shouldFail(record)
      ? {
          condition:
            '#status IN (:running, :provisioning, :transcribing, :generating, :uploading)',
          names: { '#status': 'status' },
          values: {
            ':running': 'running',
            ':provisioning': 'provisioning',
            ':transcribing': 'transcribing',
            ':generating': 'generating',
            ':uploading': 'uploading',
          },
        }
      : null
  );
}

/**
 * One conditional UpdateItem (#120): `notifiedAt` is set only on a
 * finished job that has none. The write also bumps `_version`, so a
 * version-guarded writer that read the job before the claim retries
 * instead of writing over it. It leaves `status` alone, so the stream
 * record it causes never matches the terminal-transition filter.
 */
export async function claimNotification(
  db: DynamoJobDb,
  jobId: string,
  now: Date = new Date()
): Promise<boolean> {
  if (jobId.startsWith(INTERNAL_ID_PREFIX)) return false;
  try {
    await db.client.send(
      new UpdateCommand({
        TableName: db.tableName,
        Key: { id: jobId },
        UpdateExpression: 'SET #notified = :now ADD #version :one',
        ConditionExpression:
          'attribute_exists(id) AND attribute_not_exists(#notified) AND #status IN (:completed, :failed)',
        ExpressionAttributeNames: {
          '#notified': 'notifiedAt',
          '#version': '_version',
          '#status': 'status',
        },
        ExpressionAttributeValues: {
          ':now': now.toISOString(),
          ':one': 1,
          ':completed': 'completed',
          ':failed': 'failed',
        },
      })
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Removes `notifiedAt` only while it is still this claim's value. */
export async function releaseNotification(
  db: DynamoJobDb,
  jobId: string,
  claimedAt: Date
): Promise<void> {
  if (jobId.startsWith(INTERNAL_ID_PREFIX)) return;
  try {
    await db.client.send(
      new UpdateCommand({
        TableName: db.tableName,
        Key: { id: jobId },
        UpdateExpression: 'REMOVE #notified ADD #version :one',
        ConditionExpression: 'attribute_exists(id) AND #notified = :claimed',
        ExpressionAttributeNames: {
          '#notified': 'notifiedAt',
          '#version': '_version',
        },
        ExpressionAttributeValues: {
          ':claimed': claimedAt.toISOString(),
          ':one': 1,
        },
      })
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return;
    throw error;
  }
}

export async function failStaleRunning(db: DynamoJobDb, input: {
  jobId: string;
  heartbeatBefore: Date;
  error: string;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const patch: Partial<VoiceJob> = {
    status: 'failed',
    error: input.error,
    completedAt: now,
    updatedAt: now,
  };
  return modifyWithSlot(db, input.jobId, patch, (record) => {
    const heartbeat =
      record.heartbeatAt ?? record.startedAt ?? record.updatedAt;
    return isWorkerActiveStatus(record.status) &&
      heartbeat.getTime() < input.heartbeatBefore.getTime()
      ? {
          condition:
            '#status IN (:running, :provisioning, :transcribing, :generating, :uploading) AND #heartbeat < :before',
          names: {
            '#status': 'status',
            '#heartbeat': '_heartbeatAtEpoch',
          },
          values: {
            ':running': 'running',
            ':provisioning': 'provisioning',
            ':transcribing': 'transcribing',
            ':generating': 'generating',
            ':uploading': 'uploading',
            ':before': toEpochSeconds(input.heartbeatBefore),
          },
        }
      : null;
  });
}

export async function requeueExpiredDispatch(db: DynamoJobDb, input: {
  jobId: string;
  leaseBefore: Date;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const patch: Partial<VoiceJob> = {
    status: 'queued',
    dispatchedAt: undefined,
    leaseUntil: undefined,
    updatedAt: now,
  };
  return modifyWithSlot(db, input.jobId, patch, (record) =>
    record.status === 'dispatched' &&
    record.leaseUntil !== undefined &&
    record.leaseUntil.getTime() <= input.leaseBefore.getTime()
      ? {
          condition: '#status = :dispatched AND #lease <= :before',
          names: { '#status': 'status', '#lease': '_leaseUntilEpoch' },
          values: {
            ':dispatched': 'dispatched',
            ':before': toEpochSeconds(input.leaseBefore),
          },
        }
      : null
  );
}

export async function markQueuedPublished(db: DynamoJobDb, input: {
  jobId: string;
  publishedAt: Date;
  now?: Date;
}): Promise<boolean> {
  const patch: Partial<VoiceJob> = {
    lastQueuedPublishAt: input.publishedAt,
    updatedAt: input.now ?? new Date(),
  };
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, input.jobId);
    if (!record || record.job.status !== 'queued') return false;
    const update = jobUpdate(record, patch);
    try {
      await db.client.send(
        new UpdateCommand({
          TableName: db.tableName,
          Key: { id: input.jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(record, '#status = :queued'),
          ExpressionAttributeNames: {
            ...update.names,
            '#status': 'status',
          } as Record<string, string>,
          ExpressionAttributeValues: {
            ...update.values,
            ':queued': 'queued',
          },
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

export async function releaseTerminalSlots(db: DynamoJobDb): Promise<number> {
  const items = await scanAll(db, {
    TableName: db.tableName,
    FilterExpression: 'begins_with(#id, :prefix)',
    ExpressionAttributeNames: { '#id': 'id' } as Record<string, string>,
    ExpressionAttributeValues: { ':prefix': SLOT_PREFIX },
  });
  let freed = 0;
  for (const item of items) {
    const slot = deserializeSlot(item);
    if (!slot) continue;
    const job = await getJob(db, slot.jobId);
    if (job && !isTerminalStatus(job.status)) continue;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const current = await getSlot(db, slot.jobId);
      if (!current) break;
      try {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              slotDelete(db, current),
              counterRelease(db, current),
            ],
          })
        );
        freed += 1;
        break;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
  }
  return freed;
}

async function modifyWithSlot(
  db: DynamoJobDb,
  jobId: string,
  patch: Partial<VoiceJob>,
  decide: (job: VoiceJob) => {
    condition: string;
    names: Record<string, string>;
    values: Record<string, unknown>;
  } | null
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record) return false;
    const extra = decide(record.job);
    if (!extra) return false;
    const settlement =
      patch.status !== undefined &&
      isTerminalStatus(patch.status) &&
      !isTerminalStatus(record.job.status)
        ? await creditSettlement(db, jobId, applyPatch(record.job, patch))
        : null;
    const update = jobUpdate(
      record,
      settlement ? { ...patch, ...settlement.patch } : patch
    );
    const slot = await getSlot(db, jobId);
    const transactItems: NonNullable<
      TransactWriteCommandInput['TransactItems']
    > = [
      {
        Update: {
          TableName: db.tableName,
          Key: { id: jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(record, extra.condition),
          ExpressionAttributeNames: {
            ...update.names,
            ...extra.names,
          } as Record<string, string>,
          ExpressionAttributeValues: {
            ...update.values,
            ...extra.values,
          },
        },
      },
    ];
    if (slot) {
      transactItems.push(slotDelete(db, slot));
      transactItems.push(counterRelease(db, slot));
    }
    if (
      patch.status === 'failed' &&
      isWebJobActive(record.job.status) &&
      record.job.webSessionId
    ) {
      const releaseLimit = await releaseJobLimit(
        db,
        record.job.webSessionId,
        jobId
      );
      if (releaseLimit) transactItems.push(releaseLimit);
    }
    if (settlement) transactItems.push(...settlement.items);
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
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
