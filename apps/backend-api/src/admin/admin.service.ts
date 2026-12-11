import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DatabaseService } from '../services/database.service.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import type { VoiceConsentExemption, VoiceConsentRecord } from '../config/voice-consent.js';
import { AdminUserRecord, AdminUsersService } from './admin-users.service.js';
import {
  creditDay,
  nextCreditReset,
  remainingCreditSeconds,
} from '../credits/credit-math.js';
import {
  creditsEnabled,
  translateCreditsError,
  userAccount,
} from '../credits/credit-policy.js';
import {
  CreditBalance,
  CreditGrant,
  GrantLimitError,
  OWNER_JOBS_MAX_LIMIT,
  VoiceJob,
  VoiceJobBackend,
  VoiceJobStatus,
} from '../jobs/job-store.js';

/** A clone as the admin tools list it (#117). Never includes the text. */
export interface AdminClone {
  jobId: string;
  status: VoiceJobStatus;
  backend: VoiceJobBackend;
  /** Who started it: a signed-in user, an anonymous tab, or an API key. */
  scope: 'account' | 'anonymous' | 'service';
  ownerSub?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** `enhance` for an enhancement job (#162); `clone` otherwise. */
  kind: 'clone' | 'enhance';
  /** An enhancement job's mode and the recording's declared length (#162). */
  enhancement?: { mode: string; durationSeconds: number; creditRate: number; fileName?: string };
  /** Characters of text cloned; 0 for an enhancement job. */
  textLength: number;
  /** Parts of a split clone (#52). */
  parts?: number;
  reservedSeconds?: number;
  chargedSeconds?: number;
  audioDurationMs?: number;
  estimatedTime?: number;
  error?: string;
  /**
   * The voice-consent record (#119): version, time, who accepted it and a
   * salted hash of their IP (never the IP). Absent on admin and API-key
   * clones, which are exempt, and on clones made before #119.
   */
  voiceConsent?: VoiceConsentRecord;
  /**
   * Why the clone needed no consent: `admin` or `api-key`. Absent with
   * `voiceConsent` too on a clone made before consent was recorded.
   */
  voiceConsentExempt?: VoiceConsentExemption;
}

/** A user's balance for today, as an admin sees it (#117). */
export interface AdminCredits {
  day: string;
  /** Admins have no allowance and are never refused. */
  unlimited: boolean;
  usedSeconds: number;
  /** The daily allowance before grants; absent when unlimited. */
  allowanceSeconds?: number;
  grantedSeconds: number;
  /** Allowance plus grants minus usage; absent when unlimited. */
  remainingSeconds?: number;
  resetsAt: string;
  grants: CreditGrant[];
}

export interface AdminUserDetail {
  user: AdminUserRecord & { admin: boolean };
  /** Absent where credits are switched off. */
  credits?: AdminCredits;
  recentClones: AdminClone[];
}

/**
 * Usage is settled, charged seconds: what finished clones were charged when
 * their reservation settled. Reservations still open, granted minutes and
 * refunded (failed or cancelled) clones are not usage.
 */
export interface AdminUsageReport {
  /** Oldest first, one entry per UTC day, today last. */
  /** `enhanceSeconds` is the part of the other two charged for enhancement (#162). */
  days: Array<{
    day: string;
    accountSeconds: number;
    anonymousSeconds: number;
    enhanceSeconds: number;
  }>;
  totals: { accountSeconds: number; anonymousSeconds: number; enhanceSeconds: number };
  topUsers: Array<{ sub: string; email?: string; seconds: number }>;
}

export const ADMIN_RECENT_USER_CLONES = 10;
export const ADMIN_TOP_USERS = 10;
/** Pages of a disabled user's history checked for queued clones. */
const CANCEL_SCAN_PAGES = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The second cancel pass waits this long, inside the request: the API runs
 * on Lambda, where work after the response is not guaranteed to run.
 */
export const DISABLE_RECHECK_MS = 2_000;

export const DISABLED_CANCEL_ERROR =
  'Cancelled: the account was disabled by an administrator';

/**
 * The admin tools (#117). The controller has already checked the admin role
 * on the server; this service trusts its caller.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  /** Wait before the second pass over a disabled user's queued clones. */
  cancelRecheckMs = DISABLE_RECHECK_MS;

  constructor(
    private readonly database: DatabaseService,
    private readonly users: AdminUsersService,
    @Optional() private readonly access?: AdminAccessService
  ) {}

  searchUsers(email: string): Promise<AdminUserRecord[]> {
    return this.users.search(email);
  }

  async getUser(sub: string, now = new Date()): Promise<AdminUserDetail> {
    const user = await this.users.require(sub);
    const admin = await this.users.isAdmin(sub);
    const [credits, recent] = await Promise.all([
      this.creditsFor(sub, admin, now),
      this.database.listOwnerJobs(sub, { limit: ADMIN_RECENT_USER_CLONES }),
    ]);
    return {
      user: { ...user, admin },
      ...(credits ? { credits } : {}),
      recentClones: recent.jobs.map(toAdminClone),
    };
  }

