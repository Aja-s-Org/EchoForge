import { Logger } from '@nestjs/common';
import { JobCleanupResult, JobCleanupOptions } from './job-failure-cleanup';
import { VoiceJob } from './job-store';

/**
 * Event-driven failure cleanup on AWS (#132). A DynamoDB Stream on the jobs
 * table (NEW_AND_OLD_IMAGES) feeds the API Lambda through an event source
 * mapping whose filter passes only MODIFY records that move a job item's
 * `status` to `failed`. Every route to `failed` writes the jobs table (the
 * event handler, the sweep, a worker's own fallback write), so every failure
 * arrives here exactly once, plus retries, and is cleaned up the same way.
 *
 * The filter lives in infrastructure/aws/lambda.tf; the same test is repeated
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

export function isDynamoDbStreamEvent(event: unknown): event is DynamoDbStreamEvent {
  const records = (event as { Records?: unknown } | null)?.Records;
  return (
    Array.isArray(records) &&
    records.length > 0 &&
    records.every((record) => (record as DynamoDbStreamRecord)?.eventSource === 'aws:dynamodb')
  );
}

/**
 * The id of the job this record moved to `failed`, or null for anything else:
 * an insert, a removal, a write that was already `failed`, or the table's
 * internal items (slots, counters, credit holds), whose ids start with `__`.
 */
export function failedJobIdFrom(record: DynamoDbStreamRecord): string | null {
  if (record.eventName !== 'MODIFY') return null;
  const data = record.dynamodb;
  if (data?.NewImage?.['status']?.S !== 'failed') return null;
  if (data.OldImage?.['status']?.S === 'failed') return null;
  const id = data.Keys?.['id']?.S ?? data.NewImage['id']?.S;
  if (!id || id.startsWith('__')) return null;
  return id;
}

export class JobFailureStreamHandler {
  private readonly logger = new Logger(JobFailureStreamHandler.name);

  constructor(private readonly cleanup: JobFailureStreamTarget) {}

  /**
   * Clean up after every failed job in the batch. The job is re-read (the
   * stream image is only used for its key) and the slot freed if a worker's
   * own write left one. A record whose cleanup is worth retrying (the job
   * could not be read, a task could not be stopped) is reported by sequence
   * number: Lambda then retries from it, so every record after it is
   * processed again too, which cleanup's idempotence makes harmless.
   */
  async handle(event: DynamoDbStreamEvent): Promise<StreamBatchResponse> {
    for (const record of event.Records) {
      const jobId = failedJobIdFrom(record);
      if (!jobId) continue;
      let result: JobCleanupResult;
      try {
        result = await this.cleanup.afterFailure(jobId, { freeSlot: true });
      } catch (error) {
        this.logger.error(
          `Cleanup after job ${jobId} failed threw: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        result = { retry: true };
      }
      const sequenceNumber = record.dynamodb?.SequenceNumber;
      if (result.retry && sequenceNumber) {
        this.logger.warn(`Cleanup after job ${jobId} failed is incomplete; asking for a retry`);
        return { batchItemFailures: [{ itemIdentifier: sequenceNumber }] };
      }
    }
    return { batchItemFailures: [] };
  }
}
