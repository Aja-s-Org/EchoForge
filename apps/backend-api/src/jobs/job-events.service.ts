import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobEvent } from './job-event.js';
import { EventApplication, JobStore, VoiceJob } from './job-store.js';
import { JOB_STORE } from './job-store.factory.js';

export interface JobEventHandler {
  handle(event: JobEvent): Promise<EventApplication>;
}

export const JOB_EVENT_HANDLER = Symbol('JOB_EVENT_HANDLER');

/** Runs once for each job an event moved to `failed` (#132). */
export type JobFailedListener = (job: VoiceJob) => Promise<void>;

/** Runs once for each job an event moved to `completed` or `failed` (#120). */
export type JobFinishedListener = (job: VoiceJob) => Promise<void>;

/**
 * The API owns job state from worker events. Using the injected store keeps a
 * local/in-memory pipeline on exactly the same code path as AWS.
 *
 * Any failure fails the whole job at once (#132): when an event (from any
 * part) moves a job to `failed`, the store write frees the slot and refunds
 * the credits, and the listeners run before `handle` returns, so a Lambda
 * invocation does not freeze half done. JobFailureCleanup's hook is the
 * failed listener: it cleans up at once where there is no jobs table stream,
 * and does nothing on AWS, where the stream triggers cleanup.
 *
 * CloneNotifier's hook (#120) is the finished listener, for `completed` and
 * `failed` alike, and works the same way: it emails at once without a
 * stream and does nothing on AWS. Failed listeners run first.
 */
@Injectable()
export class JobEventsService implements JobEventHandler {
  private readonly logger = new Logger(JobEventsService.name);
  private readonly failedListeners: JobFailedListener[] = [];
  private readonly finishedListeners: JobFinishedListener[] = [];

  constructor(@Inject(JOB_STORE) private readonly store: JobStore) {}

  /**
   * Register work to run after an event fails a job. JobFailureCleanup
   * registers its hook; it can't be injected here because the local launcher
   * it uses depends on this handler.
   */
  onJobFailed(listener: JobFailedListener): void {
    this.failedListeners.push(listener);
  }

  /** Register work to run after an event completes or fails a job (#120). */
  onJobFinished(listener: JobFinishedListener): void {
    this.finishedListeners.push(listener);
  }

  async handle(event: JobEvent): Promise<EventApplication> {
    const result = await this.store.applyEvent(event);
    if (result.outcome === 'ignored') {
      this.logger.debug(
        `Ignored ${event.type} event for job ${event.jobId} seq=${event.seq}: ${result.reason}`
      );
    }
    if (result.outcome !== 'applied' || !result.job) return result;
    const job = result.job;
    if (job.status === 'failed') {
      this.logger.warn(
        `Job ${job.id} failed${event.part !== undefined ? ` in part ${event.part}` : ''}`
      );
      await this.runListeners(this.failedListeners, job, 'Cleanup after job');
    }
    if (job.status === 'completed' || job.status === 'failed') {
      await this.runListeners(this.finishedListeners, job, 'The email for job');
    }
    return result;
  }

  private async runListeners(
    listeners: Array<(job: VoiceJob) => Promise<void>>,
    job: VoiceJob,
    what: string
  ): Promise<void> {
    for (const listener of listeners) {
      try {
        await listener(job);
      } catch (error) {
        this.logger.error(
          `${what} ${job.id} ${job.status} did not finish: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
  }
}
