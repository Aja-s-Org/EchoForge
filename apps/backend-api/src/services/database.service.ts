import { Inject, Injectable, Logger } from '@nestjs/common';
import { JOB_STORE } from '../jobs/job-store.factory.js';
import {
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreditBalance,
  AccountAllowanceInput,
  AccountAllowanceResult,
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  DailyUsage,
  DeleteOwnedJobOutcome,
  GrantCreditsInput,
  JobStore,
  ListOwnerJobsOptions,
  OwnerJobsPage,
  ListJobsOptions as JobStoreListOptions,
  NewVoiceJob,
  RefreshWebSessionInput,
  VoiceJob,
  WebSessionRecord,
} from '../jobs/job-store.js';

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

  /**
   * Count one use of an account allowance (#116). Stores without allowance
   * counters allow everything.
   */
  async takeAccountAllowance(
    input: AccountAllowanceInput
  ): Promise<AccountAllowanceResult> {
    if (!this.jobStore.takeAccountAllowance) {
      return { allowed: true, bucket: '' };
    }
    return this.jobStore.takeAccountAllowance(input);
  }

  async returnAccountAllowance(bucket: string): Promise<void> {
    if (!bucket || !this.jobStore.returnAccountAllowance) return;
    await this.jobStore.returnAccountAllowance(bucket);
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

  /** Current credit balances, in the order asked (#115). */
  async getCreditBalances(ids: string[]): Promise<CreditBalance[]> {
    return this.jobStore.getCreditBalances(ids);
  }

  /** Delete credit balances, leaving any with an open reservation (#116). */
  async deleteCreditBalances(ids: string[]): Promise<{ inUse: string[] }> {
    return this.jobStore.deleteCreditBalances(ids);
  }

  /** Raise a balance's allowance for its day, with a note (#117). */
  async grantCredits(input: GrantCreditsInput): Promise<CreditBalance> {
    return this.jobStore.grantCredits(input);
  }

  /** Settled usage per UTC day, in the order asked (#117). */
  async getDailyUsage(days: string[]): Promise<DailyUsage[]> {
    return this.jobStore.getDailyUsage(days);
  }

  /** The newest jobs across every caller (#117), without a table scan. */
  async listRecentJobs(limit: number): Promise<DatabaseVoiceCloningJob[]> {
    return this.jobStore.listRecentJobs(limit);
  }

  /** Fail a job only if it is still queued; null when it was not (#117). */
  async cancelQueuedJob(
    jobId: string,
    error: string,
    now?: Date
  ): Promise<DatabaseVoiceCloningJob | null> {
    return this.jobStore.cancelQueuedJob(jobId, error, now);
  }

  /** Write or delete an account's disabled marker (#117). */
  async setOwnerDisabled(ownerSub: string, disabled: boolean): Promise<void> {
    return this.jobStore.setOwnerDisabled(ownerSub, disabled);
  }

  /** Whether an admin disabled the account (#117), from a consistent read. */
  async isOwnerDisabled(ownerSub: string): Promise<boolean> {
    return this.jobStore.isOwnerDisabled(ownerSub);
  }

  /** Remove one user's per-user usage entries for the listed days (#116). */
  async deleteUserUsage(ownerSub: string, days: string[]): Promise<void> {
    return this.jobStore.deleteUserUsage(ownerSub, days);
  }

  /** Give an anonymous session's clones and spent credits to an account (#115). */
  async claimWebSession(
    input: ClaimWebSessionInput,
  ): Promise<ClaimWebSessionResult> {
    return this.jobStore.claimWebSession(input);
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

  /** One page of an account's clone history, newest first (#118). */
  async listOwnerJobs(
    ownerSub: string,
    options: ListOwnerJobsOptions
  ): Promise<OwnerJobsPage> {
    return this.jobStore.listOwnerJobs(ownerSub, options);
  }

  /** Delete a finished job only if the account owns it (#118). */
  async deleteOwnedJob(
    jobId: string,
    ownerSub: string
  ): Promise<DeleteOwnedJobOutcome> {
    const outcome = await this.jobStore.deleteOwnedJob(jobId, ownerSub);
    this.recordOperation('deleteOwnedJob', outcome === 'deleted', 0, {
      jobId,
      outcome,
    });
    return outcome;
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

  /**
   * Job counts and processing time since `fromDate` (default: the last 24
   * hours). The top-level figures are clones only; enhancement jobs (#162)
   * take far less time per job, so they are reported apart in `enhancements`.
   */
  async getPerformanceStats(fromDate?: Date): Promise<
    JobKindStats & {
      enhancements: JobKindStats;
      recentOperations: VoiceCloningOperationMetrics[];
    }
  > {
    const jobs = await this.listJobs();
    const now = new Date();
    const cutoffDate =
      fromDate || new Date(now.getTime() - 24 * 60 * 60 * 1000); // Last 24 hours by default

    const recentJobs = jobs.filter((job) => job.createdAt >= cutoffDate);
    const recentMetrics = this.operationMetrics.filter(
      (m) => m.timestamp >= cutoffDate
    );

    return {
      ...jobKindStats(recentJobs.filter((job) => job.kind !== 'enhance')),
      enhancements: jobKindStats(recentJobs.filter((job) => job.kind === 'enhance')),
      recentOperations: recentMetrics.slice(-10), // Last 10 operations
    };
  }
}

/** Counts and average processing time for one kind of job. */
export interface JobKindStats {
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  averageProcessingTimeMs: number;
  successRate: number;
}

function jobKindStats(jobs: DatabaseVoiceCloningJob[]): JobKindStats {
  const completedJobs = jobs.filter((job) => job.status === 'completed').length;
  const failedJobs = jobs.filter((job) => job.status === 'failed').length;
  const times = jobs.flatMap((job) =>
    job.status === 'completed' && job.startedAt && job.completedAt
      ? [job.completedAt.getTime() - job.startedAt.getTime()]
      : [],
  );
  return {
    totalJobs: jobs.length,
    completedJobs,
    failedJobs,
    averageProcessingTimeMs:
      times.length > 0 ? times.reduce((sum, time) => sum + time, 0) / times.length : 0,
    successRate: jobs.length > 0 ? (completedJobs / jobs.length) * 100 : 100,
  };
}
