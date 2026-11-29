import { Injectable, Logger } from '@nestjs/common';
import { GoogleApiClient } from './google-api-client';

export interface CloneJobQueue {
  /** True only when the broker accepted the message. */
  publish(jobId: string): Promise<boolean>;
}

/** Local queues can deliver published IDs straight to the dispatcher. */
export interface SubscribableCloneJobQueue extends CloneJobQueue {
  subscribe(handler: (jobId: string) => Promise<unknown>): void;
}

export const CLONE_JOB_QUEUE = Symbol('CLONE_JOB_QUEUE');

/** Local/test queue. `failuresRemaining` simulates a dropped publish. */
export class InMemoryCloneJobQueue implements SubscribableCloneJobQueue {
  readonly published: string[] = [];
  readonly errors: unknown[] = [];
  failuresRemaining = 0;

  private readonly subscribers: Array<(jobId: string) => Promise<unknown>> = [];

  subscribe(handler: (jobId: string) => Promise<unknown>): void {
    this.subscribers.push(handler);
  }

  async publish(jobId: string): Promise<boolean> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      return false;
    }
    this.published.push(jobId);
    // Delivery is asynchronous so submission still returns immediately.
    for (const subscriber of this.subscribers) {
      void Promise.resolve()
        .then(() => subscriber(jobId))
        .catch((error) => this.errors.push(error));
    }
    return true;
  }
}

/** Pub/Sub REST publisher, so no extra client library is needed in the image. */
@Injectable()
export class PubSubCloneJobQueue implements CloneJobQueue {
  private readonly logger = new Logger(PubSubCloneJobQueue.name);

  /** One initial attempt plus a couple of retries. */
  maxAttempts = 3;

  constructor(private readonly api: GoogleApiClient) {}

  async publish(jobId: string): Promise<boolean> {
    const project = this.project;
    const topic = this.topic;
    if (!project || !topic) {
      this.logger.error('Clone job queue is not configured (GCP_PROJECT_ID / CLONE_JOBS_TOPIC)');
      return false;
    }

    const url = `https://pubsub.googleapis.com/v1/projects/${encodeURIComponent(project)}/topics/${encodeURIComponent(topic)}:publish`;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        await this.api.request({
          url,
          method: 'POST',
          data: {
            messages: [{ data: Buffer.from(JSON.stringify({ jobId })).toString('base64') }],
          },
        });
        return true;
      } catch (error) {
        this.logger.warn(
          `Clone job publish attempt ${attempt}/${this.maxAttempts} failed: ${errorMessage(error)}`
        );
        if (attempt < this.maxAttempts) {
          await this.sleep(100 * 2 ** (attempt - 1));
        }
      }
    }
    return false;
  }

  private get project(): string | undefined {
    return (
      process.env['GCP_PROJECT_ID']?.trim() ||
      process.env['GOOGLE_CLOUD_PROJECT']?.trim() ||
      undefined
    );
  }

  private get topic(): string | undefined {
    return process.env['CLONE_JOBS_TOPIC']?.trim() || undefined;
  }

  /** Overridable in tests. */
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
