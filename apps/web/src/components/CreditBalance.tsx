import type { CreditSummary } from '../api/types';
import {
  estimateCreditSeconds,
  sampleCleanupCreditSeconds,
} from '../lib/creditEstimate';
import { formatMinutes, formatUntil } from '../lib/format';
import { accountHref } from '../state/useRoute';

/** Shown before the first clone, when the tab has no balance to read yet. */
export const ANONYMOUS_MINUTES = 5;
export const ACCOUNT_DAILY_MINUTES = 15;

/**
 * Seconds of audio a script will roughly use, exactly as the API reserves
 * them (the same function), for the text as it will be sent. The form
 * sends no speed, so the API uses 1.0.
 */
export function estimateSeconds(script: string): number {
  return script.length === 0 ? 0 : estimateCreditSeconds(script);
}

/**
 * How many minutes of audio are left and when they reset (#115), with a
 * rough cost for the script being typed. One credit is one minute of audio.
 */
export function CreditBalance({
  credits,
  signedIn,
  script,
  cleanupDurationSeconds,
  now = Date.now(),
}: {
  credits?: CreditSummary;
  signedIn: boolean;
  /** The script exactly as it will be submitted. */
  script: string;
  /** Reference seconds included in the denoise add-on quote (#163). */
  cleanupDurationSeconds?: number;
  now?: number;
}) {
  if (credits?.unlimited) return null;

  const estimate = estimateSeconds(script);
  const cleanup = cleanupDurationSeconds
    ? sampleCleanupCreditSeconds(cleanupDurationSeconds)
    : 0;
  const totalEstimate = estimate + cleanup;
  const remaining = credits?.remainingSeconds;
  const cleanupCost =
    cleanup >= 60 ? `${formatMinutes(cleanup)} min` : `${cleanup} sec`;
  const anonymous = credits ? credits.scope === 'anonymous' : !signedIn;
  const signUp = (
    <>
      <a href={accountHref('sign-up')}>
        Sign up for {ACCOUNT_DAILY_MINUTES} free minutes a day
      </a>
      .
    </>
  );

  let balance;
  if (
    credits &&
    remaining !== undefined &&
    credits.allowanceSeconds !== undefined
  ) {
    balance = anonymous ? (
      <>
        <strong>{formatMinutes(remaining)}</strong> of{' '}
        {formatMinutes(credits.allowanceSeconds)} of free audio left. {signUp}
      </>
    ) : (
      <>
        <strong>{formatMinutes(remaining)}</strong> of{' '}
        {formatMinutes(credits.allowanceSeconds)} of audio left today
        {credits.resetsAt
          ? `, resets at 00:00 UTC (${formatUntil(credits.resetsAt, now)})`
          : ''}
        .
      </>
    );
  } else {
    balance = anonymous ? (
      <>
        Try it with {ANONYMOUS_MINUTES} free minutes of audio. {signUp}
      </>
    ) : (
      <>
        {ACCOUNT_DAILY_MINUTES} free minutes of audio a day, reset at 00:00 UTC.
      </>
    );
  }

  const short = remaining !== undefined && totalEstimate > remaining;
  return (
    <div className="credit-balance small" aria-live="polite">
      <p className="muted" data-testid="credit-balance">
        {balance}
      </p>
      {(estimate > 0 || cleanup > 0) && (
        <p className={short ? 'field-note warn' : 'subtle'}>
          This script makes about {formatMinutes(estimate)} of audio
          {cleanup > 0
            ? `, plus ${cleanupCost} for sample cleanup`
            : ''}
          {short ? ', more than you have left.' : '.'}
        </p>
      )}
    </div>
  );
}
