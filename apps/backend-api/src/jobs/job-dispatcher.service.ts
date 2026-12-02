import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  DEFAULT_VOICE_JOB_MAX_CONCURRENT,
  JobStore,
  jobTaskCount,
} from './job-store';
import { JOB_STORE } from './job-store.factory';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';

export type DispatchResult =
  | 'dispatched'
  | 'already-active'
  | 'at-cap'
  | 'not-found'
  | 'launch-failed';

@Injectable()
export class JobDispatcherService {
  private readonly logger = new Logger(JobDispatcherService.name);

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    @Inject(VOICE_JOB_LAUNCHER) private readonly launcher: VoiceJobLauncher
  ) {}

  async dispatch(jobId: string): Promise<DispatchResult> {
    const now = new Date();
    const reservation = await this.store.reserveDispatch({
      jobId,
      maxConcurrent: this.maxConcurrent,
      maxConcurrentGpu: this.maxConcurrentGpu,
      leaseUntil: new Date(now.getTime() + this.leaseMs),
      now,
    });

    if (reservation.outcome !== 'reserved') return reservation.outcome;

    try {
      const taskCount = reservation.job ? jobTaskCount(reservation.job) : 1;
      await this.launcher.launch(jobId, {
        ...(taskCount > 1 ? { taskCount } : {}),
        backend: reservation.job?.backend ?? 'cpu',
      });
      return 'dispatched';
    } catch (error) {
      this.logger.error(`Voice job launch failed for ${jobId}: ${errorMessage(error)}`);
      try {
        await this.store.releaseDispatch(jobId);
      } catch (releaseError) {
        this.logger.error(`Could not release dispatch for ${jobId}: ${errorMessage(releaseError)}`);
      }
      return 'launch-failed';
    }
  }

  get maxConcurrent(): number {
    const value = Number(process.env['VOICE_JOB_MAX_CONCURRENT']);
    return Number.isInteger(value) && value > 0
      ? value
      : DEFAULT_VOICE_JOB_MAX_CONCURRENT;
  }

  get maxConcurrentGpu(): number {
    const value = Number(process.env['VOICE_GPU_MAX_CONCURRENT']);
    return Number.isInteger(value) && value > 0
      ? value
      : DEFAULT_VOICE_GPU_MAX_CONCURRENT;
  }

  private get leaseMs(): number {
    const value = Number(process.env['VOICE_JOB_LEASE_MS']);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_JOB_LEASE_MS;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
