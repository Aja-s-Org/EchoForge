import {
  Inject,
  Optional,
  BadRequestException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  getVoiceSampleMaxBytes,
  isAllowedAudioContentType,
  isResultAudioExpired,
} from '../config/voice-constants';
import { routeClone } from '../config/clone-estimate';
import { splitText } from '../config/text-split';
import {
  getWebSessionMaxActiveJobs,
  getWebSessionMaxClonesPerHour,
} from '../config/web-session.config';
import { RateLimitException } from '../auth/rate-limit.exception';
import { StorageService } from './storage.service';
import { DatabaseService, DatabaseVoiceCloningJob } from './database.service';
import { MetricsService } from './metrics.service';
import { JobQueueService } from '../jobs/job-queue.service';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from '../jobs/job-launcher';
import {
  NewVoiceJob,
  VoiceJob,
  VoiceJobPart,
  VoiceJobStatus,
} from '../jobs/job-store';

// Re-export database interfaces for backwards compatibility
export type VoiceCloningJob = DatabaseVoiceCloningJob;

export interface CloneVoiceRequest {
  voiceSampleFile: string;
  /** Text to speak in the cloned voice */
  transcription: string;
  /** What is said in the voice sample; without it the inference service transcribes the sample */
  sampleTranscript?: string;
  language?: string;
  speed?: number;
}

export interface CloneVoiceResponse {
  jobId: string;
  status: string;
  estimatedTime?: number;
}

export interface JobStatusResponse {
  jobId: string;
  status: VoiceJobStatus;
  estimatedTime?: number;
  /** For a split clone, current/total count finished parts (#52). */
  progress?: { stage: string; current?: number; total?: number };
  /** For a split clone: each part's own stage and progress, in part order. */
  parts?: Array<{ part: number; stage: string; current?: number; total?: number }>;
  downloadUrl?: string;
  expiresAt?: string;
  error?: string;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
}

export interface ResultDownload {
  downloadUrl: string;
  expiresAt: string;
}

/**
 * Request-facing voice job operations. The API holds no in-process queue or
 * job state: submissions publish to Pub/Sub and all state changes arrive as
 * worker events through the event handler.
 */
