import type { CreditSummary } from '../api/types';
import { formatMinutes, formatUntil } from '../lib/format';
import { accountHref } from '../state/useRoute';

/** The API's estimate: about 0.094 s of speech per character (#115). */
export const SPEECH_SECONDS_PER_CHARACTER = 0.094;
/** Shown before the first clone, when the tab has no balance to read yet. */
export const ANONYMOUS_MINUTES = 5;
export const ACCOUNT_DAILY_MINUTES = 15;

/** Seconds of audio a script will roughly use, as the API reserves them. */
export function estimateSeconds(characters: number): number {
  if (characters <= 0) return 0;
  return Math.max(
    1,
    Math.ceil(Number((characters * SPEECH_SECONDS_PER_CHARACTER).toFixed(6)))
  );
}

/**
 * How many minutes of audio are left and when they reset (#115), with a
 * rough cost for the script being typed. One credit is one minute of audio.
 */
export function CreditBalance({
  credits,
  signedIn,
  scriptLength,
  now = Date.now(),
}: {
  credits?: CreditSummary;
  signedIn: boolean;
  scriptLength: number;
  now?: number;
}) {
  if (credits?.unlimited) return null;

  const estimate = estimateSeconds(scriptLength);
  const remaining = credits?.remainingSeconds;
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

  const short = remaining !== undefined && estimate > remaining;
  return (
    <div className="credit-balance small" aria-live="polite">
      <p className="muted" data-testid="credit-balance">
        {balance}
      </p>
      {estimate > 0 && (
        <p className={short ? 'field-note warn' : 'subtle'}>
          This script makes about {formatMinutes(estimate)} of audio
          {short ? ', more than you have left.' : '.'}
        </p>
      )}
    </div>
  );
}
