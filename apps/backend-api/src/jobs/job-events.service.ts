import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobEvent } from './job-event';
import { EventApplication, JobStore, VoiceJob } from './job-store';
import { JOB_STORE } from './job-store.factory';

export interface JobEventHandler {
  handle(event: JobEvent): Promise<EventApplication>;
}

export const JOB_EVENT_HANDLER = Symbol('JOB_EVENT_HANDLER');

/** Runs once for each job an event moved to `failed` (#132). */
export type JobFailedListener = (job: VoiceJob) => Promise<void>;

/**
 * The API owns job state from worker events. Using the injected store keeps a
 * local/in-memory pipeline on exactly the same code path as GCP.
 *
 * Any failure fails the whole job at once (#132): when an event (from any
 * part) moves a job to `failed`, the listeners stop the job's other tasks and
 * delete its files before `handle` returns, so a Lambda invocation does not
 * freeze with the cleanup half done. The store write itself has already
 * freed the slot and refunded the credits.
 */
@Injectable()
export class JobEventsService implements JobEventHandler {
  private readonly logger = new Logger(JobEventsService.name);
  private readonly failedListeners: JobFailedListener[] = [];

  constructor(@Inject(JOB_STORE) private readonly store: JobStore) {}

  /**
   * Register work to run after an event fails a job. JobFailureCleanup
   * registers itself; it can't be injected here because the local launcher
   * it uses depends on this handler.
   */
  onJobFailed(listener: JobFailedListener): void {
    this.failedListeners.push(listener);
  }

  async handle(event: JobEvent): Promise<EventApplication> {
    const result = await this.store.applyEvent(event);
    if (result.outcome === 'ignored') {
      this.logger.debug(
        `Ignored ${event.type} event for job ${event.jobId} seq=${event.seq}: ${result.reason}`
      );
    }
    if (result.outcome === 'applied' && result.job?.status === 'failed') {
      const job = result.job;
      this.logger.warn(
        `Job ${job.id} failed${event.part !== undefined ? ` in part ${event.part}` : ''}; ` +
          'stopping its tasks and deleting its files'
      );
      for (const listener of this.failedListeners) {
        try {
          await listener(job);
        } catch (error) {
          this.logger.error(
            `Cleanup after job ${job.id} failed did not finish: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    }
    return result;
  }
}
