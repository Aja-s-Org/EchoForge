/** MIME types F5-TTS can decode, shared by every upload path. */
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

/** One limit for the signed upload, the API check and the Cloud Run job. */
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
