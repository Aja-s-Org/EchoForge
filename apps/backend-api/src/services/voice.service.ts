import {
  Inject,
  Optional,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  EXPRESSIVENESS,
  PACING,
  getVoiceSampleMaxBytes,
  isAllowedAudioContentType,
  isResultAudioExpired,
  RESULT_AUDIO_TTL_MS,
  type EnhanceMode,
  type EnhanceOutputFormat,
  type EnhanceSampleRate,
} from '../config/voice-constants.js';
import { estimateSampleCleanupSeconds, routeClone } from '../config/clone-estimate.js';
import { estimateEnhancement } from '../config/enhance-estimate.js';
import { splitText } from '../config/text-split.js';
import type { VoiceConsentExemption, VoiceConsentRecord } from '../config/voice-consent.js';
import {
  getWebSessionMaxActiveJobs,
  getWebSessionMaxClonesPerHour,
} from '../config/web-session.config.js';
import { RateLimitException } from '../auth/rate-limit.exception.js';
import { estimateCreditSeconds } from '../credits/credit-math.js';
import {
  SAMPLE_CLEANUP_CREDIT_RATE,
  sampleCleanupCreditSeconds,
  sampleCleanupDurationSeconds,
} from '../credits/credit-estimate.js';
import {
  creditPlanFor,
  creditsEnabled,
  insufficientCreditsException,
  translateCreditsError,
} from '../credits/credit-policy.js';
import { StorageService } from './storage.service.js';
import { DatabaseService, DatabaseVoiceCloningJob } from './database.service.js';
import { MetricsService } from './metrics.service.js';
import { JobQueueService } from '../jobs/job-queue.service.js';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from '../jobs/job-launcher.js';
import { GPU_ONLY_FALLBACK } from '../jobs/gpu-fallback.js';
import {
  enhancementFileName,
  NewVoiceJob,
  VoiceJob,
  VoiceJobCredits,
  VoiceJobKind,
  VoiceJobPart,
  VoiceJobStatus,
} from '../jobs/job-store.js';
import { jobProgressPercent, userFacingJobError } from '../jobs/job-health.js';

// Re-export database interfaces for backwards compatibility
export type VoiceCloningJob = DatabaseVoiceCloningJob;

export interface CloneVoiceRequest {
  voiceSampleFile: string;
  /** Text to speak in the cloned voice */
  transcription: string;
  /**
   * What is said in the voice sample. Ignored since #121 (Chatterbox needs no
   * transcript) and not stored; it only still shortens the time estimate.
   */
  sampleTranscript?: string;
  language?: string;
  /** Ignored by the worker since #121; stored as sent. */
  speed?: number;
  /** Chatterbox's exaggeration (#121); EXPRESSIVENESS.default when omitted. */
  expressiveness?: number;
  /** Chatterbox's cfg_weight (#121); PACING.default when omitted. */
  pacing?: number;
  /** Optional cleanup of the reference sample; defaults to off. */
  sampleCleanup?: 'off' | 'denoise';
  /** Client-measured sample duration, needed only when cleanup is enabled. */
  sampleDurationSeconds?: number;
}

export interface CloneVoiceResponse {
  jobId: string;
  status: string;
  estimatedTime?: number;
}

/** POST /voice/enhance (#162), after validation. */
export interface EnhanceVoiceRequest {
  /** Upload key from request-upload. */
  audioFile: string;
  mode: EnhanceMode;
  /** The recording's length in seconds, as the client measured it. */
  durationSeconds: number;
  sampleRate: EnhanceSampleRate;
  outputFormat: EnhanceOutputFormat;
}

export interface EnhanceVoiceResponse {
  jobId: string;
  status: string;
  estimatedTime: number;
  /** Credit seconds reserved; charged on success, refunded on failure. */
  creditSeconds: number;
}

