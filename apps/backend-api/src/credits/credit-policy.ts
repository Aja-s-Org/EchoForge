import {
  HttpException,
  HttpStatus,
  NotImplementedException,
} from '@nestjs/common';
import {
  CreditAccount,
  CreditBalance,
  CreditsUnsupportedError,
} from '../jobs/job-store.js';
import { ipLimitKey } from '../config/ip-limit-key.js';
import { getWebSessionMaxAgeSeconds } from '../config/web-session.config.js';
import {
  creditBalanceExpiresAt,
  creditDay,
  formatCreditMinutes,
  nextCreditReset,
  remainingCreditSeconds,
} from './credit-math.js';

/** Signed-in users: 15 minutes of audio a day, reset at 00:00 UTC (#115). */
export const DEFAULT_USER_DAILY_MINUTES = 15;
/** Anonymous web sessions, and each IP per day: 5 minutes (#115). */
export const DEFAULT_ANONYMOUS_MINUTES = 5;

/** Error code of the 402 a clone gets when its estimate exceeds the balance. */
export const INSUFFICIENT_CREDITS_CODE = 'InsufficientCredits';

type Env = Record<string, string | undefined>;

/** Who is asking, as far as credits care. */
export interface CreditIdentity {
  /** Present for web-app requests; API-key clients have none and no credits. */
  webSessionId?: string;
  /** Cognito `sub` of a signed-in user (from X-Account-Token). */
  ownerSub?: string;
  /** Anonymous visitors are also capped per IP per day. */
  clientIp?: string;
  /**
   * The signed-in user is an admin (#117): unlimited, usage still recorded.
   * Ignored without `ownerSub`. Set it from `isAdmin(request.user.account)`.
   */
  admin?: boolean;
}

export interface CreditPlan {
  scope: 'account' | 'anonymous';
  /** Every balance a clone draws on; all of them must have room. */
  accounts: CreditAccount[];
}

/**
 * `VOICE_CREDITS_ENABLED=false` turns credits off entirely. They are on by
 * default; a deployment whose store has no credit support must turn them off
 * to keep web clones working.
 */
export function creditsEnabled(env: Env = process.env): boolean {
  return (env['VOICE_CREDITS_ENABLED'] ?? '').trim().toLowerCase() !== 'false';
}

