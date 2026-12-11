import { Logger } from '@nestjs/common';
import { JobEvent } from './job-event.js';
import { activeSweepLimit, activeSweepLimitWarning } from './job-health.js';
import {
  VoiceJob,
  JobSlot,
  JobStore,
  ListJobsOptions,
  NewVoiceJob,
  DispatchReservation,
  EventApplication,
  SweepCandidates,
  SweepCutoffs,
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  RefreshWebSessionInput,
  WebSessionRecord,
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  claimTransition,
  cloneJob,
  countSlots,
  eventTransition,
  fitsUnderCap,
  jobTaskCount,
  filterAndPaginateJobs,
  generateJobId,
  makeVoiceJob,
  isRunningStatus,
  isWebJobActive,
  isTerminalStatus,
  isWorkerActiveStatus,
  webSessionLimitOutcome,
  DeleteOwnedJobOutcome,
  InvalidCursorError,
  ListOwnerJobsOptions,
  OwnerJobsPage,
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreditBalance,
  OWNED_VOICE_JOB_TTL_MS,
  creditChargeFor,
  isEnhanceJob,
  creditShortfall,
  AccountAllowanceInput,
  AccountAllowanceResult,
  accountAllowanceWindow,
  FailActiveJobInput,
  CreditGrant,
  DailyUsage,
  GrantCreditsInput,
  GrantLimitError,
  MAX_GRANTS_PER_BALANCE,
  creditUsageOf,
  usageDay,
} from './job-store.js';

interface MemoryBalance {
  used: number;
  claimedBy?: string;
  granted?: number;
  grants?: CreditGrant[];
}

interface MemoryHold {
  seconds: number;
  accountIds: string[];
}

/** Newest first, ties broken by ID so paging never skips or repeats a job. */
function newestFirst(
  a: Pick<VoiceJob, 'createdAt' | 'id'>,
  b: Pick<VoiceJob, 'createdAt' | 'id'>
): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function encodeMemoryCursor(job: VoiceJob): string {
  return Buffer.from(
    JSON.stringify({ c: job.createdAt.getTime(), i: job.id })
  ).toString('base64url');
}

function decodeMemoryCursor(
  cursor: string
): Pick<VoiceJob, 'createdAt' | 'id'> {
  try {
    const value = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { c?: unknown; i?: unknown };
    if (typeof value.c === 'number' && typeof value.i === 'string') {
      return { createdAt: new Date(value.c), id: value.i };
    }
  } catch {
    // Fall through.
  }
  throw new InvalidCursorError();
}

