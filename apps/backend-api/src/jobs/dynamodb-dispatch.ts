import {
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { creditSettlement } from './dynamodb-credit-settlement.js';
import {
  counterRelease,
  counterReserve,
  counterValue,
  getSlot,
  slotDelete,
  slotId,
} from './dynamodb-dispatch-slots.js';
import { applyPatch, jobCondition, jobUpdate } from './dynamodb-job-codec.js';
import { DynamoJobDb, isConflict, MAX_RETRIES } from './dynamodb-job-db.js';
import { getJob, getJobRecord } from './dynamodb-job-reads.js';
import { releaseJobLimit } from './dynamodb-web-limits.js';
import { JobEvent } from './job-event.js';
import {
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  DispatchReservation,
  EventApplication,
  eventTransition,
  fitsUnderCap,
  isTerminalStatus,
  jobTaskCount,
  VoiceJob,
} from './job-store.js';

/**
 * Dispatch reservations and worker events of the DynamoDB job store.
 */

export async function reserveDispatch(db: DynamoJobDb, input: {
  jobId: string;
  maxConcurrent: number;
  maxConcurrentGpu?: number;
  leaseUntil: Date;
  now?: Date;
}): Promise<DispatchReservation> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, input.jobId);
    if (!record) return { outcome: 'not-found' };
    if (record.job.status !== 'queued') {
      return { outcome: 'already-active', job: record.job };
    }

    const backend = record.job.backend ?? 'cpu';
    const cap =
      backend === 'gpu'
        ? (input.maxConcurrentGpu ?? DEFAULT_VOICE_GPU_MAX_CONCURRENT)
        : input.maxConcurrent;
    const tasks = jobTaskCount(record.job);
    const used = await counterValue(db, backend);
    if (!fitsUnderCap(used, tasks, cap)) {
      return { outcome: 'at-cap', job: record.job };
    }

    const now = input.now ?? new Date();
    const patch: Partial<VoiceJob> = {
      status: 'dispatched',
      dispatchedAt: now,
      leaseUntil: input.leaseUntil,
      updatedAt: now,
    };
    const update = jobUpdate(record, patch);
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: db.tableName,
                Key: { id: input.jobId },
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
            counterReserve(db, backend, tasks, cap),
            {
              Put: {
                TableName: db.tableName,
                Item: {
                  id: slotId(input.jobId),
                  jobId: input.jobId,
                  leaseUntil: input.leaseUntil.toISOString(),
                  backend,
                  tasks,
                  version: 1,
                },
                ConditionExpression: 'attribute_not_exists(id)',
              },
            },
          ],
        })
      );
      return {
        outcome: 'reserved',
        job: applyPatch(record.job, patch),
      };
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  const fresh = await getJob(db, input.jobId);
  return {
    outcome: fresh && fresh.status !== 'queued' ? 'already-active' : 'at-cap',
    job: fresh ?? undefined,
  };
}

export async function releaseDispatch(
  db: DynamoJobDb,
  jobId: string
): Promise<void> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const slot = await getSlot(db, jobId);
    const record = await getJobRecord(db, jobId);
    if (!slot && record?.job.status !== 'dispatched') return;

    const transactItems: NonNullable<
      TransactWriteCommandInput['TransactItems']
    > = [];
    if (slot) {
      transactItems.push(slotDelete(db, slot));
      transactItems.push(counterRelease(db, slot));
    }

    if (record?.job.status === 'dispatched') {
      const update = jobUpdate(record, {
        status: 'queued',
        dispatchedAt: undefined,
        leaseUntil: undefined,
        updatedAt: new Date(),
      });
      transactItems.push({
        Update: {
          TableName: db.tableName,
          Key: { id: jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(
            record,
            '#status = :dispatched'
          ),
          ExpressionAttributeNames: {
            ...update.names,
            '#status': 'status',
          } as Record<string, string>,
          ExpressionAttributeValues: {
            ...update.values,
            ':dispatched': 'dispatched',
          },
        },
      });
    }

    if (transactItems.length === 0) return;
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        })
      );
      return;
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
}

