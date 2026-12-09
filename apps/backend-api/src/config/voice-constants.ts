/** MIME types the clone worker can decode, shared by every upload path. */
export const ALLOWED_AUDIO_CONTENT_TYPES = [
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/x-flac',
  'audio/mpeg',
  'audio/ogg',
] as const;

export type AllowedAudioContentType = (typeof ALLOWED_AUDIO_CONTENT_TYPES)[number];

export function isAllowedAudioContentType(value: string): value is AllowedAudioContentType {
  return (ALLOWED_AUDIO_CONTENT_TYPES as readonly string[]).includes(value);
}

export const DEFAULT_VOICE_SAMPLE_MAX_BYTES = 50 * 1024 * 1024;
/** The multipart convenience route intentionally stays small. */
export const CLONE_WITH_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const UPLOAD_URL_TTL_MS = 5 * 60 * 1000;
export const DOWNLOAD_URL_TTL_MS = 15 * 60 * 1000;
/**
 * Result audio is promised for 24 hours after the clone finishes (#77, #118).
 * The bucket's lifecycle rule (expire after 1 day) deletes objects no sooner
 * than that, so inside this window the file is known to exist. After it the
 * API treats the audio as expired even if S3 has not removed it yet.
 */
export const RESULT_AUDIO_TTL_MS = 24 * 60 * 60 * 1000;

/** True once a finished job's result audio is past its 24-hour life. */
export function isResultAudioExpired(
  job: { completedAt?: Date; createdAt: Date },
  now = Date.now(),
): boolean {
  const finishedAt = job.completedAt ?? job.createdAt;
  return finishedAt.getTime() + RESULT_AUDIO_TTL_MS <= now;
}

/** One limit for the signed upload, the API check and the worker task. */
export function getVoiceSampleMaxBytes(): number {
  const raw = process.env['VOICE_SAMPLE_MAX_BYTES'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_VOICE_SAMPLE_MAX_BYTES;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_VOICE_SAMPLE_MAX_BYTES;
}

export function resultContentDisposition(jobId: string): string {
  return `attachment; filename="${jobId}.wav"`;
}

/**
 * Listen-only links for anonymous visitors (#115): short-lived and served
 * `inline`, so the browser plays the file rather than saving it. Anything a
 * browser can play can still be saved from its network tab; this only makes
 * downloading inconvenient, which is enough to nudge sign-ups.
 */
export const PLAYBACK_URL_TTL_MS = 5 * 60 * 1000;
export const RESULT_PLAYBACK_DISPOSITION = 'inline';

/**
 * Languages a clone can be in (#121): Chatterbox Multilingual V3's 23, less
 * Japanese, whose kanji reading needs pykakasi (GPL-3.0), which the worker
 * images leave out. The worker (engine.py LANGUAGES) and the web form
 * (UploadPanel.tsx LANGUAGES) carry the same list.
 */
export const CLONE_LANGUAGES = [
  'ar',
  'da',
  'de',
  'el',
  'en',
  'es',
  'fi',
  'fr',
  'he',
  'hi',
  'it',
  'ko',
  'ms',
  'nl',
  'no',
  'pl',
  'pt',
  'ru',
  'sv',
  'sw',
  'tr',
  'zh',
] as const;

export type CloneLanguage = (typeof CLONE_LANGUAGES)[number];

export function isCloneLanguage(value: string): value is CloneLanguage {
  return (CLONE_LANGUAGES as readonly string[]).includes(value);
}

/**
 * Voice enhancement modes (#162): `denoise` (DeepFilterNet3),
 * `strong_denoise` (#168, MossFormer2_SE_48K) and
 * `remove_music` (#169, Mel-Band RoFormer vocals), and `restore` (#170,
 * Resemble Enhance). Underscores, not hyphens:
 * each mode names its own `VOICE_ENHANCE_<MODE>_...` variables. The worker
 * (enhance.py ENHANCE_MODES), docs/job-schema.json and the web form carry
 * the same list.
 */
export const ENHANCE_MODES = ['denoise', 'strong_denoise', 'remove_music', 'restore'] as const;
export type EnhanceMode = (typeof ENHANCE_MODES)[number];
export const DEFAULT_ENHANCE_MODE: EnhanceMode = 'denoise';

export function isEnhanceMode(value: string): value is EnhanceMode {
  return (ENHANCE_MODES as readonly string[]).includes(value);
}

/**
 * Output sample rates for enhancement (#162). The default is 48 kHz; the
 * worker resamples from each mode's own model rate (44.1 or 48 kHz).
 */
export const ENHANCE_SAMPLE_RATES = [16000, 22050, 24000, 44100, 48000] as const;
export type EnhanceSampleRate = (typeof ENHANCE_SAMPLE_RATES)[number];
export const DEFAULT_ENHANCE_SAMPLE_RATE: EnhanceSampleRate = 48000;

/** Output formats (#162): 16-bit WAV, like clone results. */
export const ENHANCE_OUTPUT_FORMATS = ['wav'] as const;
export type EnhanceOutputFormat = (typeof ENHANCE_OUTPUT_FORMATS)[number];

/**
 * The clone form's sliders (#121). Expressiveness is Chatterbox's
 * `exaggeration` (higher is more emotional and dramatic, and a little
 * faster); pacing is its `cfg_weight` (lower is slower and more deliberate,
 * and 0 carries the least accent over from the sample). Both default to 0.5,
 * as in Chatterbox, when a client leaves them out.
 */
export const EXPRESSIVENESS = { min: 0.25, max: 2, default: 0.5 } as const;
export const PACING = { min: 0, max: 1, default: 0.5 } as const;
