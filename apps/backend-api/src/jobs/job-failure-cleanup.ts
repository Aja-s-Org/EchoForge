import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { VoiceJob } from './job-store';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';
import { JobEventsService } from './job-events.service';
import { StorageService } from '../services/storage.service';

/** The storage calls cleanup needs; StorageService provides them. */
export type CleanupStorage = Pick<StorageService, 'deleteFile' | 'listFiles'>;

/** Keys a job may have written: its part WAVs and any (partial) result. */
export function jobFileKeys(job: VoiceJob): string[] {
  const keys = new Set<string>(Object.values(job.partOutputs ?? {}));
  const parts = job.partTexts?.length ?? 0;
  for (let part = 0; part < parts; part += 1) {
    keys.add(`voice_results/${job.id}-part${part}.wav`);
  }
  if (job.outputFile) keys.add(job.outputFile);
  return [...keys];
}

/**
 * What happens when a clone fails, however it failed (#132): a worker's
 * `failed` event, the stale-heartbeat sweep, a stale or never-claimed part,
 * or the hard upper limit. The store write that failed the job has already
 * freed its slot and refunded its credits; this stops every task the job
 * still has running and deletes the files it wrote. Both steps are best
 * effort: the worker's own status check and the 1-day S3 lifecycle rule are
 * the backstops.
 */
@Injectable()
export class JobFailureCleanup implements OnModuleInit {
  private readonly logger = new Logger(JobFailureCleanup.name);

  constructor(
    @Optional()
    @Inject(VOICE_JOB_LAUNCHER)
    private readonly launcher?: VoiceJobLauncher,
    @Optional()
    @Inject(StorageService)
    private readonly storage?: CleanupStorage,
    @Optional() private readonly events?: JobEventsService,
  ) {}

  /** Run on every failure the event handler applies. */
  onModuleInit(): void {
    this.events?.onJobFailed((job) => this.afterFailure(job));
  }

  async afterFailure(job: VoiceJob): Promise<void> {
    await Promise.all([this.stopTasks(job), this.deleteFiles(job)]);
  }

  private async stopTasks(job: VoiceJob): Promise<void> {
    if (!this.launcher?.stopTasks) return;
    try {
      await this.launcher.stopTasks(job);
    } catch (error) {
      this.logger.error(`Could not stop the tasks of failed job ${job.id}: ${errorMessage(error)}`);
    }
  }

  private async deleteFiles(job: VoiceJob): Promise<void> {
    const storage = this.storage;
    if (!storage) return;
    const keys = new Set(jobFileKeys(job));
    try {
      // The joined result is named by time, so only a listing finds it.
      for (const key of await storage.listFiles(`voice_results/${job.id}-`)) {
        keys.add(key);
      }
    } catch (error) {
      this.logger.warn(`Could not list the files of failed job ${job.id}: ${errorMessage(error)}`);
    }
    const results = await Promise.allSettled(
      [...keys].map((key) => storage.deleteFile(key)),
    );
    const failures = results.filter((result) => result.status === 'rejected').length;
    if (failures > 0) {
      this.logger.warn(
        `Could not delete ${failures} of ${keys.size} file(s) of failed job ${job.id}; ` +
          'the S3 lifecycle rule removes them within a day',
      );
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
