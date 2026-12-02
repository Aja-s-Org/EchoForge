import { Logger } from '@nestjs/common';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { CloneJobQueue } from './job-queue';

/** The part of SQSClient this queue uses, so tests can pass a fake. */
export interface SqsSender {
  send(command: SendMessageCommand): Promise<unknown>;
}

/**
 * AWS counterpart of PubSubCloneJobQueue (#75): sends `{ jobId }` to the
 * standard `clone-jobs` queue. The SDK retries throttling and network errors
 * itself (`maxAttempts`), so one call is one publish attempt from our side.
 */
export class SqsCloneJobQueue implements CloneJobQueue {
  private readonly logger = new Logger(SqsCloneJobQueue.name);

  constructor(
    private readonly client: SqsSender = new SQSClient({ maxAttempts: 3 }),
    private readonly queueUrl: string | undefined = process.env['CLONE_JOBS_QUEUE_URL']?.trim() ||
      undefined
  ) {}

  async publish(jobId: string): Promise<boolean> {
    if (!this.queueUrl) {
      this.logger.error('Clone job queue is not configured (CLONE_JOBS_QUEUE_URL)');
      return false;
    }
    try {
      await this.client.send(
        new SendMessageCommand({
          QueueUrl: this.queueUrl,
          MessageBody: JSON.stringify({ jobId }),
        })
      );
      return true;
    } catch (error) {
      // The job stays queued and unpublished; the sweep republishes it.
      this.logger.warn(`Clone job publish failed: ${errorName(error)}`);
      return false;
    }
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
