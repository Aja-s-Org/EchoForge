import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { StorageService } from './storage.service';
import { DatabaseService, DatabaseVoiceCloningJob } from './database.service';
import { MetricsService } from './metrics.service';
import { CleanupService } from './cleanup.service';
import { VoiceInferenceService } from './voice-inference.service';
import { isRunningStatus, VoiceJobStatus } from '../jobs/job-store';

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
  progress?: { stage: string; current?: number; total?: number };
  outputFile?: string;
  error?: string;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
}

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  /** Identifies this API instance so an atomic claim cannot be stolen. */
  private readonly instanceId = randomUUID();
  private processingQueue: string[] = [];
  private isProcessing = false;
  private requestTimestamps: Map<string, number[]> = new Map();

  constructor(
    private readonly storageService: StorageService,
    private readonly databaseService: DatabaseService,
    private readonly metricsService: MetricsService,
    private readonly cleanupService: CleanupService,
    private readonly voiceInference: VoiceInferenceService,
  ) {
    if (!this.voiceInference.isConfigured) {
      this.logger.warn('VOICE_INFERENCE_URL is not set; voice cloning jobs will fail until it is');
    }

    // Resume work left by a previous instance. Not awaited, so it must never reject.
    void this.resumeJobsOnStartup();
  }

  /**
   * Waits before each retry of loading jobs at startup. A new revision can
   * start before its Firestore access has propagated; without retries, queued
   * jobs would only be picked up by the next restart.
   */
  startupRetryDelaysMs = [5_000, 15_000, 30_000, 60_000];

  private async resumeJobsOnStartup(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.startBackgroundProcessing();
        return;
      } catch (error) {
        const delayMs = this.startupRetryDelaysMs[attempt];
        if (delayMs === undefined) {
          this.logger.error(`Could not load jobs at startup; giving up: ${errorMessage(error)}`);
          return;
        }
        this.logger.warn(`Could not load jobs at startup; retrying in ${delayMs}ms: ${errorMessage(error)}`);
        await new Promise((resolve) => setTimeout(resolve, delayMs).unref());
      }
    }
  }

  async cloneVoice(request: CloneVoiceRequest, clientIp?: string): Promise<CloneVoiceResponse> {
    // Apply rate limiting
    if (clientIp) {
      this.applyRateLimit(clientIp);
    }

    // Validate that the voice sample file exists
    const fileExists = await this.storageService.fileExists(request.voiceSampleFile);
    if (!fileExists) {
      throw new Error(`Voice sample file not found: ${request.voiceSampleFile}`);
    }

    // Validate transcription length
    if (request.transcription.length > 5000) {
      throw new Error('Transcription too long. Maximum length is 5000 characters.');
    }

    // Create a new job in database; its ID is assigned by the database
    const job = await this.databaseService.createJob({
      voiceSampleFile: request.voiceSampleFile,
      transcription: request.transcription,
      sampleTranscript: request.sampleTranscript?.trim() || undefined,
      language: request.language || 'en',
      speed: request.speed || 1.0,
      status: 'queued',
    });
    const jobId = job.id;

    this.processingQueue.push(jobId);

    // Start processing if not already processing
    if (!this.isProcessing) {
      this.processQueue();
    }

    // Record metrics
    this.metricsService.recordRequest(clientIp || 'unknown', true);

    return {
      jobId,
      status: 'queued',
      estimatedTime: 30, // Default estimate: 30 seconds
    };
  }

  async getJobStatus(jobId: string): Promise<JobStatusResponse> {
    const job = await this.databaseService.getJob(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    return {
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      outputFile: job.outputFile,
      error: job.error,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    };
  }

  async downloadResult(jobId: string): Promise<Buffer> {
    const job = await this.databaseService.getJob(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    if (job.status !== 'completed' || !job.outputFile) {
      throw new Error(`Job not completed or no output available: ${jobId}`);
    }

    return await this.storageService.downloadFile(job.outputFile);
  }

  private applyRateLimit(clientIp: string): void {
    const now = Date.now();
    const windowMs = 60 * 1000; // 1 minute window
    const maxRequests = 10; // Maximum 10 requests per minute

    // Get or initialize timestamps for this IP
    let timestamps = this.requestTimestamps.get(clientIp) || [];
    
    // Remove timestamps outside the window
    timestamps = timestamps.filter(timestamp => now - timestamp < windowMs);
    
    // Check if limit exceeded
    if (timestamps.length >= maxRequests) {
      throw new Error('Rate limit exceeded. Please try again later.');
    }
    
    // Add current timestamp
    timestamps.push(now);
    this.requestTimestamps.set(clientIp, timestamps);
    
    // Clean up old entries periodically (in a real app, use a scheduled job)
    if (Math.random() < 0.01) { // 1% chance to clean up
      this.cleanupRateLimitData();
    }
  }

  private cleanupRateLimitData(): void {
    const now = Date.now();
    const windowMs = 60 * 1000;
    
    for (const [clientIp, timestamps] of this.requestTimestamps.entries()) {
      const validTimestamps = timestamps.filter(timestamp => now - timestamp < windowMs);
      if (validTimestamps.length === 0) {
        this.requestTimestamps.delete(clientIp);
      } else {
        this.requestTimestamps.set(clientIp, validTimestamps);
      }
    }
  }

  private async processQueue(): Promise<void> {
    if (this.isProcessing || this.processingQueue.length === 0) {
      return;
    }

    this.isProcessing = true;

    try {
      while (this.processingQueue.length > 0) {
        const jobId = this.processingQueue.shift()!;
        try {
          await this.processJob(jobId);
        } catch (error) {
          // processJob handles inference errors itself; this catches the job
          // store failing (reading, claiming or marking the job failed). Nobody
          // awaits this loop, so an escaped rejection would crash the process.
          this.logger.error(`Could not process job ${jobId}: ${errorMessage(error)}`);
        }
      }
    } finally {
      this.isProcessing = false;
    }
  }

  private async processJob(jobId: string): Promise<void> {
    const job = await this.databaseService.getJob(jobId);
    if (!job) {
      this.logger.warn(`Job not found while processing: ${jobId}`);
      return;
    }

    // Claim before doing any expensive work. During a rolling deploy the old
    // and new revisions can both hold the same job in memory; only the owner
    // returned by this atomic claim may call inference.
    if (!(await this.databaseService.claimJob(jobId, this.instanceId))) {
      this.logger.warn(`Skipping job ${jobId}: claimed by another instance`);
      return;
    }

    const startTime = Date.now();

    try {
      this.logger.log(`Processing job ${jobId}: downloading voice sample`);
      const voiceSample = await this.storageService.downloadFile(job.voiceSampleFile);

      this.logger.log(`Processing job ${jobId}: cloning voice`);
      const result = await this.voiceInference.clone({
        voiceSample,
        voiceSampleFileName: job.voiceSampleFile.split('/').pop() || 'sample.wav',
        text: job.transcription,
        sampleTranscript: job.sampleTranscript,
        speed: job.speed,
      });

      const outputFileName = await this.storageService.generateVoiceResultFileName(jobId);
      await this.storageService.uploadFile(outputFileName, result.audio, 'audio/wav');

      const completedAt = new Date();
      const processingTimeMs = completedAt.getTime() - startTime;
      const audioDurationSeconds = wavDurationSeconds(result.audio);

      await this.databaseService.updateJob(jobId, {
        status: 'completed',
        outputFile: outputFileName,
        completedAt: completedAt,
        metadata: {
          processingTimeMs,
          audioDurationSeconds,
          ...job.metadata,
        },
      });

      await this.databaseService.addJobMetrics({
        jobId,
        processingTimeMs,
        audioDurationSeconds,
      });

      // Record processing time in metrics service
      this.metricsService.recordProcessingTime(processingTimeMs);

      this.logger.log(`Job ${jobId} completed successfully in ${processingTimeMs}ms`);
    } catch (error) {
      const errorTime = Date.now();
      const processingTimeMs = errorTime - startTime;
      
      this.logger.error(`Failed to process job ${jobId}:`, error);
      
      await this.databaseService.updateJob(jobId, {
        status: 'failed',
        error: error instanceof Error ? error.message : 'Unknown error',
        completedAt: new Date(),
        metadata: {
          processingTimeMs,
          error: error instanceof Error ? error.message : 'Unknown error',
          ...job.metadata,
        },
      });

      // Record metrics for failed job
      this.metricsService.recordProcessingTime(processingTimeMs);
      
      // Record operation metrics
      await this.databaseService.recordOperation('processJob', false, processingTimeMs, {
        jobId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  async cleanupOldJobs(maxAgeHours = 24): Promise<void> {
    // Delegate to cleanup service
    await this.cleanupService.cleanupOldJobs(maxAgeHours);
  }

  async getQueueStats() {
    const allJobs = await this.databaseService.listJobs();
    
    const queuedJobs = allJobs.filter((job) => job.status === 'queued').length;
    const runningJobs = allJobs.filter((job) => isRunningStatus(job.status)).length;

    return {
      totalJobs: allJobs.length,
      queuedJobs,
      runningJobs,
      // Legacy keys kept for the existing admin endpoints.
      pendingJobs: queuedJobs,
      processingJobs: runningJobs,
      completedJobs: allJobs.filter(j => j.status === 'completed').length,
      failedJobs: allJobs.filter(j => j.status === 'failed').length,
      queueLength: this.processingQueue.length,
    };
  }

  async getMetrics() {
    return await this.metricsService.getMetricsSummary();
  }

  async getCleanupStats() {
    return await this.cleanupService.getCleanupStats({ limit: 10 });
  }

  async getPerformanceStats() {
    return await this.databaseService.getPerformanceStats();
  }

  private async startBackgroundProcessing(): Promise<void> {
    await this.failStaleRunningJobs();

    // Load pending jobs from database on startup
    const pendingJobs = await this.databaseService.listJobs({
      status: 'queued',
    });

    for (const job of pendingJobs) {
      this.processingQueue.push(job.id);
    }

    if (pendingJobs.length > 0 && !this.isProcessing) {
      this.logger.log(`Loaded ${pendingJobs.length} pending jobs from database`);
      this.processQueue();
    }
  }

  /**
   * A job left in `running` by an instance that died cannot be reclaimed by a
   * new one: claim() only accepts queued/dispatched jobs. Fail jobs older than
   * the inference timeout so they stop counting as active work.
   */
  private async failStaleRunningJobs(): Promise<void> {
    const runningJobs = await this.databaseService.listJobs({ status: 'running' });
    const cutoff = Date.now() - this.voiceInference.timeoutMs;

    for (const job of runningJobs) {
      const startedAt = job.startedAt ?? job.updatedAt ?? job.createdAt;
      if (startedAt.getTime() > cutoff) {
        continue;
      }

      await this.databaseService.updateJob(job.id, {
        status: 'failed',
        error: 'Marked failed on startup: inference timeout exceeded',
        completedAt: new Date(),
      });
      this.logger.warn(`Marked stale job ${job.id} as failed after restart`);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