export async function rerouteQueuedJob(db: DynamoJobDb, input: {
  jobId: string;
  estimatedTime: number;
  partTexts?: string[];
  reason: string;
}): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, input.jobId);
    if (!record || record.job.status !== 'queued' || record.job.backend !== 'gpu') {
      return false;
    }

    const previousFallback = record.job.metadata?.['gpuFallback'];
    const metadata =
      typeof previousFallback === 'object' &&
      previousFallback !== null &&
      !Array.isArray(previousFallback)
        ? (previousFallback as Record<string, unknown>)
        : {};
    const patch: Partial<VoiceJob> = {
      backend: 'cpu',
      estimatedTime: input.estimatedTime,
      partTexts: input.partTexts,
      metadata: {
        ...(record.job.metadata ?? {}),
        gpuFallback: { ...metadata, reason: input.reason, used: true },
      },
      updatedAt: new Date(),
    };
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
          },
          ExpressionAttributeValues: {
            ...update.values,
            ':queued': 'queued',
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

export async function failQueuedJob(
  db: DynamoJobDb,
  input: { jobId: string; error: string }
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, input.jobId);
    if (!record || record.job.status !== 'queued') return false;
    const now = new Date();
    const patch: Partial<VoiceJob> = {
      status: 'failed',
      error: input.error,
      completedAt: now,
      updatedAt: now,
    };
    const settlement = await creditSettlement(db, input.jobId, applyPatch(record.job, patch));
    const update = jobUpdate(record, settlement ? { ...patch, ...settlement.patch } : patch);
    const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      {
        Update: {
          TableName: db.tableName,
          Key: { id: input.jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(record, '#status = :queued'),
          ExpressionAttributeNames: { ...update.names, '#status': 'status' },
          ExpressionAttributeValues: { ...update.values, ':queued': 'queued' },
        },
      },
    ];
    if (record.job.webSessionId) {
      const releaseLimit = await releaseJobLimit(db, record.job.webSessionId, input.jobId);
      if (releaseLimit) transactItems.push(releaseLimit);
    }
    if (settlement) transactItems.push(...settlement.items);
    try {
      await db.client.send(new TransactWriteCommand({ TransactItems: transactItems }));
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

export async function applyEvent(
  db: DynamoJobDb,
  event: JobEvent
): Promise<EventApplication> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, event.jobId);
    if (!record) return { outcome: 'not-found' };
    const transition = eventTransition(record.job, event);
    if (!transition) {
      let reason: EventApplication['reason'];
      if (isTerminalStatus(record.job.status)) reason = 'terminal';
      else if (record.job.executionName !== event.executionName)
        reason = 'execution-mismatch';
      else reason = 'stale';
      return { outcome: 'ignored', reason, job: record.job };
    }

    const slot = transition.releaseSlot
      ? await getSlot(db, event.jobId)
      : undefined;
    // `completed` charges the reported duration, `failed` refunds (#115).
    const settlement = transition.releaseSlot
      ? await creditSettlement(
          db,
          event.jobId,
          applyPatch(record.job, transition.patch)
        )
      : null;
    const patch = settlement
      ? { ...transition.patch, ...settlement.patch }
      : transition.patch;
    const update = jobUpdate(record, patch);
    const transactItems: NonNullable<
      TransactWriteCommandInput['TransactItems']
    > = [
      {
        Update: {
          TableName: db.tableName,
          Key: { id: event.jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(record),
          ExpressionAttributeNames: update.names,
          ExpressionAttributeValues: update.values,
        },
      },
    ];
    if (slot) {
      transactItems.push(slotDelete(db, slot, event.executionName));
      transactItems.push(counterRelease(db, slot));
    }
    if (transition.releaseSlot && record.job.webSessionId) {
      const releaseLimit = await releaseJobLimit(
        db,
        record.job.webSessionId,
        event.jobId
      );
      if (releaseLimit) transactItems.push(releaseLimit);
    }
    if (settlement) transactItems.push(...settlement.items);
    try {
      await db.client.send(
        new TransactWriteCommand({ TransactItems: transactItems })
      );
      return {
        outcome: 'applied',
        job: applyPatch(record.job, patch),
      };
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  // Do not report contention as a stale event: that would silently drop a
  // valid worker update. The caller can retry.
  throw new Error(
    `DynamoDB contention applying event ${event.seq} to job ${event.jobId}`
  );
}