  /**
   * Disable the account and cancel its queued clones.
   *
   * 1. The store's disabled marker is written first. From then on the store
   *    refuses new clones owned by the account in the clone's own
   *    transaction, and the admin checks stop treating it as an admin, even
   *    though its ID token stays valid for up to 15 minutes.
   * 2. Cognito disables the account and signs it out everywhere.
   * 3. Queued clones are failed with `cancelQueuedJob`, which refunds their
   *    minutes in the same write and only applies while a job is still
   *    queued. A clone the dispatcher already sent to a worker finishes
   *    normally.
   *
   * The owner index is eventually consistent, so a clone committed just
   * before the marker could be missing from the first pass. The marker
   * means no clone can be added after it, so one more pass a moment later
   * catches those stragglers.
   */
  async disableUser(
    sub: string,
    actorSub: string | undefined
  ): Promise<{ user: AdminUserRecord; cancelledClones: number }> {
    if (actorSub && sub === actorSub) {
      throw new BadRequestException('You can’t disable your own account');
    }
    await this.users.require(sub);
    await this.database.setOwnerDisabled(sub, true);
    this.access?.remember(sub, true);
    try {
      await this.users.disable(sub);
    } catch (error) {
      // Cognito still has the account enabled: don't leave it half-disabled.
      await this.database.setOwnerDisabled(sub, false);
      this.access?.remember(sub, false);
      throw error;
    }
    let cancelledClones = await this.cancelQueuedClones(sub);
    if (this.cancelRecheckMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.cancelRecheckMs));
    }
    cancelledClones += await this.cancelQueuedClones(sub);
    this.logger.log(
      `Admin ${actorSub ?? 'unknown'} disabled an account; ${cancelledClones} queued clones cancelled`
    );
    return { user: await this.users.require(sub), cancelledClones };
  }

  async enableUser(
    sub: string,
    actorSub: string | undefined
  ): Promise<{ user: AdminUserRecord }> {
    await this.users.require(sub);
    await this.users.enable(sub);
    await this.database.setOwnerDisabled(sub, false);
    this.access?.remember(sub, false);
    this.logger.log(`Admin ${actorSub ?? 'unknown'} enabled an account`);
    return { user: await this.users.require(sub) };
  }

  /** Extra minutes for today, recorded on the balance with the note. */
  async grantCredits(
    sub: string,
    seconds: number,
    note: string | undefined,
    grantedBy: string,
    now = new Date()
  ): Promise<AdminCredits> {
    if (!creditsEnabled()) {
      throw new BadRequestException('Credits are switched off on this deployment');
    }
    await this.users.require(sub);
    const admin = await this.users.isAdmin(sub);
    const account = userAccount(sub, now, process.env, { admin });
    let balance: CreditBalance;
    try {
      balance = await this.database.grantCredits({
        account,
        seconds,
        ...(note ? { note } : {}),
        grantedBy,
        now,
      });
    } catch (error) {
      if (error instanceof GrantLimitError) {
        throw new ConflictException(error.message);
      }
      throw translateCreditsError(error);
    }
    // The note can hold anything; the log records only that there was one.
    this.logger.log(
      `Admin ${grantedBy} granted ${seconds} s for ${creditDay(now)} to an account` +
        (note ? ' (with a note)' : '')
    );
    return adminCredits(account.allowanceSeconds, balance, now);
  }

  /** Minutes per day for the last `days` days and the top users. */
  async usage(days: number, now = new Date()): Promise<AdminUsageReport> {
    const list = Array.from({ length: days }, (_, index) =>
      creditDay(new Date(now.getTime() - (days - 1 - index) * DAY_MS))
    );
    let usage;
    try {
      usage = await this.database.getDailyUsage(list);
    } catch (error) {
      throw translateCreditsError(error);
    }
    const totals = { accountSeconds: 0, anonymousSeconds: 0, enhanceSeconds: 0 };
    const perUser = new Map<string, number>();
    for (const day of usage) {
      totals.accountSeconds += day.accountSeconds;
      totals.anonymousSeconds += day.anonymousSeconds;
      totals.enhanceSeconds += day.enhanceSeconds ?? 0;
      for (const [sub, seconds] of Object.entries(day.users)) {
        perUser.set(sub, (perUser.get(sub) ?? 0) + seconds);
      }
    }
    const top = [...perUser.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, ADMIN_TOP_USERS);
    // At most ADMIN_TOP_USERS Cognito lookups. A failed one shows the sub
    // without an email instead of failing the report.
    let lookupFailures = 0;
    const topUsers = await Promise.all(
      top.map(async ([sub, seconds]) => {
        // A deleted account keeps no per-user usage (#116), but one deleted
        // before that, or a failed lookup, just has no email.
        const user = await this.users.get(sub).catch(() => {
          lookupFailures += 1;
          return null;
        });
        return { sub, ...(user?.email ? { email: user.email } : {}), seconds };
      })
    );
    if (lookupFailures > 0) {
      this.logger.warn(
        `Usage report: ${lookupFailures} of ${top.length} top-user lookups failed; shown without an email`
      );
    }
    return {
      days: usage.map(({ day, accountSeconds, anonymousSeconds, enhanceSeconds }) => ({
        day,
        accountSeconds,
        anonymousSeconds,
        enhanceSeconds: enhanceSeconds ?? 0,
      })),
      totals,
      topUsers,
    };
  }

  async recentClones(limit: number): Promise<AdminClone[]> {
    return (await this.database.listRecentJobs(limit)).map(toAdminClone);
  }

  async clone(jobId: string): Promise<AdminClone> {
    const job = await this.database.getJob(jobId);
    if (!job) throw new NotFoundException('No clone with that ID');
    return toAdminClone(job);
  }

  private async creditsFor(
    sub: string,
    admin: boolean,
    now: Date
  ): Promise<AdminCredits | undefined> {
    if (!creditsEnabled()) return undefined;
    const account = userAccount(sub, now, process.env, { admin });
    try {
      const [balance] = await this.database.getCreditBalances([account.id]);
      return adminCredits(account.allowanceSeconds, balance, now);
    } catch (error) {
      throw translateCreditsError(error);
    }
  }

  private async cancelQueuedClones(sub: string): Promise<number> {
    let cancelled = 0;
    let cursor: string | undefined;
    for (let page = 0; page < CANCEL_SCAN_PAGES; page += 1) {
      const result = await this.database.listOwnerJobs(sub, {
        limit: OWNER_JOBS_MAX_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      for (const job of result.jobs) {
        // The index snapshot may be stale; the store decides, atomically,
        // whether the job is still queued. Only those are counted.
        if (job.status !== 'queued') continue;
        const failed = await this.database.cancelQueuedJob(
          job.id,
          DISABLED_CANCEL_ERROR
        );
        if (failed) cancelled += 1;
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return cancelled;
  }
}

function adminCredits(
  allowanceSeconds: number | undefined,
  balance: CreditBalance | undefined,
  now: Date
): AdminCredits {
  const usedSeconds = Math.max(0, balance?.usedSeconds ?? 0);
  const grantedSeconds = balance?.grantedSeconds ?? 0;
  const unlimited = allowanceSeconds === undefined;
  return {
    day: creditDay(now),
    unlimited,
    usedSeconds,
    ...(unlimited ? {} : { allowanceSeconds }),
    grantedSeconds,
    ...(unlimited
      ? {}
      : {
          remainingSeconds: remainingCreditSeconds(
            usedSeconds,
            (allowanceSeconds ?? 0) + grantedSeconds
          ),
        }),
    resetsAt: nextCreditReset(now).toISOString(),
    grants: balance?.grants ?? [],
  };
}

export function toAdminClone(job: VoiceJob): AdminClone {
  const iso = (date: Date | undefined) =>
    date instanceof Date && !Number.isNaN(date.getTime())
      ? date.toISOString()
      : undefined;
  const startedAt = iso(job.startedAt);
  const completedAt = iso(job.completedAt);
  const parts = job.partTexts && job.partTexts.length > 1 ? job.partTexts.length : undefined;
  return {
    jobId: job.id,
    status: job.status,
    backend: job.backend ?? 'cpu',
    scope: job.ownerSub ? 'account' : job.webSessionId ? 'anonymous' : 'service',
    ...(job.ownerSub ? { ownerSub: job.ownerSub } : {}),
    createdAt: iso(job.createdAt) ?? new Date(0).toISOString(),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    kind: job.kind === 'enhance' ? 'enhance' : 'clone',
    ...(job.kind === 'enhance' && job.enhancement
      ? {
          enhancement: {
            mode: job.enhancement.mode,
            durationSeconds: job.enhancement.durationSeconds,
            creditRate: job.enhancement.creditRate,
            ...(job.enhancement.fileName ? { fileName: job.enhancement.fileName } : {}),
          },
        }
      : {}),
    textLength: job.transcription?.length ?? 0,
    ...(parts ? { parts } : {}),
    ...(job.credits ? { reservedSeconds: job.credits.reservedSeconds } : {}),
    ...(job.credits?.chargedSeconds !== undefined
      ? { chargedSeconds: job.credits.chargedSeconds }
      : {}),
    ...(job.audioDurationMs !== undefined
      ? { audioDurationMs: job.audioDurationMs }
      : {}),
    ...(job.estimatedTime !== undefined ? { estimatedTime: job.estimatedTime } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.voiceConsent ? { voiceConsent: { ...job.voiceConsent } } : {}),
    ...(job.voiceConsentExempt ? { voiceConsentExempt: job.voiceConsentExempt } : {}),
  };
}
