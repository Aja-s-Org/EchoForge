import { mp3Duration } from './mp3';

/** Content types the API accepts for a voice sample. */
export const ALLOWED_AUDIO_TYPES = [
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/x-flac',
  'audio/mpeg',
  'audio/ogg',
] as const;

/** VOICE_SAMPLE_MAX_BYTES on the API: storage rejects anything larger. */
export const MAX_SAMPLE_BYTES = 50 * 1024 * 1024;

export const ACCEPT_ATTRIBUTE = '.wav,.flac,.mp3,.ogg,.oga,' + ALLOWED_AUDIO_TYPES.join(',');

const BY_EXTENSION: Record<string, string> = {
  wav: 'audio/wav',
  wave: 'audio/wav',
  flac: 'audio/flac',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
};

const ALIASES: Record<string, string> = {
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
};

/**
 * The content type to request an upload for, or undefined if the API would
 * refuse the file. Browsers report types inconsistently (or not at all), so
 * the extension decides when the reported type is missing or unknown.
 */
export function sampleContentType(file: { name: string; type: string }): string | undefined {
  const reported = ALIASES[file.type] ?? file.type;
  if ((ALLOWED_AUDIO_TYPES as readonly string[]).includes(reported)) return reported;
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  return BY_EXTENSION[extension];
}

/** Why a file can't be used as a sample, or undefined if it can. */
export function sampleProblem(file: { name: string; type: string; size: number }): string | undefined {
  if (!sampleContentType(file)) return 'Use a WAV, MP3, FLAC or OGG recording.';
  if (file.size === 0) return 'That file is empty.';
  if (file.size > MAX_SAMPLE_BYTES) return 'That file is over 50 MB. A 5 to 30 second clip is plenty.';
  return undefined;
}

/**
 * The largest file decodeAudioData is used on to measure. Browsers decode at
 * the file's own rate and channel count whatever the context's rate, so an
 * hour of 44.1 kHz stereo needs gigabytes; a 5 MB file stays in the hundreds
 * of megabytes at worst.
 */
export const MAX_DECODE_BYTES = 5 * 1024 * 1024;

/**
 * A recording's length from decoding all of it, or undefined if the browser
 * can't or the file is over MAX_DECODE_BYTES.
 */
export async function decodedDuration(file: Blob): Promise<number | undefined> {
  const Context =
    globalThis.OfflineAudioContext ??
    (globalThis as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!Context || typeof file.arrayBuffer !== 'function' || file.size > MAX_DECODE_BYTES) return undefined;
  try {
    const context = new Context(1, 1, 8000);
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    return Number.isFinite(buffer.duration) ? buffer.duration : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A recording's length for an enhancement job (#162), which the worker holds
 * it to. The browser's length for an MP3 is only an estimate (variable bit
 * rate files often lack a header saying how long they are), so an MP3's
 * length comes from its frame headers, without decoding. A small MP3 whose
 * frames can't be read is decoded; otherwise the browser's length is used.
 * Nothing larger than MAX_DECODE_BYTES is ever decoded.
 */
export async function recordingDuration(file: File): Promise<number | undefined> {
  if (sampleContentType(file) === 'audio/mpeg') {
    const parsed = await mp3Duration(file).catch(() => undefined);
    if (parsed !== undefined) return parsed;
    const decoded = await decodedDuration(file);
    if (decoded !== undefined) return decoded;
  }
  return (await audioDuration(file)) ?? (await decodedDuration(file));
}

/** Reads a recording's length in seconds, or undefined if the browser can't decode it. */
export function audioDuration(file: Blob): Promise<number | undefined> {
  return new Promise((resolve) => {
    if (typeof URL.createObjectURL !== 'function') return resolve(undefined);
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (value: number | undefined) => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : undefined);
    audio.onerror = () => done(undefined);
    audio.src = url;
  });
}
