import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../services/database.service';
import type { VoiceConsentExemption, VoiceConsentRecord } from '../config/voice-consent';
import { AdminUserRecord, AdminUsersService } from './admin-users.service';
import {
  creditDay,
  nextCreditReset,
  remainingCreditSeconds,
} from '../credits/credit-math';
import {
  creditsEnabled,
  translateCreditsError,
  userAccount,
} from '../credits/credit-policy';
import {
  CreditBalance,
  CreditGrant,
  OWNER_JOBS_MAX_LIMIT,
  VoiceJob,
  VoiceJobBackend,
  VoiceJobStatus,
} from '../jobs/job-store';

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

export interface AdminUsageReport {
  /** Oldest first, one entry per UTC day, today last. */
  days: Array<{ day: string; accountSeconds: number; anonymousSeconds: number }>;
  totals: { accountSeconds: number; anonymousSeconds: number };
  topUsers: Array<{ sub: string; email?: string; seconds: number }>;
}

export const ADMIN_RECENT_USER_CLONES = 10;
export const ADMIN_TOP_USERS = 10;
/** Pages of a disabled user's history checked for queued clones. */
const CANCEL_SCAN_PAGES = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DISABLED_CANCEL_ERROR =
  'Cancelled: the account was disabled by an administrator';

/**
 * The admin tools (#117). The controller has already checked the admin role
 * on the server; this service trusts its caller.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly users: AdminUsersService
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
   * Disable the account and cancel its queued clones: they are marked
   * failed, which refunds their reserved minutes in the same store write.
   * Clones already dispatched to a worker finish normally.
   */
  async disableUser(
    sub: string,
    actorSub: string | undefined
  ): Promise<{ user: AdminUserRecord; cancelledClones: number }> {
    if (actorSub && sub === actorSub) {
      throw new BadRequestException('You can’t disable your own account');
    }
    await this.users.require(sub);
    await this.users.disable(sub);
    const cancelledClones = await this.cancelQueuedClones(sub);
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
    const totals = { accountSeconds: 0, anonymousSeconds: 0 };
    const perUser = new Map<string, number>();
    for (const day of usage) {
      totals.accountSeconds += day.accountSeconds;
      totals.anonymousSeconds += day.anonymousSeconds;
      for (const [sub, seconds] of Object.entries(day.users)) {
        perUser.set(sub, (perUser.get(sub) ?? 0) + seconds);
      }
    }
    const top = [...perUser.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, ADMIN_TOP_USERS);
    const topUsers = await Promise.all(
      top.map(async ([sub, seconds]) => {
        // A deleted account keeps its usage; it just has no email any more.
        const user = await this.users.get(sub).catch(() => null);
        return { sub, ...(user?.email ? { email: user.email } : {}), seconds };
      })
    );
    return {
      days: usage.map(({ day, accountSeconds, anonymousSeconds }) => ({
        day,
        accountSeconds,
        anonymousSeconds,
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
        if (job.status !== 'queued') continue;
        // The store re-reads the job; the dispatcher only starts queued jobs,
        // and the sweep frees a slot held by a job that became terminal.
        const updated = await this.database.updateJob(job.id, {
          status: 'failed',
          error: DISABLED_CANCEL_ERROR,
          completedAt: new Date(),
        });
        if (updated) cancelled += 1;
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