export interface JobStatusResponse {
  jobId: string;
  /** `enhance` for an enhancement job (#162); missing means a clone. */
  kind?: VoiceJobKind;
  /** An enhancement job's settings (#162). */
  enhancement?: {
    mode: EnhanceMode;
    durationSeconds: number;
    sampleRate: number;
    /** The recording's file name, when the job kept it. */
    fileName?: string;
  };
  /** Optional denoise pass applied to the clone's reference sample (#163). */
  sampleCleanup?: { mode: 'denoise'; durationSeconds: number };
  /**
   * An enhancement job's original recording, for the before/after player
   * (#162): a short-lived listen-only link, while the upload is kept. It
   * expires after a few minutes; GET /voice/results/:jobId/original/playback
   * signs a fresh one.
   */
  originalPlaybackUrl?: string;
  status: VoiceJobStatus;
  estimatedTime?: number;
  /**
   * How far along the clone is, 0 to 100 (#132): start-up up to 10, then
   * chunks done across every part up to 90, then saving. Absent once failed.
   */
  progress?: number;
  /**
   * API-key (service and admin) callers only, for debugging: the job's raw
   * stage progress (for a split clone, current/total count finished parts).
   */
  progressDetail?: { stage: string; current?: number; total?: number };
  /** API-key callers only: each part's own stage and chunks, in part order. */
  parts?: Array<{ part: number; stage: string; current?: number; total?: number }>;
  downloadUrl?: string;
  expiresAt?: string;
  /** Listen-only link for an anonymous visitor's finished clone (#115). */
  playbackUrl?: string;
  playbackExpiresAt?: string;
  /** False for an anonymous visitor: listen in the page, sign up to download. */
  downloadable: boolean;
  /** Credits reserved and, once settled, charged for a web clone (#115). */
  credits?: VoiceJobCredits;
  /**
   * Why it failed. The web app gets a short friendly message; API-key
   * callers get the worker's raw error.
   */
  error?: string;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
}

export interface ResultDownload {
  downloadUrl: string;
  expiresAt: string;
}

/** Fields a listen-only job status carries instead of `downloadUrl` (#115). */
export interface ResultPlayback {
  playbackUrl: string;
  playbackExpiresAt: string;
}

/** GET /voice/results/:jobId/playback. */
export interface ResultPlaybackLink {
  playbackUrl: string;
  expiresAt: string;
}

/** 403 code: an anonymous visitor asked for a download (#115). */
export const SIGN_UP_TO_DOWNLOAD_CODE = 'SignUpToDownload';

/** 403 code: an admin disabled the signed-in account (#117). */
export const ACCOUNT_DISABLED_CODE = 'AccountDisabled';

/**
 * Who may download a finished clone (#115): API-key clients, and a signed-in
 * user for a clone their account owns (started signed in, or claimed at
 * sign-up). Anonymous web visitors may only listen. With credits switched
 * off, every caller that can read the job may download it, as before.
 */
export function canDownload(
  job: Pick<VoiceJob, 'ownerSub'>,
  webSessionId: string | undefined,
  ownerSub: string | undefined,
): boolean {
  if (!webSessionId || !creditsEnabled()) return true;
  return Boolean(ownerSub && job.ownerSub === ownerSub);
}

