import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { JobQueueService } from './job-queue.service';
import { JOB_STORE } from './job-store.factory';
import { isGpuOnly } from './gpu-fallback';
import { JobStore, VoiceJob } from './job-store';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';
import { JobFailureCleanup, JobFailureHook } from './job-failure-cleanup';
import { CloneFinishedHook, CloneNotifier } from '../notifications/clone-notifier';
import {
  DEFAULT_HARD_LIMIT_FACTOR,
  DEFAULT_HARD_LIMIT_MARGIN_MS,
  DEFAULT_MAX_RUNTIME_MS,
  StuckJobLimits,
  partHeartbeatTimeout,
  stuckJob,
} from './job-health';

export interface SweepSummary {
  failedStaleRunning: number;
  /**
   * Running jobs failed by the #132 checks: a part that stopped heartbeating
   * or never claimed, or a job past its hard upper limit.
   */
  failedStaleParts: number;
  failedUnclaimedParts: number;
  failedOverLimit: number;
  requeuedExpired: number;
  republishedQueued: number;
  freedTerminalSlots: number;
  gpuFallbacks: number;
  /** Credit holds settled after the fact (#115). */
  settledCredits: number;
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 3 * 60 * 1000;
// SQS already redelivers waiting clone messages with backoff. Republishing
// more often would add redundant copies at the cap.
const DEFAULT_REPUBLISH_AFTER_MS = 30 * 60 * 1000;

@Injectable()
export class JobSweepService {
  private readonly logger = new Logger(JobSweepService.name);
  /**
   * After the sweep fails a job (#132): cleans up at once where there is no
   * jobs table stream, and does nothing on AWS, where the stream does it.
   */
  private readonly failureHook: JobFailureHook;
  /**
   * After the sweep fails a job (#120): emails the owner of a long clone at
   * once where there is no jobs table stream, and does nothing on AWS.
   */
  private readonly finishedHook: CloneFinishedHook | undefined;
  private partTimeoutWarning: string | undefined;

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    private readonly queue: JobQueueService,
    @Optional()
    @Inject(VOICE_JOB_LAUNCHER)
    private readonly launcher?: VoiceJobLauncher,
    @Optional() cleanup?: JobFailureCleanup,
    @Optional() notifier?: CloneNotifier
  ) {
    this.failureHook = (cleanup ?? new JobFailureCleanup(launcher)).hook;
    this.finishedHook = notifier?.hook;
    // Warn at start-up about a part heartbeat timeout under 2.5 worker beats.
    this.warnAboutPartTimeout();
  }

  async run(): Promise<SweepSummary> {
    const now = new Date();
    const candidates = await this.store.findSweepCandidates({
      heartbeatBefore: new Date(now.getTime() - this.heartbeatTimeoutMs),
      leaseBefore: now,
      queuedBefore: new Date(now.getTime() - this.republishAfterMs),
    });

    const failed = new Set<string>();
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
        failed.add(job.id);
        await this.failureHook.jobFailed(job);
        await this.jobFinished(job);
      }
    }

    // #132: one stale or never-claimed part, or the hard upper limit, fails
    // the whole job at once instead of waiting for the slowest part.
    const stuckCounts = { 'stale-part': 0, 'unclaimed-part': 0, 'over-limit': 0 };
    const limits = this.stuckJobLimits;
    for (const job of candidates.active ?? []) {
      if (failed.has(job.id) || !this.store.failActiveJob) continue;
      const stuck = stuckJob(job, now, limits);
      if (!stuck) continue;
      if (
        await this.store.failActiveJob({
          jobId: job.id,
          error: stuck.error,
          now,
          shouldFail: (current) => stuckJob(current, now, limits) !== undefined,
        })
      ) {
        stuckCounts[stuck.kind] += 1;
        failed.add(job.id);
        this.logger.warn(`Failed job ${job.id}: ${stuck.error}`);
        await this.failureHook.jobFailed(job);
        await this.jobFinished(job);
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
          if (current && isGpuOnly(current)) {
            await this.failGpuOnlyJob(current, reason);
            continue;
          }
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
      `Sweep: failed=${failedStaleRunning}, staleParts=${stuckCounts['stale-part']}, ` +
        `unclaimedParts=${stuckCounts['unclaimed-part']}, overLimit=${stuckCounts['over-limit']}, ` +
        `requeued=${requeuedExpired}, ` +
        `republished=${republishedQueued}, gpuFallbacks=${gpuFallbacks}, ` +
        `freedSlots=${freedTerminalSlots}, settledCredits=${settledCredits}`
    );

    return {
      failedStaleRunning,
      failedStaleParts: stuckCounts['stale-part'],
      failedUnclaimedParts: stuckCounts['unclaimed-part'],
      failedOverLimit: stuckCounts['over-limit'],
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

  /**
   * No CPU task accepts this recording (#186), so the GPU is its only route.
   * Fail it and release its credits rather than requeue it for another
   * scale-up that may also time out.
   */
  private async failGpuOnlyJob(job: VoiceJob, reason: string): Promise<void> {
    if (
      await this.store.failQueuedJob({
        jobId: job.id,
        error: `The GPU could not start this job (${reason}), and the recording is too long for the CPU`,
      })
    ) {
      this.logger.warn(`Failed GPU-only job ${job.id}: ${reason}`);
      await this.failureHook.jobFailed(job);
      await this.jobFinished(job);
    }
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

  /**
   * #132 limits. The hard limit's cap is VOICE_JOB_MAX_RUNTIME_SECONDS, else
   * the worker deadline (the task timeout, where there is one), else 3 hours:
   * ECS tasks on AWS have no timeout of their own.
   */
  private get stuckJobLimits(): StuckJobLimits {
    const deadlineSeconds = positiveEnv('VOICE_JOB_DEADLINE_SECONDS', 0);
    return {
      partHeartbeatTimeoutMs: this.warnAboutPartTimeout(),
      hardLimitFactor: DEFAULT_HARD_LIMIT_FACTOR,
      hardLimitMarginMs:
        positiveEnv('VOICE_JOB_HARD_LIMIT_MARGIN_SECONDS', DEFAULT_HARD_LIMIT_MARGIN_MS / 1000) *
        1000,
      maxRuntimeMs:
        positiveEnv(
          'VOICE_JOB_MAX_RUNTIME_SECONDS',
          deadlineSeconds > 0 ? deadlineSeconds : DEFAULT_MAX_RUNTIME_MS / 1000
        ) * 1000,
    };
  }

  /** The part heartbeat timeout; logs a too-short setting once per value. */
  private warnAboutPartTimeout(): number {
    const { timeoutMs, warning } = partHeartbeatTimeout();
    if (warning && warning !== this.partTimeoutWarning) {
      this.partTimeoutWarning = warning;
      this.logger.warn(warning);
    }
    return timeoutMs;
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

  private async jobFinished(job: VoiceJob): Promise<void> {
    if (!this.finishedHook) return;
    try {
      await this.finishedHook.jobFinished(job);
    } catch (error) {
      this.logger.error(`The email for failed job ${job.id} did not go out: ${errorMessage(error)}`);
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
