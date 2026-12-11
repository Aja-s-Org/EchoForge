import { Logger } from '@nestjs/common';
import { JobCleanupResult, JobCleanupOptions } from './job-failure-cleanup.js';
import { VoiceJob } from './job-store.js';

/**
 * Event-driven work when a job finishes on AWS (#132, #120). A DynamoDB
 * Stream on the jobs table (NEW_AND_OLD_IMAGES) feeds the API Lambda through
 * an event source mapping whose filters pass only MODIFY records that move a
 * job item's `status` into `failed`, or into `completed` on a job with an
 * owner. Every route to a terminal state writes the jobs table (the event
 * handler, the sweep, a worker's own fallback write), so every one arrives
 * here, plus retries.
 *
 * - `failed`: failure cleanup (stop tasks, delete files, free the slot),
 *   then the "clone finished" email.
 * - `completed`: the email only.
 *
 * The filters live in infrastructure/aws/lambda.tf; the same test is repeated
 * here so a misconfigured mapping can never stop a healthy job's tasks.
 */

/** The fields of a Lambda DynamoDB Streams record this module reads. */
export interface DynamoDbStreamRecord {
  eventSource?: string;
  eventName?: string;
  dynamodb?: {
    SequenceNumber?: string;
    Keys?: Record<string, AttributeValue>;
    NewImage?: Record<string, AttributeValue>;
    OldImage?: Record<string, AttributeValue>;
  };
}

/** The attribute value shapes read here (strings only). */
interface AttributeValue {
  S?: string;
}

export interface DynamoDbStreamEvent {
  Records: DynamoDbStreamRecord[];
}

export interface StreamBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
}

export interface JobFailureStreamTarget {
  afterFailure(target: VoiceJob | string, options?: JobCleanupOptions): Promise<JobCleanupResult>;
}

/** CloneNotifier, or anything that emails the owner of a finished job. */
export interface JobFinishedStreamTarget {
  notify(jobId: string): Promise<{ retry: boolean }>;
}

export type TerminalStatus = 'completed' | 'failed';

export interface TerminalTransition {
  jobId: string;
  status: TerminalStatus;
}

export function isDynamoDbStreamEvent(event: unknown): event is DynamoDbStreamEvent {
  const records = (event as { Records?: unknown } | null)?.Records;
  return (
    Array.isArray(records) &&
    records.length > 0 &&
    records.every((record) => (record as DynamoDbStreamRecord)?.eventSource === 'aws:dynamodb')
  );
}

/**
 * The job and status this record moved into `completed` or `failed`, or null
 * for anything else: an insert, a removal, a write to a job that was already
 * in that state (the notification claim, a credit settlement), or the
 * table's internal items (slots, counters, credit holds), whose ids start
 * with `__`.
 */
export function terminalTransitionFrom(record: DynamoDbStreamRecord): TerminalTransition | null {
  if (record.eventName !== 'MODIFY') return null;
  const data = record.dynamodb;
  const status = data?.NewImage?.['status']?.S;
  if (status !== 'completed' && status !== 'failed') return null;
  if (data?.OldImage?.['status']?.S === status) return null;
  const id = data?.Keys?.['id']?.S ?? data?.NewImage?.['id']?.S;
  if (!id || id.startsWith('__')) return null;
  return { jobId: id, status };
}

/** The id of the job this record moved to `failed`, or null. */
export function failedJobIdFrom(record: DynamoDbStreamRecord): string | null {
  const transition = terminalTransitionFrom(record);
  return transition?.status === 'failed' ? transition.jobId : null;
}

export class JobTerminalStreamHandler {
  private readonly logger = new Logger(JobTerminalStreamHandler.name);

  constructor(
    private readonly cleanup: JobFailureStreamTarget,
    private readonly notifier?: JobFinishedStreamTarget
  ) {}

  /**
   * Handle every finished job in the batch. Cleanup re-reads the job (the
   * stream image is only used for its key) and frees the slot if a worker's
   * own write left one; the notifier re-reads it too.
   *
   * Every record is handled, even after one that needs a retry, so a record
   * stuck asking for one (an email that keeps failing, say) can never keep
   * the failed jobs after it from being cleaned up before Lambda gives up on
   * the batch. Only the lowest sequence number worth a retry (the job could
   * not be read, a task could not be stopped, a slot could not be freed, an
   * email could not be sent for a transient reason) is reported: Lambda
   * retries from it, so every record after it is processed again too.
   * Cleanup is idempotent (stopping a stopped task, deleting a deleted file
   * and freeing a free slot do nothing) and the email claim on the job sends
   * each email at most once, so that is harmless.
   *
   * Within a failed record, cleanup always runs first and on its own: its
   * result asks for a retry whatever the email does, and an email problem
   * (a retry or a throw) can neither skip nor undo it.
   */
  async handle(event: DynamoDbStreamEvent): Promise<StreamBatchResponse> {
    let lowest: string | undefined;
    for (const record of event.Records) {
      const transition = terminalTransitionFrom(record);
      if (!transition) continue;
      const { jobId, status } = transition;
      const cleanupRetry = status === 'failed' ? (await this.cleanUp(jobId)).retry : false;
      const notifyRetry = this.notifier
        ? await this.notify(this.notifier, jobId, status)
        : false;
      const sequenceNumber = record.dynamodb?.SequenceNumber;
      if ((cleanupRetry || notifyRetry) && sequenceNumber) {
        this.logger.warn(
          `Handling job ${jobId} ${status} is incomplete (` +
            [cleanupRetry ? 'cleanup' : '', notifyRetry ? 'email' : ''].filter(Boolean).join(', ') +
            '); asking for a retry'
        );
        if (lowest === undefined || compareSequenceNumbers(sequenceNumber, lowest) < 0) {
          lowest = sequenceNumber;
        }
      }
    }
    return { batchItemFailures: lowest === undefined ? [] : [{ itemIdentifier: lowest }] };
  }

  private async cleanUp(jobId: string): Promise<JobCleanupResult> {
    try {
      return await this.cleanup.afterFailure(jobId, { freeSlot: true });
    } catch (error) {
      this.logger.error(`Cleanup after job ${jobId} failed threw: ${errorMessage(error)}`);
      return { retry: true };
    }
  }

  private async notify(
    notifier: JobFinishedStreamTarget,
    jobId: string,
    status: TerminalStatus
  ): Promise<boolean> {
    try {
      return (await notifier.notify(jobId)).retry;
    } catch (error) {
      this.logger.error(`The email for job ${jobId} ${status} threw: ${errorMessage(error)}`);
      return true;
    }
  }
}

/**
 * Orders DynamoDB Streams sequence numbers, which are decimal strings too
 * long for a JavaScript number. Falls back to string order for anything else.
 */
export function compareSequenceNumbers(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