/**
 * Request-facing voice job operations. The API holds no in-process queue or
 * job state: submissions publish to SQS and all state changes arrive as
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
   *
   * `options.admin` (#117, from `isAdmin` in auth/admin-role.ts) marks a
   * signed-in admin: no credit allowance (usage is still recorded) and no
   * per-tab limits. The global concurrency caps still apply at dispatch.
   *
   * `options.voiceConsent` (#119) is the attestation record the controller
   * built after checking it; it is stored on the job as given.
   * `options.voiceConsentExempt` marks a clone the controller let through
   * without it (an admin's or an API-key client's).
   */
  async cloneVoice(
    request: CloneVoiceRequest,
    clientIp?: string,
    webSessionId?: string,
    ownerSub?: string,
    options: {
      admin?: boolean;
      voiceConsent?: VoiceConsentRecord;
      voiceConsentExempt?: VoiceConsentExemption;
    } = {},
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

    const cleanupEnabled = request.sampleCleanup === 'denoise';
    const declaredSampleDurationSeconds = request.sampleDurationSeconds ?? 0;
    if (
      cleanupEnabled &&
      (!Number.isFinite(declaredSampleDurationSeconds) ||
        declaredSampleDurationSeconds <= 0)
    ) {
      throw new BadRequestException(
        'sampleDurationSeconds is required and must be positive when sampleCleanup is denoise',
      );
    }
    const cleanupDurationSeconds = cleanupEnabled
      ? sampleCleanupDurationSeconds(declaredSampleDurationSeconds)
      : 0;
    const cleanupCreditSeconds = cleanupEnabled
      ? sampleCleanupCreditSeconds(cleanupDurationSeconds)
      : 0;
    const cleanupTimeSeconds = cleanupEnabled
      ? estimateSampleCleanupSeconds(cleanupDurationSeconds)
      : 0;

    // Long texts are split across parallel CPU tasks, or go to the GPU when it
    // is switched on (#52). Reject texts the chosen route cannot finish before
    // the deadline instead of queuing them to fail hours later (#35).
    // Sample cleanup uses the CPU denoiser, so keep these jobs on CPU even
    // when the clone alone would be routed to a GPU.
    const routeEnv = cleanupEnabled
      ? { ...process.env, VOICE_GPU_THRESHOLD_SECONDS: '' }
      : process.env;
    const coldRoute = routeClone(
      request.transcription.length,
      routeEnv,
      false,
      cleanupTimeSeconds,
    );
    let route = coldRoute;
    let warmGpu = false;
    // Length-routed GPU jobs need no capacity probe; checking ECS is only useful
    // when the CPU estimate would otherwise keep a short clone on Fargate.
    if (!cleanupEnabled && coldRoute.backend === 'cpu' && this.launcher?.hasWarmGpuCapacity) {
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
      route = routeClone(request.transcription.length, process.env, true);
    }
    if (route.maxChars !== undefined && request.transcription.length > route.maxChars) {
      throw new BadRequestException(
        `transcription is ${request.transcription.length} characters; the most this ` +
          `deployment can clone within its ${route.model.deadlineSeconds} s job time limit is ` +
          `${route.maxChars} characters`,
      );
    }

    await this.checkUploadedAudio(request.voiceSampleFile, 'Voice sample');

    const partTexts =
      route.parts > 1 ? splitText(request.transcription, route.parts) : undefined;

    const cpuFallbackCandidate =
      route.backend === 'gpu'
        ? routeClone(request.transcription.length, {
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
      ...(cleanupEnabled
        ? {
            sampleCleanup: {
              mode: 'denoise' as const,
              durationSeconds: cleanupDurationSeconds,
              creditRate: SAMPLE_CLEANUP_CREDIT_RATE,
              creditSeconds: cleanupCreditSeconds,
            },
          }
        : {}),
      language: request.language || 'en',
      speed: request.speed || 1.0,
      expressiveness: request.expressiveness ?? EXPRESSIVENESS.default,
      pacing: request.pacing ?? PACING.default,
      status: 'queued' as const,
      estimatedTime: route.estimatedSeconds,
      ...(webSessionId ? { webSessionId } : {}),
      ...(webSessionId && ownerSub ? { ownerSub } : {}),
      ...(options.voiceConsent ? { voiceConsent: options.voiceConsent } : {}),
      ...(options.voiceConsentExempt
        ? { voiceConsentExempt: options.voiceConsentExempt }
        : {}),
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
    // The exact submitted text, untrimmed, as the web app estimates it. No
    // speed: Chatterbox ignores it (#121), so it no longer shortens the audio.
    const job = webSessionId
      ? await this.createWebSessionJob(
          newJob,
          webSessionId,
          {
            ...(ownerSub ? { ownerSub } : {}),
            ...(clientIp ? { clientIp } : {}),
            ...(ownerSub && options.admin ? { admin: true } : {}),
          },
          estimateCreditSeconds(request.transcription) + cleanupCreditSeconds,
        )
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

  /**
   * Start an enhancement job (#162): the uploaded recording is cleaned up
   * by the worker's enhancement job kind, which loads only the enhancement
   * model. It goes through the same store, queue, dispatcher, sweep,
   * failure cleanup and email as a clone. Credits are reserved per second of
   * the recording at the mode's rate and settled to its real length.
   *
   * `options.admin` and API-key callers (no web session) are marked with
   * `voiceConsentExempt` as for clones, so the notifier treats them the same;
   * enhancement itself needs no consent attestation.
   */
  async enhanceVoice(
    request: EnhanceVoiceRequest,
    clientIp?: string,
    webSessionId?: string,
    ownerSub?: string,
    options: { admin?: boolean } = {},
  ): Promise<EnhanceVoiceResponse> {
    if (webSessionId && !request.audioFile.startsWith(`uploads/${webSessionId}/`)) {
      // Never reveal whether another tab's object exists.
      throw new NotFoundException(`Recording file not found: ${request.audioFile}`);
    }

    const coldRoute = estimateEnhancement(request.mode, request.durationSeconds);
    let route = coldRoute;
    let warmGpu = false;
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
      route = estimateEnhancement(request.mode, request.durationSeconds, process.env, true);
    }
    if (request.durationSeconds > route.maxDurationSeconds) {
      throw new BadRequestException(
        `The recording is ${Math.ceil(request.durationSeconds)} s long; the longest this ` +
          `deployment enhances is ${route.maxDurationSeconds} s`,
      );
    }

    await this.checkUploadedAudio(request.audioFile, 'Recording');

    const cpuFallbackCandidate =
      route.backend === 'gpu'
        ? estimateEnhancement(request.mode, request.durationSeconds, {
            ...process.env,
            VOICE_GPU_THRESHOLD_SECONDS: '',
          })
        : undefined;
    const cpuFallbackRoute =
      cpuFallbackCandidate &&
      (cpuFallbackCandidate.backend === 'cpu') &&
      request.durationSeconds <= cpuFallbackCandidate.maxDurationSeconds
        ? cpuFallbackCandidate
        : undefined;

    const fileName = enhancementFileName(request.audioFile);
    const newJob: NewVoiceJob = {
      kind: 'enhance',
      voiceSampleFile: request.audioFile,
      enhancement: {
        mode: request.mode,
        durationSeconds: request.durationSeconds,
        creditRate: route.creditRate,
        sampleRate: request.sampleRate,
        outputFormat: request.outputFormat,
        ...(fileName ? { fileName } : {}),
      },
      status: 'queued',
      estimatedTime: route.estimatedSeconds,
      ...(webSessionId ? { webSessionId } : {}),
      ...(webSessionId && ownerSub ? { ownerSub } : {}),
      ...(!webSessionId
        ? { voiceConsentExempt: 'api-key' as const }
        : ownerSub && options.admin
          ? { voiceConsentExempt: 'admin' as const }
          : {}),
      ...(route.backend === 'gpu'
        ? {
            backend: 'gpu' as const,
            metadata: {
              // A recording too long for the CPU task can only run on the
              // GPU (#186): see GPU_ONLY_FALLBACK.
              gpuFallback: cpuFallbackRoute
                ? { estimatedTime: cpuFallbackRoute.estimatedSeconds }
                : GPU_ONLY_FALLBACK,
            },
          }
        : {}),
    };
    const job = webSessionId
      ? await this.createWebSessionJob(
          newJob,
          webSessionId,
          {
            ...(ownerSub ? { ownerSub } : {}),
            ...(clientIp ? { clientIp } : {}),
            ...(ownerSub && options.admin ? { admin: true } : {}),
          },
          route.creditSeconds,
        )
      : await this.databaseService.createJob(newJob);

    const published = await this.queue.publishJob(job.id);
    if (!published) {
      this.logger.warn(`Job ${job.id} is queued but its publish will be retried by the sweep`);
    }
    this.metricsService.recordRequest(clientIp || 'unknown', true);

    return {
      jobId: job.id,
      status: 'queued',
      estimatedTime: route.estimatedSeconds,
      creditSeconds: route.creditSeconds,
    };
  }

  /** The upload a job will read: present, not empty, small enough and audio. */
  private async checkUploadedAudio(key: string, label: string): Promise<void> {
    const object = await this.storageService.getObjectMetadata(key);
    if (!object) {
      throw new UnprocessableEntityException(`${label} file not found: ${key}`);
    }
    if (object.size === 0) {
      throw new UnprocessableEntityException(`${label} file is empty`);
    }
    const maxBytes = getVoiceSampleMaxBytes();
    if (object.size > maxBytes) {
      throw new PayloadTooLargeException(
        `${label} is ${object.size} bytes; the limit is ${maxBytes} bytes`
      );
    }
    if (!object.contentType || !isAllowedAudioContentType(object.contentType)) {
      throw new UnprocessableEntityException(
        `Unsupported ${label.toLowerCase()} content type: ${object.contentType ?? 'unknown'}`
      );
    }
  }

  /**
   * Enforce both per-tab caps, and reserve the job's estimated credits
   * (#115), in the same store transaction as the insert.
   */
  private async createWebSessionJob(
    input: NewVoiceJob,
    webSessionId: string,
    identity: { ownerSub?: string; clientIp?: string; admin?: boolean },
    estimateSeconds: number,
  ): Promise<VoiceJob> {
    const now = new Date();
    const noun = input.kind === 'enhance' ? 'enhancement' : 'clone';
    // Admins (#117) skip the per-tab caps; the store still counts the job.
    const unlimited = Number.MAX_SAFE_INTEGER;
    const maxActiveJobs = identity.admin ? unlimited : getWebSessionMaxActiveJobs();
    const maxClonesPerHour = identity.admin
      ? unlimited
      : getWebSessionMaxClonesPerHour();
    let job = input;
    let plan = creditPlanFor({ webSessionId, ...identity }, now);
    let result;
    for (let attempt = 0; ; attempt += 1) {
      try {
        result = await this.databaseService.createWebSessionJob({
          ...job,
          webSessionId,
          maxActiveJobs,
          maxClonesPerHour,
          clonesSince: new Date(now.getTime() - 60 * 60 * 1000),
          ...(plan
            ? { creditReservation: { seconds: estimateSeconds, accounts: plan.accounts } }
            : {}),
        });
      } catch (error) {
        throw translateCreditsError(error);
      }
      if (result.outcome !== 'session-claimed' || attempt > 0) break;
      // The tab's session was claimed by an account (a login in this or
      // another tab) after this request was authenticated. Its anonymous
      // balance is closed: charge the account that claimed it, and give it
      // the clone, as the claim would have.
      job = { ...input, ownerSub: result.claimedBy };
      plan = creditPlanFor(
        {
          webSessionId,
          ownerSub: result.claimedBy,
          // Still an admin only if the admin's own account claimed the tab.
          admin: identity.admin === true && result.claimedBy === identity.ownerSub,
        },
        now,
      );
    }

    if (result.outcome === 'owner-disabled') {
      // An admin disabled the account (#117); its ID token may still verify.
      throw new ForbiddenException({
        statusCode: 403,
        code: ACCOUNT_DISABLED_CODE,
        message: 'This account has been disabled. Contact support if you think this is a mistake.',
      });
    }

    if (result.outcome === 'session-claimed') {
      throw new ConflictException(
        'This tab’s clones were just moved to an account. Try again.',
      );
    }

    if (result.outcome === 'insufficient-credits') {
      // The store only refuses on credits when a reservation was asked for.
      throw plan
        ? insufficientCreditsException(plan, result.balances, estimateSeconds, now, noun)
        : new Error('The job store refused credits that were not requested');
    }
    // Clones and enhancements share the per-tab caps.
    if (result.outcome === 'active-limit') {
      throw new RateLimitException(
        noun === 'clone'
          ? 'Too many active clones for this web session. Wait for one to finish.'
          : 'Too many active jobs for this web session. Wait for one to finish.',
        60,
      );
    }
    if (result.outcome === 'hourly-limit') {
      throw new RateLimitException(
        noun === 'clone'
          ? 'Too many clones for this web session. Try again later.'
          : 'Too many jobs for this web session. Try again later.',
        3600,
      );
    }
    return result.job;
  }

  /**
   * `ownerSub` is the signed-in account on a web-session request. Anonymous
   * visitors can listen but not download (#115): their status carries a
   * short-lived inline `playbackUrl` instead of `downloadUrl`.
   */
  async getJobStatus(
    jobId: string,
    webSessionId?: string,
    ownerSub?: string,
  ): Promise<JobStatusResponse> {
    const job = await this.databaseService.getJob(jobId);
    if (!job || (webSessionId && job.webSessionId !== webSessionId)) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }

    const downloadable = canDownload(job, webSessionId, ownerSub);
    let download: ResultDownload | undefined;
    let playback: ResultPlayback | undefined;
    // An owned job's record outlives its audio (#118): stop handing out links
    // once the 24-hour result window has passed.
    const audioExpired = Boolean(job.ownerSub) && isResultAudioExpired(job);
    if (job.status === 'completed' && job.outputFile && !audioExpired) {
      try {
        if (downloadable) {
          download = await this.storageService.getDownloadUrl(job.outputFile, job.id);
        } else {
          const signed = await this.storageService.getPlaybackUrl(job.outputFile);
          playback = { playbackUrl: signed.playbackUrl, playbackExpiresAt: signed.expiresAt };
        }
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

    // An enhancement's "before" for the before/after player (#162): the
    // upload, listen-only, while the bucket still keeps it (one day).
    let originalPlaybackUrl: string | undefined;
    const enhance = job.kind === 'enhance';
    if (enhance && Date.now() - job.createdAt.getTime() < RESULT_AUDIO_TTL_MS) {
      try {
        originalPlaybackUrl = (await this.storageService.getPlaybackUrl(job.voiceSampleFile))
          .playbackUrl;
      } catch (error) {
        this.logger.warn(
          `Could not sign the original recording for job ${job.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // The web app (a web session) sees one progress value and a friendly
    // error; parts, chunk counts and raw worker errors are for API-key
    // (service and admin) callers only (#132).
    const progress = jobProgressPercent(job);
    const detailed = !webSessionId;
    return {
      jobId: job.id,
      ...(enhance ? { kind: 'enhance' as const } : {}),
      ...(enhance && job.enhancement
        ? {
            enhancement: {
              mode: job.enhancement.mode,
              durationSeconds: job.enhancement.durationSeconds,
              sampleRate: job.enhancement.sampleRate,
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
      ...(originalPlaybackUrl ? { originalPlaybackUrl } : {}),
      status: job.status,
      ...(job.estimatedTime !== undefined ? { estimatedTime: job.estimatedTime } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(detailed && job.progress ? { progressDetail: job.progress } : {}),
      ...(detailed && job.partTexts
        ? { parts: partProgress(job.partTexts.length, job.parts) }
        : {}),
      ...(download ?? {}),
      ...(playback ?? {}),
      downloadable,
      ...(job.credits ? { credits: job.credits } : {}),
      ...(detailed
        ? { error: job.error }
        : job.status === 'failed'
          ? { error: userFacingJobError(job.error, job.kind) }
          : {}),
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    };
  }

  async getResultDownload(
    jobId: string,
    webSessionId?: string,
    ownerSub?: string,
  ): Promise<ResultDownload> {
    const job = await this.finishedJob(jobId, webSessionId);
    if (!canDownload(job, webSessionId, ownerSub)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: SIGN_UP_TO_DOWNLOAD_CODE,
        message: `Sign up or log in to download this ${job.kind === 'enhance' ? 'recording' : 'clone'}. You can still listen to it here.`,
      });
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

  /**
   * A short-lived link that plays the result in the page (#115), for every
   * caller that may read the job. Anonymous visitors get only this.
   */
  async getResultPlayback(
    jobId: string,
    webSessionId?: string,
  ): Promise<ResultPlaybackLink> {
    const job = await this.finishedJob(jobId, webSessionId);
    try {
      return await this.storageService.getPlaybackUrl(job.outputFile);
    } catch (error) {
      this.logger.warn(
        `Could not sign the result playback for job ${job.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new ServiceUnavailableException('Result playback is temporarily unavailable');
    }
  }

  /**
   * A fresh listen-only link to an enhancement job's original recording, for
   * the before/after player (#162). Same rule as the result's playback link:
   * a web session reads only its own jobs. The upload is kept for a day.
   */
  async getOriginalPlayback(
    jobId: string,
    webSessionId?: string,
  ): Promise<ResultPlaybackLink> {
    const job = await this.databaseService.getJob(jobId);
    if (
      !job ||
      (webSessionId && job.webSessionId !== webSessionId) ||
      job.kind !== 'enhance'
    ) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }
    if (Date.now() - job.createdAt.getTime() >= RESULT_AUDIO_TTL_MS) {
      throw new GoneException('The original recording for this job has expired');
    }
    try {
      return await this.storageService.getPlaybackUrl(job.voiceSampleFile);
    } catch (error) {
      this.logger.warn(
        `Could not sign the original recording for job ${job.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new ServiceUnavailableException('Playback is temporarily unavailable');
    }
  }

  /** The job, if the caller may read it and its audio is still there. */
  private async finishedJob(
    jobId: string,
    webSessionId?: string,
  ): Promise<VoiceJob & { outputFile: string }> {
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
    return job as VoiceJob & { outputFile: string };
  }

  async getQueueStats() {
    const allJobs = await this.databaseService.listJobs();

    const queuedJobs = allJobs.filter((job) => job.status === 'queued').length;
    const runningJobs = allJobs.filter((job) =>
      ['dispatched', 'running', 'provisioning', 'transcribing', 'generating', 'uploading'].includes(
        job.status,
      )
    ).length;

    const enhanceJobs = allJobs.filter((job) => job.kind === 'enhance');
    return {
      totalJobs: allJobs.length,
      queuedJobs,
      runningJobs,
      // Enhancement jobs (#162), also counted in the totals above.
      enhanceJobs: enhanceJobs.length,
      enhanceCompletedJobs: enhanceJobs.filter((job) => job.status === 'completed').length,
      enhanceFailedJobs: enhanceJobs.filter((job) => job.status === 'failed').length,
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
