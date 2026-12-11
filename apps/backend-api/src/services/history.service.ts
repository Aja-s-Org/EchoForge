import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  NotImplementedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EnhanceMode, isResultAudioExpired } from '../config/voice-constants.js';
import {
  InvalidCursorError,
  isTerminalStatus,
  OwnerHistoryUnsupportedError,
  VoiceJob,
  VoiceJobBackend,
  VoiceJobStatus,
} from '../jobs/job-store.js';
import { DatabaseService } from './database.service.js';
import { StorageService } from './storage.service.js';
import { userFacingJobError } from '../jobs/job-health.js';

/** One clone in a signed-in user's history (#118). */
export interface HistoryEntry {
  jobId: string;
  /** ISO time the clone was started. */
  createdAt: string;
  /** ISO time it completed or failed. */
  completedAt?: string;
  status: VoiceJobStatus;
  /** For a failed clone, a short friendly message (#132); never the raw worker error. */
  error?: string;
  /** An enhancement job (#162); missing for a clone. */
  kind?: 'enhance';
  /** An enhancement job's mode and the recording's length in seconds (#162). */
  /** `fileName` is the recording's name when the job kept it. */
  enhancement?: { mode: EnhanceMode; durationSeconds: number; fileName?: string };
  /** Cleanup applied to a clone's reference sample (#163). */
  sampleCleanup?: { mode: 'denoise'; durationSeconds: number };
  /** Characters in the text that was cloned; 0 for an enhancement job. */
  textLength: number;
  /** The first non-empty line of that text, shortened to 120 characters. */
  firstLine: string;
  /** Where it ran; jobs without a recorded backend ran on the CPU. */
  backend: VoiceJobBackend;
  /** Present while the result file exists (completed, within 24 hours). */
  downloadUrl?: string;
  /** When `downloadUrl` stops working (15 minutes after this response). */
  downloadExpiresAt?: string;
  /** True for a completed clone whose result file is past its 24 hours. */
  audioExpired: boolean;
  /**
   * Minutes of audio charged, once the clone's credits settled (#115): the
   * real duration for a completed clone, 0 for a failed one. Never estimated.
   */
  minutesCharged?: number;
  /**
   * The voice-consent attestation accepted for this clone (#119): which
   * version and when. Absent on clones made before #119 and on admin clones.
   */
  voiceConsent?: { version: string; acceptedAt: string };
}

export interface HistoryPage {
  entries: HistoryEntry[];
  /** Pass back as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
}

const FIRST_LINE_MAX = 120;

/**
 * Clone history for logged-in accounts (#118). Jobs are linked to an account
 * when the web app sends the user's ID token with the clone, and keep their
 * record for 30 days; result audio still expires after 24 hours.
 *
 * Clones an anonymous session made before the user signed up or logged in
 * join this list when the web app claims the session (#115).
 *
 * This service only serves an account its own history. The admin tools (#117)
 * read any account's clones through AdminService, which calls
 * `DatabaseService.listOwnerJobs` itself and returns no download links.
 */
@Injectable()
export class HistoryService {
  private readonly logger = new Logger(HistoryService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
  ) {}

