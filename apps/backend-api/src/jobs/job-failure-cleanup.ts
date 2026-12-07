import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { JobStore, VoiceJob } from './job-store';
import { JOB_STORE } from './job-store.factory';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';
import { JobEventsService } from './job-events.service';
import { StorageService } from '../services/storage.service';

/** The storage calls cleanup needs; StorageService provides them. */
export type CleanupStorage = Pick<StorageService, 'deleteFile' | 'listFiles'>;

/** The store calls cleanup needs. */
export type CleanupStore = Pick<JobStore, 'get' | 'releaseDispatch'>;

/**
 * What triggers cleanup when a job moves to `failed` (#132).
 *
 * - `stream` (AWS): a DynamoDB Stream on the jobs table invokes the API
 *   Lambda for every transition to `failed`, whoever wrote it: the event
 *   handler, the sweep or a worker's own fallback write. The API's own code
 *   paths do nothing more.
 * - `inline` (local, in-memory, tests and the shelved Google Cloud path):
 *   there is no stream, so the API runs cleanup straight after its own write
 *   to `failed`. Locally every route to `failed` is one of the API's own
 *   writes, as the local launcher sends its events through the API.
 */
export type JobFailureCleanupMode = 'inline' | 'stream';

export const JOB_FAILURE_CLEANUP_MODE = Symbol('JOB_FAILURE_CLEANUP_MODE');

/** `JOB_FAILURE_CLEANUP=stream` on AWS (set in lambda.tf), else `inline`. */
export function jobFailureCleanupMode(
  env: NodeJS.ProcessEnv = process.env
): JobFailureCleanupMode {
  return env['JOB_FAILURE_CLEANUP']?.trim().toLowerCase() === 'stream' ? 'stream' : 'inline';
}

/** Called by the API right after one of its own writes moved a job to `failed`. */
export interface JobFailureHook {
  readonly mode: JobFailureCleanupMode;
  jobFailed(job: VoiceJob): Promise<void>;
}

/** No stream: clean up at once, in the same request or sweep. */
export class InlineJobFailureHook implements JobFailureHook {
  readonly mode = 'inline' as const;

  constructor(private readonly cleanup: Pick<JobFailureCleanup, 'afterFailure'>) {}

  async jobFailed(job: VoiceJob): Promise<void> {
    await this.cleanup.afterFailure(job);
  }
}

/** The jobs table stream delivers the transition; nothing to do here. */
export class StreamJobFailureHook implements JobFailureHook {
  readonly mode = 'stream' as const;

  async jobFailed(): Promise<void> {
    // Cleanup runs from the DynamoDB Stream (job-terminal-stream.ts).
  }
}

export function createJobFailureHook(
  cleanup: Pick<JobFailureCleanup, 'afterFailure'>,
  mode: JobFailureCleanupMode = jobFailureCleanupMode()
): JobFailureHook {
  return mode === 'stream' ? new StreamJobFailureHook() : new InlineJobFailureHook(cleanup);
}

/** Keys a job may have written: its part WAVs and any (partial) result. */
export function jobFileKeys(job: Pick<VoiceJob, 'id'> & Partial<VoiceJob>): string[] {
  const keys = new Set<string>(Object.values(job.partOutputs ?? {}));
  const parts = job.partTexts?.length ?? 0;
  for (let part = 0; part < parts; part += 1) {
    keys.add(`voice_results/${job.id}-part${part}.wav`);
  }
  if (job.outputFile) keys.add(job.outputFile);
  return [...keys];
}

export interface JobCleanupOptions {
  /**
   * Free the job's concurrency slot if one is left. The API's own failure
   * writes free it in the same transaction; a worker's fallback write does
   * not, so the stream path asks for it.
   */
  freeSlot?: boolean;
}

export interface JobCleanupResult {
  /**
   * True when a step failed that is worth another attempt: the job could not
   * be read, a task could not be stopped (it keeps billing) or the slot could
   * not be freed. A file that could not be deleted is not: the bucket's 1-day
   * lifecycle rule removes it.
   */
  retry: boolean;
}

/**
 * What happens when a clone fails, however it failed (#132): a worker's
 * `failed` event, the stale-heartbeat sweep, a stale or never-claimed part,
 * the hard upper limit, or a worker's own fallback write. This stops every
 * task the job still has running, deletes the files it wrote and, when asked,
 * frees a leftover concurrency slot. Every step is idempotent, so running it
 * twice for one failure (a redelivered stream record) is harmless, and none
 * throws: errors are logged. The worker's between-chunk status check and the
 * 1-day S3 lifecycle rule are the backstops.
 */
@Injectable()
export class JobFailureCleanup implements OnModuleInit {
  private readonly logger = new Logger(JobFailureCleanup.name);
  /** How the API's own writes to `failed` reach cleanup. */
  readonly hook: JobFailureHook;

  constructor(
    @Optional()
    @Inject(VOICE_JOB_LAUNCHER)
    private readonly launcher?: VoiceJobLauncher,
    @Optional()
    @Inject(StorageService)
    private readonly storage?: CleanupStorage,
    @Optional() private readonly events?: JobEventsService,
    @Optional()
    @Inject(JOB_STORE)
    private readonly store?: CleanupStore,
    @Optional()
    @Inject(JOB_FAILURE_CLEANUP_MODE)
    mode?: JobFailureCleanupMode
  ) {
    this.hook = createJobFailureHook(this, mode ?? jobFailureCleanupMode());
  }

  /** Every failure the event handler applies goes through the hook. */
  onModuleInit(): void {
    this.events?.onJobFailed((job) => this.hook.jobFailed(job));
  }

  /**
   * Clean up after a failed job. Given only an id (from the stream), the job
   * is read first; one that is no longer `failed` is left alone, and one that
   * no longer exists still has its files deleted by prefix.
   */
  async afterFailure(
    target: VoiceJob | string,
    options: JobCleanupOptions = {}
  ): Promise<JobCleanupResult> {
    let job: VoiceJob | undefined;
    let jobId: string;
    if (typeof target === 'string') {
      jobId = target;
      if (this.store) {
        try {
          job = (await this.store.get(jobId)) ?? undefined;
        } catch (error) {
          this.logger.error(`Could not read failed job ${jobId}: ${errorMessage(error)}`);
          return { retry: true };
        }
        if (job && job.status !== 'failed') {
          this.logger.warn(`Job ${jobId} is ${job.status}, not failed; skipping cleanup`);
          return { retry: false };
        }
      }
    } else {
      job = target;
      jobId = target.id;
    }

    const [stopped, , freed] = await Promise.all([
      job ? this.stopTasks(job) : Promise.resolve(true),
      this.deleteFiles(job ?? { id: jobId }),
      options.freeSlot ? this.freeSlot(jobId) : Promise.resolve(true),
    ]);
    return { retry: !stopped || !freed };
  }

  private async stopTasks(job: VoiceJob): Promise<boolean> {
    if (!this.launcher?.stopTasks) return true;
    try {
      await this.launcher.stopTasks(job);
      return true;
    } catch (error) {
      this.logger.error(`Could not stop the tasks of failed job ${job.id}: ${errorMessage(error)}`);
      return false;
    }
  }

  private async freeSlot(jobId: string): Promise<boolean> {
    if (!this.store) return true;
    try {
      await this.store.releaseDispatch(jobId);
      return true;
    } catch (error) {
      this.logger.error(`Could not free the slot of failed job ${jobId}: ${errorMessage(error)}`);
      return false;
    }
  }

  private async deleteFiles(job: Pick<VoiceJob, 'id'> & Partial<VoiceJob>): Promise<void> {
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
