import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobEvent } from './job-event';
import { EventApplication, JobStore } from './job-store';
import { JOB_STORE } from './job-store.factory';

export interface JobEventHandler {
  handle(event: JobEvent): Promise<EventApplication>;
}

export const JOB_EVENT_HANDLER = Symbol('JOB_EVENT_HANDLER');

/**
 * The API owns job state from worker events. Using the injected store keeps a
 * local/in-memory pipeline on exactly the same code path as GCP.
 */
@Injectable()
export class JobEventsService implements JobEventHandler {
  private readonly logger = new Logger(JobEventsService.name);

  constructor(@Inject(JOB_STORE) private readonly store: JobStore) {}

  async handle(event: JobEvent): Promise<EventApplication> {
    const result = await this.store.applyEvent(event);
    if (result.outcome === 'ignored') {
      this.logger.debug(
        `Ignored ${event.type} event for job ${event.jobId} seq=${event.seq}: ${result.reason}`
      );
    }
    return result;
  }
}