/** Local/test implementation. Mutations are synchronous so claims are atomic. */
export class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, VoiceJob>();
  private readonly slots = new Map<string, JobSlot>();
  private readonly webSessions = new Map<string, WebSessionRecord>();
  /** Credit balances by account ID (#115); there is no TTL in memory. */
  private readonly balances = new Map<string, MemoryBalance>();
  /** Unsettled credit reservations by job ID (#115). */
  private readonly holds = new Map<string, MemoryHold>();
  /** Account allowance counters (#116); never expire here. */
  private readonly allowances = new Map<string, number>();
  /** Daily usage aggregates by UTC day (#117). */
  private readonly usage = new Map<string, DailyUsage>();
  /** Accounts an admin disabled (#117): their new clones are refused. */
  private readonly disabledOwners = new Set<string>();

  constructor(
    private readonly options: {
      idGenerator?: () => string;
      ttlMs?: number;
    } = {}
  ) {}

  async create(input: NewVoiceJob): Promise<VoiceJob> {
    const job = makeVoiceJob(input, {
      id: (this.options.idGenerator ?? generateJobId)(),
      ttlMs: this.options.ttlMs,
    });
    this.jobs.set(job.id, job);
    return cloneJob(job);
  }

  async get(jobId: string): Promise<VoiceJob | null> {
    const job = this.jobs.get(jobId);
    return job ? cloneJob(job) : null;
  }

  async claim(jobId: string, ownerId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return false;
    }

    const patch = claimTransition(job, ownerId);
    if (!patch) {
      return false;
    }

    this.jobs.set(jobId, { ...job, ...patch });
    return true;
  }

  async update(
    jobId: string,
    patch: Partial<VoiceJob>
  ): Promise<VoiceJob | null> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return null;
    }

    let updated: VoiceJob = {
      ...job,
      ...patch,
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: new Date(),
    };
    if (!isTerminalStatus(job.status) && isTerminalStatus(updated.status)) {
      updated = this.settleHold(jobId, updated);
    }
    this.jobs.set(jobId, updated);
    return cloneJob(updated);
  }

  async delete(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    this.settleHold(jobId, job);
    return this.jobs.delete(jobId);
  }

  async list(options: ListJobsOptions = {}): Promise<VoiceJob[]> {
    return filterAndPaginateJobs([...this.jobs.values()], options).map(
      cloneJob
    );
  }

  async listOwnerJobs(
    ownerSub: string,
    options: ListOwnerJobsOptions
  ): Promise<OwnerJobsPage> {
    const after = options.cursor ? decodeMemoryCursor(options.cursor) : undefined;
    const now = Date.now();
    const owned = [...this.jobs.values()]
      .filter((job) => job.ownerSub === ownerSub)
      .filter((job) => job.expiresAt.getTime() > now)
      .sort(newestFirst)
      .filter((job) => !after || newestFirst(job, after) > 0);
    const page = owned.slice(0, options.limit);
    const last = page[page.length - 1];
    return {
      jobs: page.map(cloneJob),
      ...(owned.length > page.length && last
        ? { nextCursor: encodeMemoryCursor(last) }
        : {}),
    };
  }

  async deleteOwnedJob(
    jobId: string,
    ownerSub: string
  ): Promise<DeleteOwnedJobOutcome> {
    const job = this.jobs.get(jobId);
    if (!job || job.ownerSub !== ownerSub) return 'not-found';
    if (!isTerminalStatus(job.status)) return 'active';
    this.settleHold(jobId, job);
    this.jobs.delete(jobId);
    return 'deleted';
  }

  async countRunning(): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (isRunningStatus(job.status)) {
        count += 1;
      }
    }
    return count;
  }

  async countActiveWebSessionJobs(webSessionId: string): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.webSessionId === webSessionId && isWebJobActive(job.status)) {
        count += 1;
      }
    }
    return count;
  }

  async countWebSessionClones(webSessionId: string, since: Date): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (
        job.webSessionId === webSessionId &&
        job.createdAt.getTime() >= since.getTime()
      ) {
        count += 1;
      }
    }
    return count;
  }

  async countWebSessionsByIp(clientIp: string, since: Date): Promise<number> {
    return this.recentSessionsByIp(clientIp, since).length;
  }

  private recentSessionsByIp(clientIp: string, since: Date): WebSessionRecord[] {
    return [...this.webSessions.values()].filter(
      (record) =>
        record.clientIp === clientIp &&
        record.createdAt.getTime() >= since.getTime(),
    );
  }

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    // No await between the count and the insert: concurrent calls in one
    // process cannot all observe an empty window.
    if (this.recentSessionsByIp(input.clientIp, input.rateLimitSince).length >= input.maxPerIp) {
      return false;
    }
    this.webSessions.set(input.sessionId, {
      sessionId: input.sessionId,
      clientIp: input.clientIp,
      createdAt: new Date(input.createdAt),
      expiresAt: new Date(input.expiresAt),
    });
    return true;
  }

  async getWebSession(sessionId: string): Promise<WebSessionRecord | null> {
    const record = this.webSessions.get(sessionId);
    return record ? { ...record, createdAt: new Date(record.createdAt), expiresAt: new Date(record.expiresAt) } : null;
  }

  async refreshWebSession(input: RefreshWebSessionInput): Promise<boolean> {
    const record = this.webSessions.get(input.sessionId);
    if (!record || record.expiresAt.getTime() < input.notBefore.getTime()) {
      return false;
    }
    this.webSessions.set(input.sessionId, {
      ...record,
      expiresAt: new Date(input.expiresAt),
    });
    return true;
  }

  async deleteWebSession(sessionId: string): Promise<boolean> {
    return this.webSessions.delete(sessionId);
  }

  async takeAccountAllowance(
    input: AccountAllowanceInput
  ): Promise<AccountAllowanceResult> {
    const { bucket, retryAfterSeconds } = accountAllowanceWindow(input);
    const used = this.allowances.get(bucket) ?? 0;
    if (used >= input.max) return { allowed: false, retryAfterSeconds };
    this.allowances.set(bucket, used + 1);
    return { allowed: true, bucket };
  }

  async returnAccountAllowance(bucket: string): Promise<void> {
    const used = this.allowances.get(bucket) ?? 0;
    if (used > 0) this.allowances.set(bucket, used - 1);
  }

  async createWebSessionJob(
    input: CreateWebSessionJobInput,
  ): Promise<CreateWebSessionJobResult> {
    // Synchronous check-and-insert; no await yields to another request here.
    const jobs = [...this.jobs.values()].filter(
      (job) => job.webSessionId === input.webSessionId,
    );
    const outcome = webSessionLimitOutcome(jobs, input);
    if (outcome) return { outcome };
    if (input.ownerSub && this.disabledOwners.has(input.ownerSub)) {
      return { outcome: 'owner-disabled' };
    }

    const reservation = input.creditReservation;
    if (reservation) {
      const balances = this.readBalances(
        reservation.accounts.map((account) => account.id)
      );
      // A claimed session balance is closed to new reservations.
      const claimed = balances.find((balance) => balance.claimedBy);
      if (claimed?.claimedBy) {
        return { outcome: 'session-claimed', claimedBy: claimed.claimedBy };
      }
      if (creditShortfall(reservation, balances).length > 0) {
        return { outcome: 'insufficient-credits', balances };
      }
    }

    const job = makeVoiceJob(
      {
        ...input,
        ...(reservation
          ? { credits: { reservedSeconds: reservation.seconds } }
          : {}),
      },
      {
        id: (this.options.idGenerator ?? generateJobId)(),
        ttlMs: this.options.ttlMs,
        now: input.now,
      }
    );
    if (reservation) {
      for (const account of reservation.accounts) {
        this.addUsage(account.id, reservation.seconds);
      }
      this.holds.set(job.id, {
        seconds: reservation.seconds,
        accountIds: reservation.accounts.map((account) => account.id),
      });
    }
    this.jobs.set(job.id, job);
    return { outcome: 'created', job: cloneJob(job) };
  }

  async getCreditBalances(ids: string[]): Promise<CreditBalance[]> {
    return this.readBalances(ids);
  }

  async deleteCreditBalances(ids: string[]): Promise<{ inUse: string[] }> {
    const inUse: string[] = [];
    for (const id of ids) {
      const held = [...this.holds.values()].some((hold) =>
        hold.accountIds.includes(id)
      );
      if (held) inUse.push(id);
      else this.balances.delete(id);
    }
    return { inUse };
  }

  async claimWebSession(
    input: ClaimWebSessionInput
  ): Promise<ClaimWebSessionResult> {
    const session = this.balances.get(input.sessionAccountId);
    if (session?.claimedBy && session.claimedBy !== input.ownerSub) {
      return { outcome: 'claimed-by-other' };
    }
    const sessionJobs = [...this.jobs.values()].filter(
      (job) => job.webSessionId === input.webSessionId
    );

    let transferredSeconds = 0;
    if (!session?.claimedBy) {
      transferredSeconds = Math.max(0, session?.used ?? 0);
      this.balances.set(input.sessionAccountId, {
        used: session?.used ?? 0,
        claimedBy: input.ownerSub,
      });
      this.addUsage(input.ownerAccount.id, transferredSeconds);
      // Every reservation still charged to the session settles against the
      // account from now on, whichever job it belongs to.
      for (const hold of this.holds.values()) {
        hold.accountIds = hold.accountIds.map((id) =>
          id === input.sessionAccountId ? input.ownerAccount.id : id
        );
      }
    }

    let moved = 0;
    for (const job of sessionJobs) {
      if (job.ownerSub) continue;
      this.jobs.set(job.id, {
        ...job,
        ownerSub: input.ownerSub,
        expiresAt: new Date(job.createdAt.getTime() + OWNED_VOICE_JOB_TTL_MS),
        updatedAt: new Date(),
      });
      moved += 1;
    }
    return { outcome: 'claimed', jobs: moved, transferredSeconds, complete: true };
  }

  async settleTerminalCredits(): Promise<number> {
    let settled = 0;
    for (const jobId of [...this.holds.keys()]) {
      const job = this.jobs.get(jobId) ?? null;
      if (job && !isTerminalStatus(job.status)) continue;
      const updated = this.settleHold(jobId, job);
      if (job && updated) this.jobs.set(jobId, updated);
      settled += 1;
    }
    return settled;
  }

  async grantCredits(input: GrantCreditsInput): Promise<CreditBalance> {
    const id = input.account.id;
    const balance = this.balances.get(id) ?? { used: 0 };
    if ((balance.grants?.length ?? 0) >= MAX_GRANTS_PER_BALANCE) {
      throw new GrantLimitError();
    }
    const grant: CreditGrant = {
      seconds: input.seconds,
      ...(input.note ? { note: input.note } : {}),
      grantedBy: input.grantedBy,
      at: (input.now ?? new Date()).toISOString(),
    };
    this.balances.set(id, {
      ...balance,
      granted: (balance.granted ?? 0) + input.seconds,
      grants: [...(balance.grants ?? []), grant],
    });
    return this.readBalances([id])[0]!;
  }

  async getDailyUsage(days: string[]): Promise<DailyUsage[]> {
    return days.map((day) => {
      const usage = this.usage.get(day);
      return usage
        ? { ...usage, users: { ...usage.users } }
        : { day, accountSeconds: 0, anonymousSeconds: 0, users: {} };
    });
  }

  async listRecentJobs(limit: number): Promise<VoiceJob[]> {
    return [...this.jobs.values()]
      .sort(newestFirst)
      .slice(0, Math.max(0, limit))
      .map(cloneJob);
  }

  async cancelQueuedJob(
    jobId: string,
    error: string,
    now: Date = new Date()
  ): Promise<VoiceJob | null> {
    // Synchronous check-and-write: the dispatcher cannot move the job between.
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'queued') return null;
    const updated = this.settleHold(jobId, {
      ...job,
      status: 'failed' as const,
      error,
      completedAt: now,
      updatedAt: now,
    });
    this.jobs.set(jobId, updated);
    return cloneJob(updated);
  }

  async setOwnerDisabled(ownerSub: string, disabled: boolean): Promise<void> {
    if (disabled) this.disabledOwners.add(ownerSub);
    else this.disabledOwners.delete(ownerSub);
  }

  async isOwnerDisabled(ownerSub: string): Promise<boolean> {
    return this.disabledOwners.has(ownerSub);
  }

  async deleteUserUsage(ownerSub: string, days: string[]): Promise<void> {
    for (const day of days) {
      delete this.usage.get(day)?.users[ownerSub];
    }
  }

  private readBalances(ids: string[]): CreditBalance[] {
    return ids.map((id) => {
      const balance = this.balances.get(id);
      return {
        id,
        usedSeconds: balance?.used ?? 0,
        ...(balance?.claimedBy ? { claimedBy: balance.claimedBy } : {}),
        ...(balance?.granted ? { grantedSeconds: balance.granted } : {}),
        ...(balance?.grants?.length
          ? { grants: balance.grants.map((grant) => ({ ...grant })) }
          : {}),
      };
    });
  }

  /** Add a settled charge to its day's usage aggregate (#117). */
  private recordUsage(accountIds: string[], seconds: number, enhance = false): void {
    if (seconds <= 0) return;
    const day = usageDay();
    const usage = this.usage.get(day) ?? {
      day,
      accountSeconds: 0,
      anonymousSeconds: 0,
      users: {},
    };
    const { scope, ownerSub } = creditUsageOf(accountIds);
    if (scope === 'account') {
      usage.accountSeconds += seconds;
      if (ownerSub) usage.users[ownerSub] = (usage.users[ownerSub] ?? 0) + seconds;
    } else {
      usage.anonymousSeconds += seconds;
    }
    if (enhance) usage.enhanceSeconds = (usage.enhanceSeconds ?? 0) + seconds;
    this.usage.set(day, usage);
  }

  private addUsage(id: string, seconds: number): void {
    const balance = this.balances.get(id) ?? { used: 0 };
    this.balances.set(id, { ...balance, used: balance.used + seconds });
  }

  /**
   * Settle the job's reservation, if it still has one: charge a completed
   * job its real duration and refund anything else. The hold is removed in
   * the same synchronous step, so this happens exactly once per job.
   */
  private settleHold<T extends VoiceJob | null>(jobId: string, job: T): T {
    const hold = this.holds.get(jobId);
    if (!hold) return job;
    this.holds.delete(jobId);
    const charged = creditChargeFor(job, hold.seconds);
    for (const id of hold.accountIds) {
      this.addUsage(id, charged - hold.seconds);
    }
    this.recordUsage(hold.accountIds, charged, isEnhanceJob(job));
    if (!job) return job;
    return {
      ...job,
      credits: { reservedSeconds: hold.seconds, chargedSeconds: charged },
    };
  }

  async reserveDispatch(input: {
    jobId: string;
    maxConcurrent: number;
    maxConcurrentGpu?: number;
    leaseUntil: Date;
    now?: Date;
  }): Promise<DispatchReservation> {
    const job = this.jobs.get(input.jobId);
    if (!job) return { outcome: 'not-found' };
    if (job.status !== 'queued')
      return { outcome: 'already-active', job: cloneJob(job) };

    const backend = job.backend ?? 'cpu';
    const cap =
      backend === 'gpu'
        ? input.maxConcurrentGpu ?? DEFAULT_VOICE_GPU_MAX_CONCURRENT
        : input.maxConcurrent;
    const tasks = jobTaskCount(job);
    if (!fitsUnderCap(countSlots(Object.fromEntries(this.slots), backend, input.jobId), tasks, cap)) {
      return { outcome: 'at-cap', job: cloneJob(job) };
    }

    const now = input.now ?? new Date();
    this.slots.set(input.jobId, {
      leaseUntil: new Date(input.leaseUntil),
      backend,
      ...(tasks > 1 ? { tasks } : {}),
    });
    const updated = applyPatch(job, {
      status: 'dispatched',
      dispatchedAt: now,
      leaseUntil: input.leaseUntil,
      updatedAt: now,
    });
    this.jobs.set(input.jobId, updated);
    return { outcome: 'reserved', job: cloneJob(updated) };
  }

  async releaseDispatch(jobId: string): Promise<void> {
    this.slots.delete(jobId);
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'dispatched') return;

    this.jobs.set(
      jobId,
      applyPatch(job, {
        status: 'queued',
        dispatchedAt: undefined,
        leaseUntil: undefined,
        updatedAt: new Date(),
      })
    );
  }

  async rerouteQueuedJob(input: {
    jobId: string;
    estimatedTime: number;
    partTexts?: string[];
    reason: string;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (!job || job.status !== 'queued' || job.backend !== 'gpu') return false;
    this.jobs.set(
      input.jobId,
      applyPatch(job, {
        backend: 'cpu',
        estimatedTime: input.estimatedTime,
        partTexts: input.partTexts,
        metadata: {
          ...(job.metadata ?? {}),
          gpuFallback: {
            ...(isRecord(job.metadata?.['gpuFallback'])
              ? job.metadata?.['gpuFallback']
              : {}),
            reason: input.reason,
            used: true,
          },
        },
        updatedAt: new Date(),
      }),
    );
    return true;
  }

  async failQueuedJob(input: { jobId: string; error: string }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (!job || job.status !== 'queued') return false;
    const now = new Date();
    this.jobs.set(
      input.jobId,
      this.settleHold(
        input.jobId,
        applyPatch(job, {
          status: 'failed',
          error: input.error,
          completedAt: now,
          updatedAt: now,
        }),
      ),
    );
    // A web session's job limit counts active jobs, so failing it releases
    // the limit too.
    return true;
  }

  async applyEvent(event: JobEvent): Promise<EventApplication> {
    const job = this.jobs.get(event.jobId);
    if (!job) return { outcome: 'not-found' };

    const transition = eventTransition(job, event);
    if (!transition) {
      let reason: EventApplication['reason'];
      if (isTerminalStatus(job.status)) reason = 'terminal';
      else if (job.executionName !== event.executionName)
        reason = 'execution-mismatch';
      else reason = 'stale';
      return { outcome: 'ignored', reason, job: cloneJob(job) };
    }

    if (transition.releaseSlot) this.slots.delete(event.jobId);
    let updated = applyPatch(job, transition.patch);
    if (isTerminalStatus(updated.status)) {
      updated = this.settleHold(event.jobId, updated);
    }
    this.jobs.set(event.jobId, updated);
    return { outcome: 'applied', job: cloneJob(updated) };
  }

  async findSweepCandidates(cutoffs: SweepCutoffs): Promise<SweepCandidates> {
    const jobs = [...this.jobs.values()];
    return {
      staleRunning: jobs
        .filter((job) => {
          if (!isWorkerActiveStatus(job.status)) return false;
          const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
          return heartbeat.getTime() < cutoffs.heartbeatBefore.getTime();
        })
        .map(cloneJob),
      expiredDispatched: jobs
        .filter(
          (job) =>
            job.status === 'dispatched' &&
            job.leaseUntil !== undefined &&
            job.leaseUntil.getTime() <= cutoffs.leaseBefore.getTime()
        )
        .map(cloneJob),
      staleQueued: jobs
        .filter((job) => {
          if (job.status !== 'queued') return false;
          const lastPublish = job.lastQueuedPublishAt ?? job.createdAt;
          return lastPublish.getTime() <= cutoffs.queuedBefore.getTime();
        })
        .map(cloneJob),
      active: activeCandidates(jobs),
    };
  }

  async failActiveJob(input: FailActiveJobInput): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (!job || !isWorkerActiveStatus(job.status)) return false;
    if (!input.shouldFail(cloneJob(job))) return false;

    const now = input.now ?? new Date();
    this.slots.delete(input.jobId);
    this.jobs.set(
      input.jobId,
      this.settleHold(
        input.jobId,
        applyPatch(job, {
          status: 'failed',
          error: input.error,
          completedAt: now,
          updatedAt: now,
        })
      )
    );
    return true;
  }

  async claimNotification(jobId: string, now: Date = new Date()): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.notifiedAt) return false;
    if (job.status !== 'completed' && job.status !== 'failed') return false;
    this.jobs.set(jobId, { ...job, notifiedAt: new Date(now) });
    return true;
  }

  async releaseNotification(jobId: string, claimedAt: Date): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job?.notifiedAt?.getTime() !== claimedAt.getTime()) return;
    const released = { ...job };
    delete released.notifiedAt;
    this.jobs.set(jobId, released);
  }

  async failStaleRunning(input: {
    jobId: string;
    heartbeatBefore: Date;
    error: string;
    now?: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (!job || !isWorkerActiveStatus(job.status)) return false;

    const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
    if (heartbeat.getTime() >= input.heartbeatBefore.getTime()) return false;

    const now = input.now ?? new Date();
    this.slots.delete(input.jobId);
    this.jobs.set(
      input.jobId,
      this.settleHold(
        input.jobId,
        applyPatch(job, {
          status: 'failed',
          error: input.error,
          completedAt: now,
          updatedAt: now,
        })
      )
    );
    return true;
  }

  async requeueExpiredDispatch(input: {
    jobId: string;
    leaseBefore: Date;
    now?: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (
      !job ||
      job.status !== 'dispatched' ||
      !job.leaseUntil ||
      job.leaseUntil.getTime() > input.leaseBefore.getTime()
    ) {
      return false;
    }

    const now = input.now ?? new Date();
    this.slots.delete(input.jobId);
    this.jobs.set(
      input.jobId,
      applyPatch(job, {
        status: 'queued',
        dispatchedAt: undefined,
        leaseUntil: undefined,
        updatedAt: now,
      })
    );
    return true;
  }

  async markQueuedPublished(input: {
    jobId: string;
    publishedAt: Date;
    now?: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (!job || job.status !== 'queued') return false;

    this.jobs.set(
      input.jobId,
      applyPatch(job, {
        lastQueuedPublishAt: input.publishedAt,
        updatedAt: input.now ?? new Date(),
      })
    );
    return true;
  }

  async releaseTerminalSlots(): Promise<number> {
    let freed = 0;
    for (const jobId of [...this.slots.keys()]) {
      const job = this.jobs.get(jobId);
      if (!job || isTerminalStatus(job.status)) {
        this.slots.delete(jobId);
        freed += 1;
      }
    }
    return freed;
  }
}

const sweepLogger = new Logger('InMemoryJobStore');

/** Running jobs for the #132 sweep checks, oldest first and capped. */
function activeCandidates(jobs: VoiceJob[]): VoiceJob[] {
  const limit = activeSweepLimit();
  const active = jobs
    .filter((job) => isWorkerActiveStatus(job.status))
    .sort((a, b) => (a.startedAt ?? a.createdAt).getTime() - (b.startedAt ?? b.createdAt).getTime());
  if (active.length > limit) sweepLogger.warn(activeSweepLimitWarning(limit));
  return active.slice(0, limit).map(cloneJob);
}

/** Merge a patch, deleting fields explicitly set to `undefined`. */
function applyPatch(job: VoiceJob, patch: Partial<VoiceJob>): VoiceJob {
  const next: Record<string, unknown> = { ...job };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value instanceof Date ? new Date(value) : value;
  }
  return next as unknown as VoiceJob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