@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);

  constructor(
    private readonly storageService: StorageService,
    private readonly databaseService: DatabaseService,
    private readonly metricsService: MetricsService,
    private readonly queue: JobQueueService,
    @Optional()
    @Inject(VOICE_JOB_LAUNCHER)
    private readonly launcher?: VoiceJobLauncher,
  ) {}

  /**
   * `ownerSub` is the logged-in account starting the clone from the web app
   * (#118). It is only recorded alongside a web session: the tab's limits
   * still apply, and the job then keeps its record for 30 days in the
   * account's history. API-key clones never get an owner.
   */
  async cloneVoice(
    request: CloneVoiceRequest,
    clientIp?: string,
    webSessionId?: string,
    ownerSub?: string,
  ): Promise<CloneVoiceResponse> {
    if (webSessionId) {
      const expectedPrefix = `uploads/${webSessionId}/`;
      if (!request.voiceSampleFile.startsWith(expectedPrefix)) {
        // Never reveal whether another tab's object exists.
        throw new NotFoundException(`Voice sample file not found: ${request.voiceSampleFile}`);
      }

      // The caps are enforced atomically with the insert below; counting here
      // would let parallel requests all pass before the first job exists.
    }

    if (request.transcription.length > 5000) {
      throw new BadRequestException('transcription must be 5000 characters or fewer');
    }

    // Long texts are split across parallel CPU tasks, or go to the GPU when it
    // is switched on (#52). Reject texts the chosen route cannot finish before
    // the deadline instead of queuing them to fail hours later (#35).
    const hasSampleTranscript = Boolean(request.sampleTranscript?.trim());
    const coldRoute = routeClone(request.transcription.length, hasSampleTranscript);
    let route = coldRoute;
    let warmGpu = false;
    // Length-routed GPU jobs need no capacity probe; checking ECS is only useful
    // when the CPU estimate would otherwise keep a short clone on Fargate.
    if (coldRoute.backend === 'cpu' && this.launcher?.hasWarmGpuCapacity) {
      try {
        warmGpu = await this.launcher.hasWarmGpuCapacity();
      } catch (error) {
        this.logger.warn(
          `Could not inspect warm GPU capacity; using the configured length threshold: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (warmGpu) {
      route = routeClone(
        request.transcription.length,
        hasSampleTranscript,
        process.env,
        true,
      );
    }
    if (route.maxChars !== undefined && request.transcription.length > route.maxChars) {
      throw new BadRequestException(
        `transcription is ${request.transcription.length} characters; the most this ` +
          `deployment can clone within its ${route.model.deadlineSeconds} s job time limit is ` +
          `${route.maxChars} characters${hasSampleTranscript ? '' : ' without a sampleTranscript'}`,
      );
    }

    const object = await this.storageService.getObjectMetadata(request.voiceSampleFile);
    if (!object) {
      throw new UnprocessableEntityException(
        `Voice sample file not found: ${request.voiceSampleFile}`
      );
    }

    if (object.size === 0) {
      throw new UnprocessableEntityException('Voice sample file is empty');
    }

    const maxBytes = getVoiceSampleMaxBytes();
    if (object.size > maxBytes) {
      throw new PayloadTooLargeException(
        `Voice sample is ${object.size} bytes; the limit is ${maxBytes} bytes`
      );
    }
    if (!object.contentType || !isAllowedAudioContentType(object.contentType)) {
      throw new UnprocessableEntityException(
        `Unsupported voice sample content type: ${object.contentType ?? 'unknown'}`
      );
    }

    const partTexts =
      route.parts > 1 ? splitText(request.transcription, route.parts) : undefined;

    const cpuFallbackCandidate =
      route.backend === 'gpu'
        ? routeClone(request.transcription.length, hasSampleTranscript, {
            ...process.env,
            VOICE_GPU_THRESHOLD_SECONDS: '',
          })
        : undefined;
    const cpuFallbackRoute =
      cpuFallbackCandidate &&
      (cpuFallbackCandidate.maxChars === undefined ||
        request.transcription.length <= cpuFallbackCandidate.maxChars)
        ? cpuFallbackCandidate
        : undefined;
    const newJob = {
      voiceSampleFile: request.voiceSampleFile,
      transcription: request.transcription,
      sampleTranscript: request.sampleTranscript?.trim() || undefined,
      language: request.language || 'en',
      speed: request.speed || 1.0,
      status: 'queued' as const,
      estimatedTime: route.estimatedSeconds,
      ...(webSessionId ? { webSessionId } : {}),
      ...(webSessionId && ownerSub ? { ownerSub } : {}),
      ...(route.backend === 'gpu' ? { backend: 'gpu' as const } : {}),
      ...(partTexts && partTexts.length > 1 ? { partTexts } : {}),
      ...(cpuFallbackRoute
        ? {
            metadata: {
              gpuFallback: {
                estimatedTime: cpuFallbackRoute.estimatedSeconds,
                ...(cpuFallbackRoute.parts > 1
                  ? { partTexts: splitText(request.transcription, cpuFallbackRoute.parts) }
                  : {}),
              },
            },
          }
        : {}),
    };
    const job = webSessionId
      ? await this.createWebSessionJob(newJob, webSessionId)
      : await this.databaseService.createJob(newJob);

    // Publishing failure never reaches the client; the sweep retries it.
    const published = await this.queue.publishJob(job.id);
    if (!published) {
      this.logger.warn(`Job ${job.id} is queued but its publish will be retried by the sweep`);
    }

    this.metricsService.recordRequest(clientIp || 'unknown', true);

    return {
      jobId: job.id,
      status: 'queued',
      estimatedTime: route.estimatedSeconds,
    };
  }

  /** Enforce both per-tab caps in the same store transaction as the insert. */
  private async createWebSessionJob(
    input: NewVoiceJob,
    webSessionId: string,
  ): Promise<VoiceJob> {
    const result = await this.databaseService.createWebSessionJob({
      ...input,
      webSessionId,
      maxActiveJobs: getWebSessionMaxActiveJobs(),
      maxClonesPerHour: getWebSessionMaxClonesPerHour(),
      clonesSince: new Date(Date.now() - 60 * 60 * 1000),
    });

    if (result.outcome === 'active-limit') {
      throw new RateLimitException(
        'Too many active clones for this web session. Wait for one to finish.',
        60,
      );
    }
    if (result.outcome === 'hourly-limit') {
      throw new RateLimitException(
        'Too many clones for this web session. Try again later.',
        3600,
      );
    }
    return result.job;
  }

  async getJobStatus(
    jobId: string,
    webSessionId?: string,
  ): Promise<JobStatusResponse> {
    const job = await this.databaseService.getJob(jobId);
    if (!job || (webSessionId && job.webSessionId !== webSessionId)) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }

    let download: ResultDownload | undefined;
    // An owned job's record outlives its audio (#118): stop handing out links
    // once the 24-hour result window has passed.
    const audioExpired = Boolean(job.ownerSub) && isResultAudioExpired(job);
    if (job.status === 'completed' && job.outputFile && !audioExpired) {
      try {
        download = await this.storageService.getDownloadUrl(job.outputFile, job.id);
      } catch (error) {
        // Signing is IAM-dependent and can briefly fail after a deploy. Status
        // reads must still work; the client can retry /results/{jobId}.
        this.logger.warn(
          `Could not sign the result download for job ${job.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return {
      jobId: job.id,
      status: job.status,
      ...(job.estimatedTime !== undefined ? { estimatedTime: job.estimatedTime } : {}),
      progress: job.progress,
      ...(job.partTexts ? { parts: partProgress(job.partTexts.length, job.parts) } : {}),
      ...(download ?? {}),
      error: job.error,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    };
  }

  async getResultDownload(
    jobId: string,
    webSessionId?: string,
  ): Promise<ResultDownload> {
    const job = await this.databaseService.getJob(jobId);
    if (!job || (webSessionId && job.webSessionId !== webSessionId)) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }

    if (job.status !== 'completed' || !job.outputFile) {
      throw new Error(`Job not completed or no output available: ${jobId}`);
    }
    if (job.ownerSub && isResultAudioExpired(job)) {
      throw new GoneException('The audio for this clone has expired');
    }

    try {
      return await this.storageService.getDownloadUrl(job.outputFile, job.id);
    } catch (error) {
      // Do not let a storage signing/IAM error fall through the generic error
      // handler: messages such as "permission denied" would become a 401 and
      // imply the caller's API key is invalid.
      this.logger.warn(
        `Could not sign the result download for job ${job.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new ServiceUnavailableException('Result download is temporarily unavailable');
    }
  }

  async getQueueStats() {
    const allJobs = await this.databaseService.listJobs();

    const queuedJobs = allJobs.filter((job) => job.status === 'queued').length;
    const runningJobs = allJobs.filter((job) =>
      ['dispatched', 'running', 'provisioning', 'transcribing', 'generating', 'uploading'].includes(
        job.status,
      )
    ).length;

    return {
      totalJobs: allJobs.length,
      queuedJobs,
      runningJobs,
      // Legacy keys kept for the existing admin endpoints.
      pendingJobs: queuedJobs,
      processingJobs: runningJobs,
      completedJobs: allJobs.filter((job) => job.status === 'completed').length,
      failedJobs: allJobs.filter((job) => job.status === 'failed').length,
    };
  }

  async getMetrics() {
    return await this.metricsService.getMetricsSummary();
  }

  async getPerformanceStats() {
    return await this.databaseService.getPerformanceStats();
  }
}

/**
 * Duration of a PCM WAV file in seconds, read from its fmt and data chunks.
 * Returns undefined if the buffer isn't a WAV file it can read.
 */
export function wavDurationSeconds(wav: Buffer): number | undefined {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    return undefined;
  }
  let byteRate: number | undefined;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (chunkId === 'fmt ' && dataStart + 12 <= wav.length) {
      byteRate = wav.readUInt32LE(dataStart + 8);
    } else if (chunkId === 'data' && byteRate) {
      return chunkSize / byteRate;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return undefined;
}

/** Each part's progress in part order; parts with no event yet are queued. */
function partProgress(
  count: number,
  parts: Record<string, VoiceJobPart> | undefined,
): NonNullable<JobStatusResponse['parts']> {
  return Array.from({ length: count }, (_, part) => {
    const entry = parts?.[String(part)];
    return {
      part,
      stage: entry?.stage ?? 'queued',
      ...(entry?.current !== undefined ? { current: entry.current } : {}),
      ...(entry?.total !== undefined ? { total: entry.total } : {}),
    };
  });
}
