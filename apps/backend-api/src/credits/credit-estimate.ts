/**
 * How many seconds of audio a script will make, for credit reservations
 * (#115). The web app keeps a byte-for-byte copy of this file
 * (apps/web/src/lib/creditEstimate.ts) so its estimate matches what the API
 * reserves; a web test fails if the two differ. It has no imports for that
 * reason.
 */

/**
 * Measured speech rate for Latin-script text: about 0.094 s of audio per
 * character (~640 a minute). Also used for Cyrillic, Greek, Arabic and other
 * alphabets, where one character is roughly one sound.
 */
export const SPEECH_SECONDS_PER_CHARACTER = 0.094;

/**
 * Weight of one CJK ideograph, kana, hangul syllable or other syllabic
 * character against a Latin letter. Carried over from F5-TTS, the model
 * before Chatterbox (#121), which sized its output by UTF-8 bytes:
 * `duration = ref_audio * gen_text_bytes / ref_text_bytes / speed`
 * (f5_tts/infer/utils_infer.py, `infer_batch_process`). These characters are
 * 3 bytes, so against a reference read at our measured 0.094 s per (1-byte)
 * Latin character each one gets 3 x 0.094 = 0.282 s. Natural Mandarin,
 * Japanese and Korean speech is about 0.15-0.25 s per character, so this is
 * the conservative end: a same-language reference makes less audio.
 */
export const SYLLABIC_CHARACTER_WEIGHT = 3;

/**
 * The API's limits on `speed`. Chatterbox has no speed setting, so since #121
 * the worker ignores it and the API estimates as for 1.0; clients may still
 * pass one here.
 */
export const MIN_CLONE_SPEED = 0.5;
export const MAX_CLONE_SPEED = 2;

/**
 * F5-TTS slowed a text under 10 UTF-8 bytes to 0.3 x speed, so a very short
 * script made about 3.3 times the audio its length suggests. Kept for
 * Chatterbox (#121) as a safe margin on scripts that cost seconds anyway.
 */
const SHORT_TEXT_BYTES = 10;
const SHORT_TEXT_SPEED_FACTOR = 0.3;

const SYLLABIC_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x11ff], // Hangul Jamo
  [0x1200, 0x139f], // Ethiopic syllables
  [0x13a0, 0x13ff], // Cherokee syllabary
  [0x1400, 0x167f], // Unified Canadian Aboriginal Syllabics
  [0x2e80, 0x9fff], // CJK radicals and punctuation, kana, bopomofo, ideographs
  [0xa000, 0xa4cf], // Yi syllables and radicals
  [0xa960, 0xa97f], // Hangul Jamo Extended-A
  [0xac00, 0xd7ff], // Hangul syllables, Hangul Jamo Extended-B
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe4f], // CJK compatibility forms
  [0xff00, 0xffef], // Fullwidth and halfwidth forms
  [0x1b000, 0x1b16f], // Kana supplement and extensions
  [0x20000, 0x3ffff], // CJK ideograph extensions B-H
];

function isSyllabic(codePoint: number): boolean {
  return SYLLABIC_RANGES.some(
    ([from, to]) => codePoint >= from && codePoint <= to
  );
}

function utf8Bytes(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

/**
 * Seconds to reserve for cloning `text` at `speed`. Each character counts
 * 0.094 s, or 0.282 s for CJK and other syllabic scripts (see
 * SYLLABIC_CHARACTER_WEIGHT). Faster speech is shorter, so the estimate is
 * divided by `speed`, clamped to the range the API accepts so it can never
 * shrink further than F5-TTS does. Never less than one second, so every
 * accepted clone holds something.
 *
 * Pass the exact string the clone is submitted with, untrimmed.
 *
 * Settlement charges the real duration, which can still overrun this
 * estimate a little (a slow reference speaker, long pauses). The overrun is
 * charged to the balances the reservation was made on (for a signed-in user,
 * the day the clone was started), even past the allowance.
 */
export function estimateCreditSeconds(text: string, speed = 1): number {
  let units = 0;
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    units += isSyllabic(codePoint) ? SYLLABIC_CHARACTER_WEIGHT : 1;
    bytes += utf8Bytes(codePoint);
  }
  const requested = Number.isFinite(speed) && speed > 0 ? speed : 1;
  let effectiveSpeed = Math.min(
    MAX_CLONE_SPEED,
    Math.max(MIN_CLONE_SPEED, requested)
  );
  if (bytes > 0 && bytes < SHORT_TEXT_BYTES) {
    effectiveSpeed *= SHORT_TEXT_SPEED_FACTOR;
  }
  const seconds = (units * SPEECH_SECONDS_PER_CHARACTER) / effectiveSpeed;
  // Round away floating-point noise first (640 * 0.094 is 60.160000000000004).
  return Math.max(1, Math.ceil(Number(seconds.toFixed(6))));
}

/** Rate for the optional sample denoise add-on (#163), in credits per second. */
export const SAMPLE_CLEANUP_CREDIT_RATE = 0.25;
/** Chatterbox uses about the first ten seconds of its reference sample. */
export const SAMPLE_CLEANUP_MAX_SECONDS = 10;

/** Effective sample duration cleaned and charged for (#163). */
export function sampleCleanupDurationSeconds(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.min(durationSeconds, SAMPLE_CLEANUP_MAX_SECONDS);
}

/** Additional credits reserved for sample cleanup, rounded up to a second. */
export function sampleCleanupCreditSeconds(
  durationSeconds: number,
  rate = SAMPLE_CLEANUP_CREDIT_RATE,
): number {
  const seconds = sampleCleanupDurationSeconds(durationSeconds) * rate;
  return seconds > 0
    ? Math.max(1, Math.ceil(Number(seconds.toFixed(6))))
    : 0;
}
