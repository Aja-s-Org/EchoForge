import { Injectable, Logger } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  deleteCreditBalances,
  deleteUserUsage,
  getCreditBalances,
  getDailyUsage,
  grantCredits,
  isOwnerDisabled,
  setOwnerDisabled,
} from './dynamodb-credit-balances.js';
import { settleTerminalCredits } from './dynamodb-credit-settlement.js';
import {
  applyEvent,
  failQueuedJob,
  releaseDispatch,
  rerouteQueuedJob,
  reserveDispatch,
} from './dynamodb-dispatch.js';
import { DynamoJobDb } from './dynamodb-job-db.js';
import {
  cancelQueuedJob,
  claimJob,
  claimPart,
  countRunning,
  createJob,
  deleteJob,
  deleteOwnedJob,
  listJobs,
  listOwnerJobs,
  listRecentJobs,
  recordPartOutput,
  updateJob,
} from './dynamodb-job-operations.js';
import { getJob } from './dynamodb-job-reads.js';
import {
  claimNotification,
  failActiveJob,
  failStaleRunning,
  findSweepCandidates,
  markQueuedPublished,
  releaseNotification,
  releaseTerminalSlots,
  requeueExpiredDispatch,
} from './dynamodb-job-sweep.js';
import {
  claimWebSession,
  countActiveWebSessionJobs,
  countWebSessionClones,
  countWebSessionsByIp,
  createWebSession,
  createWebSessionJob,
  deleteWebSession,
  getWebSession,
  refreshWebSession,
  returnAccountAllowance,
  takeAccountAllowance,
} from './dynamodb-web-sessions.js';
import { JobEvent } from './job-event.js';
import {
  AccountAllowanceInput,
  AccountAllowanceResult,
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  CreditBalance,
  DailyUsage,
  DeleteOwnedJobOutcome,
  DispatchReservation,
  EventApplication,
  FailActiveJobInput,
  generateJobId,
  GrantCreditsInput,
  JobStore,
  ListJobsOptions,
  ListOwnerJobsOptions,
  NewVoiceJob,
  OwnerJobsPage,
  RefreshWebSessionInput,
  SweepCandidates,
  SweepCutoffs,
  VOICE_JOB_TTL_MS,
  VoiceJob,
  WebSessionRecord,
} from './job-store.js';

export { OWNER_INDEX } from './dynamodb-job-operations.js';

export interface DynamoDBJobStoreOptions {
  tableName?: string;
  webSessionsTableName?: string;
  endpoint?: string;
  region?: string;
  ttlMs?: number;
  idGenerator?: () => string;
  client?: DynamoDBDocumentClient;
}

/**
 * DynamoDB implementation of the shared job store.
 *
 * Every mutable item has an internal `_version`. Writes read the item, decide
 * the patch from that snapshot, then require the version to be unchanged. A
 * loser retries with a fresh snapshot, which makes claims, event ordering,
 * part claims and session limits atomic even under parallel API workers.
 * Dispatch slots use numeric counter items updated with an arithmetic `ADD`
 * and a condition, in the same transaction as the job status write.
 */
@Injectable()
export class DynamoDBJobStore implements JobStore {
  private readonly logger = new Logger(DynamoDBJobStore.name);
  private readonly client: DynamoDBDocumentClient;
  private readonly db: DynamoJobDb;

