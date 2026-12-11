/**
 * Readers for numeric environment variables. Each returns the fallback when
 * the value is unset, blank, not a finite number, or outside the range the
 * reader accepts, so a mistyped variable never becomes NaN or a negative
 * limit.
 */

interface EnvNumberRule {
  /** Accept 0 as well as values above 0. */
  allowZero: boolean;
  /** Accept whole numbers only. */
  integer: boolean;
}

function parse(raw: string | undefined, fallback: number, rule: EnvNumberRule): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  const valid =
    Number.isFinite(value) &&
    (rule.allowZero ? value >= 0 : value > 0) &&
    (!rule.integer || Number.isInteger(value));
  return valid ? value : fallback;
}

/** A finite number above 0, else the fallback. */
export function positive(raw: string | undefined, fallback: number): number {
  return parse(raw, fallback, { allowZero: false, integer: false });
}

/** A finite number of 0 or more, else the fallback. */
export function nonNegative(raw: string | undefined, fallback: number): number {
  return parse(raw, fallback, { allowZero: true, integer: false });
}

/** A whole number above 0, else the fallback. */
export function positiveInteger(raw: string | undefined, fallback: number): number {
  return parse(raw, fallback, { allowZero: false, integer: true });
}

/** A whole number of 0 or more, else the fallback. */
export function nonNegativeInteger(raw: string | undefined, fallback: number): number {
  return parse(raw, fallback, { allowZero: true, integer: true });
}

/** `positive` for the variable `name` in `process.env`. */
export function positiveEnv(name: string, fallback: number): number {
  return positive(process.env[name], fallback);
}

/** `positiveInteger` for the variable `name` in `process.env`. */
export function positiveIntegerEnv(name: string, fallback: number): number {
  return positiveInteger(process.env[name], fallback);
}

/** `nonNegativeInteger` for the variable `name` in `process.env`. */
export function nonNegativeIntegerEnv(name: string, fallback: number): number {
  return nonNegativeInteger(process.env[name], fallback);
}
