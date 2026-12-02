import { Logger } from '@nestjs/common';
import { jobEventValidationErrors, JobEvent, validateJobEvent } from './job-event';
import { DispatchResult } from './job-dispatcher.service';
import { EventApplication } from './job-store';
import { SweepSummary } from './job-sweep.service';

/**
 * AWS entry points for the job pipeline (#75). On AWS the API runs on Lambda
 * (#78) and SQS event source mappings and EventBridge Scheduler invoke it
 * directly, instead of pushing to the HTTP /internal routes as Pub/Sub and
 * Cloud Scheduler do on GCP. Nothing here is reachable from the internet.
 *
 * The event source mappings must enable ReportBatchItemFailures, so a failed
 * record is redelivered after the queue's visibility timeout without
 * redelivering the rest of the batch.
 */

/** The fields of a Lambda SQS record this module reads. */
export interface SqsRecord {
  messageId: string;
  body: string;
  eventSource?: string;
  eventSourceARN?: string;
}

export interface SqsEvent {
  Records: SqsRecord[];
}

export interface SqsBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
}

/** Input the sweep schedule sends (EventBridge Scheduler target input). */
export const SWEEP_EVENT = { task: 'sweep' } as const;

export interface QueueEventTargets {
  dispatch(jobId: string): Promise<DispatchResult>;
  handleEvent(event: JobEvent): Promise<EventApplication>;
  sweep(): Promise<SweepSummary>;
}

const JOB_ID = /^[a-f0-9]{32}$/;

/** `{ jobId }` from a clone-jobs message, or null when it is not one. */
export function cloneJobIdFrom(payload: Record<string, unknown> | null): string | null {
  const jobId = payload?.['jobId'];
  return typeof jobId === 'string' && JOB_ID.test(jobId) ? jobId : null;
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class QueueEventHandler {
  private readonly logger = new Logger(QueueEventHandler.name);

  constructor(private readonly targets: QueueEventTargets) {}

  /** Routes one Lambda invocation: an SQS batch or the sweep schedule. */
  async handle(event: unknown): Promise<SqsBatchResponse | SweepSummary> {
    if (isSqsEvent(event)) {
      // The job-events queue is the only FIFO queue (its name ends in .fifo).
      const fifo = event.Records[0]?.eventSourceARN?.endsWith('.fifo') ?? false;
      return fifo ? this.jobEvents(event.Records) : this.cloneJobs(event.Records);
    }
    if (isSweepEvent(event)) {
      return this.targets.sweep();
    }
    throw new Error('Unsupported Lambda event for the job pipeline');
  }

  /**
   * Standard clone-jobs queue. A job at the concurrency cap, or whose launch
   * failed, is reported as a batch item failure: SQS makes it visible again
   * after the visibility timeout, which is the retry delay. Malformed or
   * unknown jobs are acknowledged so they don't loop into the DLQ.
   */
  async cloneJobs(records: SqsRecord[]): Promise<SqsBatchResponse> {
    const failures: string[] = [];
    for (const record of records) {
      const jobId = cloneJobIdFrom(parseJsonObject(record.body));
      if (!jobId) {
        this.logger.warn(`Ignoring clone-jobs message ${record.messageId} with an invalid jobId`);
        continue;
      }
      let result: DispatchResult;
      try {
        result = await this.targets.dispatch(jobId);
      } catch (error) {
        this.logger.error(`Dispatch of ${jobId} threw: ${errorMessage(error)}`);
        failures.push(record.messageId);
        continue;
      }
      if (result === 'at-cap' || result === 'launch-failed') {
        failures.push(record.messageId);
      } else if (result === 'not-found') {
        this.logger.warn(`Ignoring clone-jobs message for unknown job ${jobId}`);
      }
    }
    return batchResponse(failures);
  }

  /**
   * FIFO job-events queue, grouped by jobId. Records arrive in order per job;
   * once one fails, it and every later record in the batch are reported, so a
   * job's events are never applied out of order. The store's per-execution
   * seq check still drops duplicates and late events.
   */
  async jobEvents(records: SqsRecord[]): Promise<SqsBatchResponse> {
    for (const [index, record] of records.entries()) {
      const payload = parseJsonObject(record.body);
      if (!validateJobEvent(payload)) {
        this.logger.warn(
          `Ignoring invalid job event ${record.messageId}: ${jobEventValidationErrors(payload).join('; ')}`
        );
        continue;
      }
      try {
        await this.targets.handleEvent(payload as JobEvent);
      } catch (error) {
        this.logger.error(`Applying job event ${record.messageId} failed: ${errorMessage(error)}`);
        return batchResponse(records.slice(index).map((rest) => rest.messageId));
      }
    }
    return batchResponse([]);
  }
}

export function isSqsEvent(event: unknown): event is SqsEvent {
  const records = (event as { Records?: unknown } | null)?.Records;
  return (
    Array.isArray(records) &&
    records.length > 0 &&
    records.every(
      (record) =>
        (record as SqsRecord)?.eventSource === 'aws:sqs' &&
        typeof (record as SqsRecord).messageId === 'string' &&
        typeof (record as SqsRecord).body === 'string'
    )
  );
}

export function isSweepEvent(event: unknown): boolean {
  return (event as { task?: unknown } | null)?.task === SWEEP_EVENT.task;
}

function batchResponse(messageIds: string[]): SqsBatchResponse {
  return { batchItemFailures: messageIds.map((itemIdentifier) => ({ itemIdentifier })) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
