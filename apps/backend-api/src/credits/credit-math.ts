/**
 * Credit arithmetic (#115). One credit is one minute of generated speech;
 * balances are kept in whole seconds so reserves, settlements and refunds
 * stay exact integers in the store.
 */

/** Measured speech rate: about 0.094 s of audio per character (~640 a minute). */
export const SPEECH_SECONDS_PER_CHARACTER = 0.094;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Balance items outlive their day by a few days, then DynamoDB TTL removes them. */
export const CREDIT_BALANCE_TTL_DAYS = 3;

/**
 * Seconds to reserve for a clone of `characters` characters at `speed`.
 * Faster speech is shorter, so the estimate scales with 1 / speed. Never less
 * than one second, so every accepted clone holds something.
 */
export function estimateCreditSeconds(characters: number, speed = 1): number {
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const seconds =
    (Math.max(0, characters) * SPEECH_SECONDS_PER_CHARACTER) / safeSpeed;
  // Round away floating-point noise first (640 * 0.094 is 60.160000000000004).
  return Math.max(1, Math.ceil(Number(seconds.toFixed(6))));
}

/** The real output duration, rounded up to whole seconds. */
export function settledCreditSeconds(durationMs: number): number {
  return Math.max(0, Math.ceil(Math.max(0, durationMs) / 1000));
}

/** The UTC calendar day a balance belongs to, as `YYYY-MM-DD`. */
export function creditDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The next 00:00 UTC, when daily balances reset. */
export function nextCreditReset(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  );
}

/** When a balance item for `day` may be deleted: a few days after it ends. */
export function creditBalanceExpiresAt(day: string): Date {
  const start = Date.parse(`${day}T00:00:00.000Z`);
  const base = Number.isNaN(start) ? Date.now() : start;
  return new Date(base + (1 + CREDIT_BALANCE_TTL_DAYS) * DAY_MS);
}

/** Seconds left on a balance; never negative, even after an overrun. */
export function remainingCreditSeconds(
  usedSeconds: number,
  allowanceSeconds: number
): number {
  return Math.max(0, allowanceSeconds - Math.max(0, usedSeconds));
}

/** Minutes to one decimal place for messages: 90 s → "1.5", 900 s → "15". */
export function formatCreditMinutes(seconds: number): string {
  return String(Number((Math.max(0, seconds) / 60).toFixed(1)));
}
