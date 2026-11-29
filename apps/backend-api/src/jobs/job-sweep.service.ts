import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobQueueService } from './job-queue.service';
import { JOB_STORE } from './job-store.factory';
import { JobStore } from './job-store';

export interface SweepSummary {
  failedStaleRunning: number;
  requeuedExpired: number;
  republishedQueued: number;
  freedTerminalSlots: number;
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 3 * 60 * 1000;
// Pub/Sub already redelivers waiting clone messages with up to 10 minutes of
// backoff. Republishing more often would add redundant copies at the cap.
const DEFAULT_REPUBLISH_AFTER_MS = 30 * 60 * 1000;

@Injectable()
export class JobSweepService {
  private readonly logger = new Logger(JobSweepService.name);

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    private readonly queue: JobQueueService
  ) {}

  async run(): Promise<SweepSummary> {
    const now = new Date();
    const candidates = await this.store.findSweepCandidates({
      heartbeatBefore: new Date(now.getTime() - this.heartbeatTimeoutMs),
      leaseBefore: now,
      queuedBefore: new Date(now.getTime() - this.republishAfterMs),
    });

    let failedStaleRunning = 0;
    for (const job of candidates.staleRunning) {
      if (
        await this.store.failStaleRunning({
          jobId: job.id,
          heartbeatBefore: new Date(now.getTime() - this.heartbeatTimeoutMs),
          error: 'Job heartbeat timed out',
          now,
        })
      ) {
        failedStaleRunning += 1;
      }
    }

    let requeuedExpired = 0;
    for (const job of candidates.expiredDispatched) {
      if (
        await this.store.requeueExpiredDispatch({
          jobId: job.id,
          leaseBefore: now,
          now,
        })
      ) {
        requeuedExpired += 1;
        await this.queue.publishJob(job.id);
      }
    }

    let republishedQueued = 0;
    for (const job of candidates.staleQueued) {
      if (await this.queue.publishJob(job.id)) republishedQueued += 1;
    }

    const freedTerminalSlots = await this.store.releaseTerminalSlots();
    this.logger.log(
      `Sweep: failed=${failedStaleRunning}, requeued=${requeuedExpired}, ` +
        `republished=${republishedQueued}, freedSlots=${freedTerminalSlots}`
    );

    return {
      failedStaleRunning,
      requeuedExpired,
      republishedQueued,
      freedTerminalSlots,
    };
  }

  private get heartbeatTimeoutMs(): number {
    return positiveEnv(
      'VOICE_JOB_HEARTBEAT_TIMEOUT_MS',
      DEFAULT_HEARTBEAT_TIMEOUT_MS
    );
  }

  private get republishAfterMs(): number {
    return positiveEnv(
      'VOICE_JOB_REPUBLISH_AFTER_MS',
      DEFAULT_REPUBLISH_AFTER_MS
    );
  }
}

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