  async list(
    ownerSub: string,
    options: { cursor?: string; limit: number },
    now = Date.now(),
  ): Promise<HistoryPage> {
    let page;
    try {
      page = await this.database.listOwnerJobs(ownerSub, options);
    } catch (error) {
      throw this.translate(error);
    }
    const entries = await Promise.all(
      page.jobs.map((job) => this.entry(job, now)),
    );
    return {
      entries,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  /**
   * Deletes one finished clone and its result files. Another account's job
   * and an unknown ID look the same: 404.
   */
  async delete(ownerSub: string, jobId: string): Promise<void> {
    const job = await this.database.getJob(jobId);
    if (!job || job.ownerSub !== ownerSub) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }
    if (!isTerminalStatus(job.status)) {
      throw new ConflictException(
        'This clone is still running. Delete it once it has finished.',
      );
    }

    // Files first: if storage fails, the entry stays so the user can retry.
    // S3 treats a missing key as deleted, so an already expired file is fine.
    const files = [
      ...(job.outputFile ? [job.outputFile] : []),
      ...Object.values(job.partOutputs ?? {}),
    ];
    try {
      await Promise.all(files.map((file) => this.storage.deleteFile(file)));
    } catch (error) {
      this.logger.warn(
        `Could not delete result files for job ${jobId}: ${
          error instanceof Error ? error.name : 'unknown error'
        }`,
      );
      throw new ServiceUnavailableException(
        'Could not delete the audio right now. Try again in a moment.',
      );
    }

    let outcome;
    try {
      outcome = await this.database.deleteOwnedJob(jobId, ownerSub);
    } catch (error) {
      throw this.translate(error);
    }
    if (outcome === 'not-found') {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }
    if (outcome === 'active') {
      throw new ConflictException(
        'This clone changed while deleting it. Try again.',
      );
    }
  }

  private async entry(job: VoiceJob, now: number): Promise<HistoryEntry> {
    const completed = job.status === 'completed' && Boolean(job.outputFile);
    const audioExpired = completed && isResultAudioExpired(job, now);
    let download: { downloadUrl: string; expiresAt: string } | undefined;
    if (completed && !audioExpired && job.outputFile) {
      try {
        download = await this.storage.getDownloadUrl(job.outputFile, job.id);
      } catch (error) {
        // Signing can briefly fail after a deploy; the list still loads and
        // the entry simply has no link this time.
        this.logger.warn(
          `Could not sign the history download for job ${job.id}: ${
            error instanceof Error ? error.name : 'unknown error'
          }`,
        );
      }
    }
    const chargedSeconds = job.credits?.chargedSeconds;
    return {
      jobId: job.id,
      createdAt: job.createdAt.toISOString(),
      ...(job.completedAt ? { completedAt: job.completedAt.toISOString() } : {}),
      status: job.status,
      // A short friendly message; the raw worker error stays in logs and admin views (#132).
      ...(job.status === 'failed' ? { error: userFacingJobError(job.error, job.kind) } : {}),
      textLength: job.transcription?.length ?? 0,
      firstLine: firstLine(job.transcription ?? ''),
      ...(job.kind === 'enhance' && job.enhancement
        ? {
            kind: 'enhance' as const,
            enhancement: {
              mode: job.enhancement.mode,
              durationSeconds: job.enhancement.durationSeconds,
              ...(job.enhancement.fileName ? { fileName: job.enhancement.fileName } : {}),
            },
          }
        : {}),
      ...(job.sampleCleanup
        ? {
            sampleCleanup: {
              mode: job.sampleCleanup.mode,
              durationSeconds:
                job.sampleCleanupDurationMs === undefined
                  ? job.sampleCleanup.durationSeconds
                  : job.sampleCleanupDurationMs / 1000,
            },
          }
        : {}),
      backend: job.backend ?? 'cpu',
      ...(download
        ? {
            downloadUrl: download.downloadUrl,
            downloadExpiresAt: download.expiresAt,
          }
        : {}),
      audioExpired,
      // Written once when the clone's credits settle (#115); to 0.01 min.
      ...(typeof chargedSeconds === 'number' && Number.isFinite(chargedSeconds)
        ? { minutesCharged: Math.round((chargedSeconds / 60) * 100) / 100 }
        : {}),
      ...(job.voiceConsent
        ? {
            voiceConsent: {
              version: job.voiceConsent.version,
              acceptedAt: job.voiceConsent.acceptedAt,
            },
          }
        : {}),
    };
  }

  private translate(error: unknown): unknown {
    if (error instanceof InvalidCursorError) {
      return new BadRequestException('The cursor is not valid. Start again from the first page.');
    }
    if (error instanceof OwnerHistoryUnsupportedError) {
      return new NotImplementedException('Clone history is not available on this deployment');
    }
    return error;
  }
}

/** The first non-empty line, trimmed and shortened for a list row. */
export function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0) ?? '';
  return line.length > FIRST_LINE_MAX
    ? `${line.slice(0, FIRST_LINE_MAX - 1).trimEnd()}…`
    : line;
}
