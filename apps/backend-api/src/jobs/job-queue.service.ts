import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLONE_JOB_QUEUE, CloneJobQueue } from './job-queue.js';
import { JOB_STORE } from './job-store.factory.js';
import { JobStore } from './job-store.js';

@Injectable()
export class JobQueueService {
  private readonly logger = new Logger(JobQueueService.name);

  constructor(
    @Inject(CLONE_JOB_QUEUE) private readonly queue: CloneJobQueue,
    @Inject(JOB_STORE) private readonly store: JobStore
  ) {}

  /**
   * Publishing failure is not a client error: the job stays queued with no
   * `lastQueuedPublishAt`, so the sweep republishes it.
   */
  async publishJob(jobId: string): Promise<boolean> {
    try {
      if (!(await this.queue.publish(jobId))) {
        this.logger.warn(`Clone job ${jobId} was not published; leaving it for the sweep`);
        return false;
      }
      await this.store.markQueuedPublished({ jobId, publishedAt: new Date() });
      return true;
    } catch (error) {
      this.logger.error(`Could not publish clone job ${jobId}: ${errorMessage(error)}`);
      return false;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