function minutesEnv(env: Env, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function userDailyAllowanceSeconds(env: Env = process.env): number {
  return Math.round(
    minutesEnv(
      env,
      'VOICE_CREDITS_USER_DAILY_MINUTES',
      DEFAULT_USER_DAILY_MINUTES
    ) * 60
  );
}

export function anonymousAllowanceSeconds(env: Env = process.env): number {
  return Math.round(
    minutesEnv(
      env,
      'VOICE_CREDITS_ANONYMOUS_MINUTES',
      DEFAULT_ANONYMOUS_MINUTES
    ) * 60
  );
}

/** The balance of an anonymous web session; it does not reset daily. */
export function sessionAccountId(webSessionId: string): string {
  return `session:${webSessionId}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * TTL for a session balance first written at `now`: a day past the longest
 * a web session can live from then (WEB_SESSION_MAX_AGE_SECONDS). The store
 * sets it only when the item is created, which is never before the session
 * was, so the tab's allowance never resets and `claimedBy` is never lost
 * while the session can still be used.
 */
export function sessionBalanceExpiresAt(now: Date = new Date()): Date {
  return new Date(
    now.getTime() + getWebSessionMaxAgeSeconds() * 1000 + DAY_MS
  );
}

/** An anonymous visitor's balance for today, keyed by IP (IPv6: its /64). */
export function ipAccountId(clientIp: string, day: string): string {
  return `ip:${ipLimitKey(clientIp)}:${day}`;
}

/** The balance ID of a signed-in user's day, e.g. `user:<sub>:2026-12-06`. */
export function userAccountId(ownerSub: string, day: string): string {
  return `user:${ownerSub}:${day}`;
}

/**
 * A signed-in user's balance for today. An admin's (#117, `isAdmin` in
 * auth/admin-role.ts) has no allowance: the store still records every
 * second they use, but never refuses a clone for credits.
 */
export function userAccount(
  ownerSub: string,
  now: Date = new Date(),
  env: Env = process.env,
  options: { admin?: boolean } = {}
): CreditAccount {
  const day = creditDay(now);
  return {
    id: userAccountId(ownerSub, day),
    ...(options.admin
      ? {}
      : { allowanceSeconds: userDailyAllowanceSeconds(env) }),
    expiresAt: creditBalanceExpiresAt(day),
  };
}

/**
 * The one place that decides which balances a clone draws on, and how large
 * they are. Returns null when credits do not apply: service API-key clients
 * (no web session) and deployments with credits switched off.
 */
export function creditPlanFor(
  identity: CreditIdentity,
  now: Date = new Date(),
  env: Env = process.env
): CreditPlan | null {
  if (!creditsEnabled(env) || !identity.webSessionId) return null;
  if (identity.ownerSub) {
    return {
      scope: 'account',
      accounts: [
        userAccount(identity.ownerSub, now, env, {
          admin: identity.admin === true,
        }),
      ],
    };
  }
  const day = creditDay(now);
  const allowanceSeconds = anonymousAllowanceSeconds(env);
  return {
    scope: 'anonymous',
    accounts: [
      {
        id: sessionAccountId(identity.webSessionId),
        allowanceSeconds,
        expiresAt: sessionBalanceExpiresAt(now),
      },
      // A new tab is a new session, but not a new IP: this keeps the cap.
      ...(identity.clientIp
        ? [
            {
              id: ipAccountId(identity.clientIp, day),
              allowanceSeconds,
              expiresAt: creditBalanceExpiresAt(day),
            },
          ]
        : []),
    ],
  };
}

/** What the web app shows: GET /voice/credits. */
export interface CreditSummary {
  scope: 'account' | 'anonymous' | 'service';
  /** True for API-key clients (no credits) and admins (#117). */
  unlimited: boolean;
  /** Today's allowance, including any minutes an admin granted (#117). */
  allowanceSeconds?: number;
  /** Part of `allowanceSeconds` an admin granted for today (#117). */
  grantedSeconds?: number;
  usedSeconds?: number;
  remainingSeconds?: number;
  /** Next 00:00 UTC, when daily balances reset. */
  resetsAt?: string;
}

/**
 * What a balance allows today: its allowance plus any minutes an admin
 * granted (#117). Only meaningful for an account that has an allowance.
 */
export function effectiveAllowanceSeconds(
  account: Pick<CreditAccount, 'allowanceSeconds'>,
  balance: Pick<CreditBalance, 'grantedSeconds'> | undefined
): number {
  return (account.allowanceSeconds ?? 0) + (balance?.grantedSeconds ?? 0);
}

/**
 * Collapse a plan's balances into one figure: the tightest balance decides
 * what is left (for a visitor, the session or the IP, whichever has less).
 */
export function summarizeCredits(
  plan: CreditPlan | null,
  balances: CreditBalance[],
  now: Date = new Date()
): CreditSummary {
  if (!plan) return { scope: 'service', unlimited: true };
  const limited = plan.accounts
    .map((account, index) => ({ account, balance: balances[index] }))
    .filter(({ account }) => account.allowanceSeconds !== undefined);
  const resetsAt = nextCreditReset(now).toISOString();
  if (limited.length === 0) {
    return {
      scope: plan.scope,
      unlimited: true,
      usedSeconds: Math.max(0, balances[0]?.usedSeconds ?? 0),
      resetsAt,
    };
  }
  let tightest = limited[0]!;
  let remaining = Number.POSITIVE_INFINITY;
  for (const entry of limited) {
    const left = remainingCreditSeconds(
      entry.balance?.usedSeconds ?? 0,
      effectiveAllowanceSeconds(entry.account, entry.balance)
    );
    if (left < remaining) {
      remaining = left;
      tightest = entry;
    }
  }
  const allowanceSeconds = effectiveAllowanceSeconds(
    tightest.account,
    tightest.balance
  );
  const grantedSeconds = tightest.balance?.grantedSeconds ?? 0;
  return {
    scope: plan.scope,
    unlimited: false,
    allowanceSeconds,
    ...(grantedSeconds > 0 ? { grantedSeconds } : {}),
    usedSeconds: Math.min(
      allowanceSeconds,
      Math.max(0, tightest.balance?.usedSeconds ?? 0)
    ),
    remainingSeconds: remaining,
    resetsAt,
  };
}

/** A store without credits: answer 501 instead of a 500. */
export function translateCreditsError(error: unknown): unknown {
  return error instanceof CreditsUnsupportedError
    ? new NotImplementedException(
        'Credits are not available on this deployment'
      )
    : error;
}

/** 402 with the balance, so the web app can say exactly what is left. */
export function insufficientCreditsException(
  plan: CreditPlan,
  balances: CreditBalance[],
  estimateSeconds: number,
  now: Date = new Date(),
  /** What is being charged: a clone, or an enhancement (#162). */
  noun: 'clone' | 'enhancement' = 'clone'
): HttpException {
  const summary = summarizeCredits(plan, balances, now);
  const left = summary.remainingSeconds ?? 0;
  const need = formatCreditMinutes(estimateSeconds);
  const have = formatCreditMinutes(left);
  const message =
    plan.scope === 'account'
      ? `This ${noun} needs about ${need} min of audio, but you have ${have} min left today. ` +
        'Your minutes reset at 00:00 UTC.'
      : `This ${noun} needs about ${need} min of audio, but you have ${have} min of free audio left. ` +
        `Sign up or log in for ${formatCreditMinutes(userDailyAllowanceSeconds())} free minutes a day.`;
  return new HttpException(
    {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      code: INSUFFICIENT_CREDITS_CODE,
      message,
      estimateSeconds,
      ...summary,
    },
    HttpStatus.PAYMENT_REQUIRED
  );
}
