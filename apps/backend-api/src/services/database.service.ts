import { Inject, Injectable, Logger } from '@nestjs/common';
import { JOB_STORE } from '../jobs/job-store.factory';
import {
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  JobStore,
  ListJobsOptions as JobStoreListOptions,
  NewVoiceJob,
  RefreshWebSessionInput,
  VoiceJob,
  WebSessionRecord,
} from '../jobs/job-store';

/** Kept as an alias so existing callers do not need to change imports. */
export type DatabaseVoiceCloningJob = VoiceJob;

export interface VoiceCloningJobMetrics {
  jobId: string;
  processingTimeMs?: number;
  memoryUsageMB?: number;
  audioDurationSeconds?: number;
  qualityScore?: number;
  voiceSimilarity?: number;
  createdAt: Date;
}

export interface VoiceCloningOperationMetrics {
  operation: string;
  success: boolean;
  durationMs: number;
  timestamp: Date;
  details?: Record<string, any>;
}

@Injectable()
export class DatabaseService {
  private readonly logger = new Logger(DatabaseService.name);
  private jobMetrics: Map<string, VoiceCloningJobMetrics[]> = new Map();
  private operationMetrics: VoiceCloningOperationMetrics[] = [];

  constructor(@Inject(JOB_STORE) private readonly jobStore: JobStore) {}

  async createJob(job: NewVoiceJob): Promise<DatabaseVoiceCloningJob> {
    const created = await this.jobStore.create(job);
    this.recordOperation('createJob', true, 0, {
      jobId: created.id,
      status: created.status,
    });
    return created;
  }

  async getJob(jobId: string): Promise<DatabaseVoiceCloningJob | null> {
    const job = await this.jobStore.get(jobId);
    this.recordOperation('getJob', !!job, 0, { jobId });
    return job;
  }

  async countActiveWebSessionJobs(webSessionId: string): Promise<number> {
    return this.jobStore.countActiveWebSessionJobs(webSessionId);
  }