  constructor(options: DynamoDBJobStoreOptions = {}) {
    if (options.client) {
      this.client = options.client;
    } else {
      const base = new DynamoDBClient({
        region: options.region ?? process.env['AWS_REGION'] ?? 'us-west-2',
        endpoint: options.endpoint ?? process.env['DYNAMODB_ENDPOINT'],
      });
      this.client = DynamoDBDocumentClient.from(base, {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
    this.db = {
      client: this.client,
      tableName: options.tableName ?? 'echoforge-voice-jobs',
      webSessionsTableName:
        options.webSessionsTableName ?? 'echoforge-web-sessions',
      ttlMs: options.ttlMs ?? VOICE_JOB_TTL_MS,
      idGenerator: options.idGenerator ?? generateJobId,
      logger: this.logger,
    };
  }

  async create(input: NewVoiceJob): Promise<VoiceJob> {
    return createJob(this.db, input);
  }

  async get(jobId: string): Promise<VoiceJob | null> {
    return getJob(this.db, jobId);
  }

  async claim(jobId: string, ownerId: string): Promise<boolean> {
    return claimJob(this.db, jobId, ownerId);
  }

  async update(
    jobId: string,
    patch: Partial<VoiceJob>
  ): Promise<VoiceJob | null> {
    return updateJob(this.db, jobId, patch);
  }

  async delete(jobId: string): Promise<boolean> {
    return deleteJob(this.db, jobId);
  }

  async list(options: ListJobsOptions = {}): Promise<VoiceJob[]> {
    return listJobs(this.db, options);
  }

  async listOwnerJobs(
    ownerSub: string,
    options: ListOwnerJobsOptions
  ): Promise<OwnerJobsPage> {
    return listOwnerJobs(this.db, ownerSub, options);
  }

  async deleteOwnedJob(
    jobId: string,
    ownerSub: string
  ): Promise<DeleteOwnedJobOutcome> {
    return deleteOwnedJob(this.db, jobId, ownerSub);
  }

  async countRunning(): Promise<number> {
    return countRunning(this.db);
  }

  async countActiveWebSessionJobs(webSessionId: string): Promise<number> {
    return countActiveWebSessionJobs(this.db, webSessionId);
  }

  async countWebSessionClones(
    webSessionId: string,
    since: Date
  ): Promise<number> {
    return countWebSessionClones(this.db, webSessionId, since);
  }

  async countWebSessionsByIp(clientIp: string, since: Date): Promise<number> {
    return countWebSessionsByIp(this.db, clientIp, since);
  }

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    return createWebSession(this.db, input);
  }

  async getWebSession(sessionId: string): Promise<WebSessionRecord | null> {
    return getWebSession(this.db, sessionId);
  }

  async refreshWebSession(input: RefreshWebSessionInput): Promise<boolean> {
    return refreshWebSession(this.db, input);
  }

  async deleteWebSession(sessionId: string): Promise<boolean> {
    return deleteWebSession(this.db, sessionId);
  }

  async takeAccountAllowance(
    input: AccountAllowanceInput
  ): Promise<AccountAllowanceResult> {
    return takeAccountAllowance(this.db, input);
  }

  async returnAccountAllowance(bucket: string): Promise<void> {
    return returnAccountAllowance(this.db, bucket);
  }

  async createWebSessionJob(
    input: CreateWebSessionJobInput
  ): Promise<CreateWebSessionJobResult> {
    return createWebSessionJob(this.db, input);
  }

  async reserveDispatch(input: {
    jobId: string;
    maxConcurrent: number;
    maxConcurrentGpu?: number;
    leaseUntil: Date;
    now?: Date;
  }): Promise<DispatchReservation> {
    return reserveDispatch(this.db, input);
  }

  async releaseDispatch(jobId: string): Promise<void> {
    return releaseDispatch(this.db, jobId);
  }

  async rerouteQueuedJob(input: {
    jobId: string;
    estimatedTime: number;
    partTexts?: string[];
    reason: string;
  }): Promise<boolean> {
    return rerouteQueuedJob(this.db, input);
  }

  async failQueuedJob(input: { jobId: string; error: string }): Promise<boolean> {
    return failQueuedJob(this.db, input);
  }

  async applyEvent(event: JobEvent): Promise<EventApplication> {
    return applyEvent(this.db, event);
  }

  async findSweepCandidates(cutoffs: SweepCutoffs): Promise<SweepCandidates> {
    return findSweepCandidates(this.db, cutoffs);
  }

  async failActiveJob(input: FailActiveJobInput): Promise<boolean> {
    return failActiveJob(this.db, input);
  }

  async claimNotification(jobId: string, now: Date = new Date()): Promise<boolean> {
    return claimNotification(this.db, jobId, now);
  }

  async releaseNotification(jobId: string, claimedAt: Date): Promise<void> {
    return releaseNotification(this.db, jobId, claimedAt);
  }

  async failStaleRunning(input: {
    jobId: string;
    heartbeatBefore: Date;
    error: string;
    now?: Date;
  }): Promise<boolean> {
    return failStaleRunning(this.db, input);
  }

  async requeueExpiredDispatch(input: {
    jobId: string;
    leaseBefore: Date;
    now?: Date;
  }): Promise<boolean> {
    return requeueExpiredDispatch(this.db, input);
  }

  async markQueuedPublished(input: {
    jobId: string;
    publishedAt: Date;
    now?: Date;
  }): Promise<boolean> {
    return markQueuedPublished(this.db, input);
  }

  async releaseTerminalSlots(): Promise<number> {
    return releaseTerminalSlots(this.db);
  }

  async getCreditBalances(ids: string[]): Promise<CreditBalance[]> {
    return getCreditBalances(this.db, ids);
  }

  async grantCredits(input: GrantCreditsInput): Promise<CreditBalance> {
    return grantCredits(this.db, input);
  }

  async getDailyUsage(days: string[]): Promise<DailyUsage[]> {
    return getDailyUsage(this.db, days);
  }

  async deleteUserUsage(ownerSub: string, days: string[]): Promise<void> {
    return deleteUserUsage(this.db, ownerSub, days);
  }

  async setOwnerDisabled(ownerSub: string, disabled: boolean): Promise<void> {
    return setOwnerDisabled(this.db, ownerSub, disabled);
  }

  async isOwnerDisabled(ownerSub: string): Promise<boolean> {
    return isOwnerDisabled(this.db, ownerSub);
  }

  async cancelQueuedJob(
    jobId: string,
    error: string,
    now: Date = new Date()
  ): Promise<VoiceJob | null> {
    return cancelQueuedJob(this.db, jobId, error, now);
  }

  async listRecentJobs(limit: number): Promise<VoiceJob[]> {
    return listRecentJobs(this.db, limit);
  }

  async deleteCreditBalances(ids: string[]): Promise<{ inUse: string[] }> {
    return deleteCreditBalances(this.db, ids);
  }

  async claimWebSession(
    input: ClaimWebSessionInput
  ): Promise<ClaimWebSessionResult> {
    return claimWebSession(this.db, input);
  }

  async settleTerminalCredits(): Promise<number> {
    return settleTerminalCredits(this.db);
  }

  async claimPart(
    jobId: string,
    ownerId: string,
    part: number
  ): Promise<boolean> {
    return claimPart(this.db, jobId, ownerId, part);
  }

  async recordPartOutput(
    jobId: string,
    part: number,
    outputFile: string
  ): Promise<boolean> {
    return recordPartOutput(this.db, jobId, part, outputFile);
  }
}
