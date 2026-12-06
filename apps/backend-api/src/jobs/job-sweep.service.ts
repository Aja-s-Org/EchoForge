import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { JobQueueService } from './job-queue.service';
import { JOB_STORE } from './job-store.factory';
import { JobStore, VoiceJob } from './job-store';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';

export interface SweepSummary {
  failedStaleRunning: number;
  requeuedExpired: number;
  republishedQueued: number;
  freedTerminalSlots: number;
  gpuFallbacks: number;
  /** Credit holds settled after the fact (#115). */
  settledCredits: number;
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
    private readonly queue: JobQueueService,
    @Optional()
    @Inject(VOICE_JOB_LAUNCHER)
    private readonly launcher?: VoiceJobLauncher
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
        await this.stopTasks(job);
      }
    }

    let requeuedExpired = 0;
    let gpuFallbacks = 0;
    for (const job of candidates.expiredDispatched) {
      const gpuState =
        job.backend === 'gpu' && this.launcher?.gpuTaskState
          ? await this.launcher.gpuTaskState(job)
          : undefined;
      if (gpuState === 'unavailable') continue;
      const gpuTaskAgeMs = job.dispatchedAt
        ? now.getTime() - job.dispatchedAt.getTime()
        : Number.POSITIVE_INFINITY;
      if (
        (gpuState === 'pending' || gpuState === 'running') &&
        gpuTaskAgeMs < this.gpuScaleupTimeoutMs
      ) {
        continue;
      }

      if (
        await this.store.requeueExpiredDispatch({
          jobId: job.id,
          leaseBefore: now,
          now,
        })
      ) {
        requeuedExpired += 1;
        await this.stopTasks(job);
        if (job.backend === 'gpu' && this.launcher?.gpuTaskState) {
          const current = await this.store.get(job.id);
          const reason =
            gpuState === 'pending'
              ? 'GPU task exceeded the scale-up timeout'
              : gpuState === 'running'
                ? 'GPU task did not claim the job before the scale-up timeout'
              : gpuState === 'stopped'
                ? 'GPU task stopped before it could claim the job'
                : 'GPU task was not found before the claim';
          if (current && (await this.fallbackGpuJob(current, reason))) {
            gpuFallbacks += 1;
          }
        }
        await this.queue.publishJob(job.id);
      }
    }

    let republishedQueued = 0;
    for (const job of candidates.staleQueued) {
      if (await this.queue.publishJob(job.id)) republishedQueued += 1;
    }

    const freedTerminalSlots = await this.store.releaseTerminalSlots();
    // Credits (#115) of jobs the worker finished by writing the store
    // directly (its publish failed), or of jobs that no longer exist.
    const settledCredits = await this.store.settleTerminalCredits();
    this.logger.log(
      `Sweep: failed=${failedStaleRunning}, requeued=${requeuedExpired}, ` +
        `republished=${republishedQueued}, gpuFallbacks=${gpuFallbacks}, ` +
        `freedSlots=${freedTerminalSlots}, settledCredits=${settledCredits}`
    );

    return {
      failedStaleRunning,
      requeuedExpired,
      republishedQueued,
      freedTerminalSlots,
      gpuFallbacks,
      settledCredits,
    };
  }

  private get gpuScaleupTimeoutMs(): number {
    return positiveEnv('VOICE_GPU_SCALEUP_TIMEOUT_SECONDS', 600) * 1000;
  }

  private async fallbackGpuJob(job: VoiceJob, reason: string): Promise<boolean> {
    const config = job.metadata?.['gpuFallback'];
    if (typeof config !== 'object' || config === null || Array.isArray(config)) {
      this.logger.error(`GPU fallback is unavailable for job ${job.id}`);
      return false;
    }
    const fallback = config as Record<string, unknown>;
    const estimatedTime = fallback['estimatedTime'];
    if (typeof estimatedTime !== 'number' || !Number.isFinite(estimatedTime)) {
      this.logger.error(`GPU fallback estimate is missing for job ${job.id}`);
      return false;
    }
    const partTexts = Array.isArray(fallback['partTexts'])
      ? fallback['partTexts'].filter((item): item is string => typeof item === 'string')
      : undefined;
    const rerouted = await this.store.rerouteQueuedJob({
      jobId: job.id,
      estimatedTime,
      ...(partTexts ? { partTexts } : {}),
      reason: `GPU capacity fallback: ${reason}`,
    });
    if (rerouted) {
      this.logger.warn(`Falling back GPU job ${job.id} to CPU: ${reason}`);
    }
    return rerouted;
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

  private async stopTasks(job: VoiceJob): Promise<void> {
    if (!this.launcher?.stopTasks) return;
    try {
      await this.launcher.stopTasks(job);
    } catch (error) {
      this.logger.error(
        `Could not stop stale ECS tasks for ${job.id}: ${errorMessage(error)}`
      );
    }
  }
}

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