  async countWebSessionClones(
    webSessionId: string,
    since: Date,
  ): Promise<number> {
    return this.jobStore.countWebSessionClones(webSessionId, since);
  }

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    return this.jobStore.createWebSession(input);
  }

  async getWebSession(sessionId: string): Promise<WebSessionRecord | null> {
    return this.jobStore.getWebSession(sessionId);
  }

  async refreshWebSession(input: RefreshWebSessionInput): Promise<boolean> {
    return this.jobStore.refreshWebSession(input);
  }

  async deleteWebSession(sessionId: string): Promise<boolean> {
    return this.jobStore.deleteWebSession(sessionId);
  }

  async createWebSessionJob(
    input: CreateWebSessionJobInput,
  ): Promise<CreateWebSessionJobResult> {
    const result = await this.jobStore.createWebSessionJob(input);
    this.recordOperation('createWebSessionJob', result.outcome === 'created', 0, {
      outcome: result.outcome,
    });
    return result;
  }

  /** Atomically reserve a job for one worker. False means another owner won. */
  async claimJob(jobId: string, ownerId: string): Promise<boolean> {
    const claimed = await this.jobStore.claim(jobId, ownerId);
    this.recordOperation('claimJob', claimed, 0, { jobId });
    return claimed;
  }

  async updateJob(
    jobId: string,
    updates: Partial<DatabaseVoiceCloningJob>
  ): Promise<DatabaseVoiceCloningJob | null> {
    const startTime = Date.now();
    const updated = await this.jobStore.update(jobId, updates);

    this.recordOperation('updateJob', !!updated, Date.now() - startTime, {
      jobId,
      status: updates.status,
    });
    return updated;
  }

  async deleteJob(jobId: string): Promise<boolean> {
    const startTime = Date.now();
    const deleted = await this.jobStore.delete(jobId);

    this.recordOperation('deleteJob', deleted, Date.now() - startTime, {
      jobId,
    });
    return deleted;
  }

  async listJobs(
    options?: JobStoreListOptions
  ): Promise<DatabaseVoiceCloningJob[]> {
    const startTime = Date.now();
    const jobs = await this.jobStore.list(options);

    this.recordOperation('listJobs', true, Date.now() - startTime, {
      count: jobs.length,
      filters: options,
    });
    return jobs;
  }

  async addJobMetrics(
    metrics: Omit<VoiceCloningJobMetrics, 'createdAt'>
  ): Promise<void> {
    const fullMetrics: VoiceCloningJobMetrics = {
      ...metrics,
      createdAt: new Date(),
    };

    const existingMetrics = this.jobMetrics.get(metrics.jobId) || [];
    existingMetrics.push(fullMetrics);
    this.jobMetrics.set(metrics.jobId, existingMetrics);

    this.recordOperation('addJobMetrics', true, 0, { jobId: metrics.jobId });
  }

  async getJobMetrics(jobId: string): Promise<VoiceCloningJobMetrics[]> {
    const metrics = this.jobMetrics.get(jobId) || [];
    this.recordOperation('getJobMetrics', true, 0, {
      jobId,
      count: metrics.length,
    });
    return metrics;
  }

  async recordOperation(
    operation: string,
    success: boolean,
    durationMs: number,
    details?: Record<string, any>
  ): Promise<void> {
    const metric: VoiceCloningOperationMetrics = {
      operation,
      success,
      durationMs,
      timestamp: new Date(),
      details,
    };

    this.operationMetrics.push(metric);

    // Keep only last 1000 metrics in memory
    if (this.operationMetrics.length > 1000) {
      this.operationMetrics = this.operationMetrics.slice(-1000);
    }
  }

  async getOperationMetrics(options?: {
    operation?: string;
    fromDate?: Date;
    toDate?: Date;
    limit?: number;
  }): Promise<VoiceCloningOperationMetrics[]> {
    let metrics = [...this.operationMetrics];

    if (options?.operation) {
      metrics = metrics.filter((m) => m.operation === options.operation);
    }

    if (options?.fromDate) {
      metrics = metrics.filter((m) => m.timestamp >= options.fromDate!);
    }

    if (options?.toDate) {
      metrics = metrics.filter((m) => m.timestamp <= options.toDate!);
    }

    // Sort by timestamp (newest first)
    metrics.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    const limit = options?.limit || metrics.length;
    return metrics.slice(0, limit);
  }

  async getPerformanceStats(fromDate?: Date): Promise<{
    totalJobs: number;
    completedJobs: number;
    failedJobs: number;
    averageProcessingTimeMs: number;
    successRate: number;
    recentOperations: VoiceCloningOperationMetrics[];
  }> {
    const jobs = await this.listJobs();
    const now = new Date();
    const cutoffDate =
      fromDate || new Date(now.getTime() - 24 * 60 * 60 * 1000); // Last 24 hours by default

    const recentJobs = jobs.filter((job) => job.createdAt >= cutoffDate);
    const recentMetrics = this.operationMetrics.filter(
      (m) => m.timestamp >= cutoffDate
    );

    const completedJobs = recentJobs.filter(
      (job) => job.status === 'completed'
    ).length;
    const failedJobs = recentJobs.filter(
      (job) => job.status === 'failed'
    ).length;

    const completedJobMetrics = recentJobs
      .filter(
        (job) => job.status === 'completed' && job.startedAt && job.completedAt
      )
      .map((job) => job.completedAt!.getTime() - job.startedAt!.getTime());

    const averageProcessingTimeMs =
      completedJobMetrics.length > 0
        ? completedJobMetrics.reduce((sum, time) => sum + time, 0) /
          completedJobMetrics.length
        : 0;

    const successRate =
      recentJobs.length > 0 ? (completedJobs / recentJobs.length) * 100 : 100;

    return {
      totalJobs: recentJobs.length,
      completedJobs,
      failedJobs,
      averageProcessingTimeMs,
      successRate,
      recentOperations: recentMetrics.slice(-10), // Last 10 operations
    };
  }

  async cleanupOldJobs(maxAgeHours = 24): Promise<number> {
    const startTime = Date.now();
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - maxAgeHours);

    const oldJobs = (await this.listJobs()).filter(
      (job) => job.createdAt < cutoffTime
    );

    for (const job of oldJobs) {
      await this.jobStore.delete(job.id);
      this.jobMetrics.delete(job.id);
    }

    const duration = Date.now() - startTime;
    this.recordOperation('cleanupOldJobs', true, duration, {
      deletedCount: oldJobs.length,
      maxAgeHours,
    });

    this.logger.log(
      `Cleaned up ${oldJobs.length} voice cloning jobs older than ${maxAgeHours} hours`
    );
    return oldJobs.length;
  }
}
