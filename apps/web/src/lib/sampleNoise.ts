import { MAX_DECODE_BYTES, sampleContentType } from './audio';

/**
 * How noisy a voice sample is, measured in the browser when it is picked
 * (#189), to suggest sample cleanup (#163) only where it helps.
 *
 * The estimate looks at the first ten seconds, the part cleanup processes,
 * split into six frequency bands. In each band it takes the gap between the
 * loud frames (speech) and the quiet ones (pauses, or the gaps between
 * sounds that speech leaves in that band): in a clean recording the quiet
 * frames are near silent, while background noise or music fills them. The
 * median of the six gaps is the estimate. It needs no model and takes a few
 * milliseconds.
 *
 * The calibration in docs/performance/sample-cleanup.md runs this same code
 * (sampleNoise.calibration.test.ts) over the #175 evaluation samples.
 */

/** Only the first ten seconds are measured, as cleanup only processes those. */
export const NOISE_ANALYSIS_SECONDS = 10;
/** Frame length, rounded to a power of two in samples (512 at 16 kHz). */
export const NOISE_FRAME_SECONDS = 0.032;
/** Band edges in Hz; bands above the Nyquist frequency are skipped. */
export const NOISE_BAND_EDGES_HZ = [100, 300, 600, 1200, 2400, 4800, 8000] as const;
/** Percentile of a band's frame levels taken as its background level. */
export const NOISE_FLOOR_PERCENTILE = 10;
/** Percentile of a band's frame levels taken as its speech level. */
export const SPEECH_LEVEL_PERCENTILE = 95;
/** Frame levels are floored here, so digital silence stays finite. */
export const NOISE_SILENCE_DB = -100;
/**
 * Samples whose estimate is below this many dB are treated as noisy. Chosen
 * from the #175 samples; see docs/performance/sample-cleanup.md.
 */
export const NOISY_BELOW_DB = 31;
/** The sample rate recordings are decoded at for the measurement. */
export const NOISE_DECODE_RATE = 16_000;
/**
 * The largest WAV decoded for the measurement. A WAV decodes to about its own
 * size at most, so this is larger than MAX_DECODE_BYTES, which also covers
 * compressed formats; a 30 s 48 kHz stereo WAV is 11 MB.
 */
export const MAX_NOISE_WAV_BYTES = 16 * 1024 * 1024;

const MIN_FRAMES = 25;

export interface SampleNoise {
  /** Speech level over background level, in dB. */
  snrDb: number;
  noisy: boolean;
}

/** The p-th percentile of sorted values, interpolated linearly. */
function percentile(sorted: Float64Array, p: number): number {
  const position = (p / 100) * (sorted.length - 1);
  const below = Math.floor(position);
  const low = sorted[below] ?? NOISE_SILENCE_DB;
  const high = sorted[Math.min(below + 1, sorted.length - 1)] ?? low;
  return low + (high - low) * (position - below);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** In-place iterative radix-2 FFT; the length must be a power of two. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] ?? 0, re[i] ?? 0];
      [im[i], im[j]] = [im[j] ?? 0, im[i] ?? 0];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (-2 * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k;
        const b = a + size / 2;
        const br = (re[b] ?? 0) * cr - (im[b] ?? 0) * ci;
        const bi = (re[b] ?? 0) * ci + (im[b] ?? 0) * cr;
        re[b] = (re[a] ?? 0) - br;
        im[b] = (im[a] ?? 0) - bi;
        re[a] = (re[a] ?? 0) + br;
        im[a] = (im[a] ?? 0) + bi;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
}

/**
 * Speech-to-background ratio of a mono recording in dB, or undefined if it is
 * too short or silent to tell.
 */
export function estimateSnrDb(samples: Float32Array, sampleRate: number): number | undefined {
  if (!(sampleRate > 0)) return undefined;
  const length = Math.min(samples.length, Math.floor(NOISE_ANALYSIS_SECONDS * sampleRate));
  const size = 2 ** Math.max(4, Math.round(Math.log2(NOISE_FRAME_SECONDS * sampleRate)));
  const hop = size / 2;
  const frames = length >= size ? Math.floor((length - size) / hop) + 1 : 0;
  if (frames < MIN_FRAMES) return undefined;
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(samples[i] ?? 0));
  if (peak === 0) return undefined;

  // The FFT bins of each band.
  const bands: [number, number][] = [];
  for (let b = 0; b + 1 < NOISE_BAND_EDGES_HZ.length; b++) {
    const from = Math.ceil(((NOISE_BAND_EDGES_HZ[b] ?? 0) * size) / sampleRate);
    const to = Math.min(size / 2 + 1, Math.ceil(((NOISE_BAND_EDGES_HZ[b + 1] ?? 0) * size) / sampleRate));
    if (to > from) bands.push([from, to]);
  }
  if (bands.length === 0) return undefined;

  const window = Float64Array.from({ length: size }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (size - 1)));
  const levels = bands.map(() => new Float64Array(frames));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let f = 0; f < frames; f++) {
    for (let n = 0; n < size; n++) {
      re[n] = (samples[f * hop + n] ?? 0) * (window[n] ?? 0);
      im[n] = 0;
    }
    fft(re, im);
    bands.forEach(([from, to], b) => {
      let energy = 0;
      for (let k = from; k < to; k++) energy += (re[k] ?? 0) ** 2 + (im[k] ?? 0) ** 2;
      const band = levels[b] as Float64Array;
      band[f] = Math.max(NOISE_SILENCE_DB, 10 * Math.log10(energy / size + 1e-20));
    });
  }
  return median(
    levels.map((band) => {
      band.sort();
      return percentile(band, SPEECH_LEVEL_PERCENTILE) - percentile(band, NOISE_FLOOR_PERCENTILE);
    }),
  );
}

/** The estimate and verdict for a mono recording, or undefined. */
export function sampleNoise(samples: Float32Array, sampleRate: number): SampleNoise | undefined {
  const snrDb = estimateSnrDb(samples, sampleRate);
  if (snrDb === undefined || !Number.isFinite(snrDb)) return undefined;
  return { snrDb, noisy: snrDb < NOISY_BELOW_DB };
}

/** The channels of a decoded buffer averaged into one. */
export function mixDown(buffer: Pick<AudioBuffer, 'numberOfChannels' | 'length' | 'getChannelData'>): Float32Array {
  if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] ?? 0) + (channel[i] ?? 0) / buffer.numberOfChannels;
  }
  return mono;
}

/**
 * Decodes a picked sample and measures its noise, or resolves undefined when
 * the browser can't decode it, the file is too large to decode, or the
 * recording is too short or silent to measure.
 */
export async function measureSampleNoise(file: File): Promise<SampleNoise | undefined> {
  const Context =
    globalThis.OfflineAudioContext ??
    (globalThis as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!Context || typeof file.arrayBuffer !== 'function') return undefined;
  const limit = sampleContentType(file) === 'audio/wav' ? MAX_NOISE_WAV_BYTES : MAX_DECODE_BYTES;
  if (file.size > limit) return undefined;
  try {
    const context = new Context(1, 1, NOISE_DECODE_RATE);
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    return sampleNoise(mixDown(buffer), buffer.sampleRate);
  } catch {
    return undefined;
  }
}
