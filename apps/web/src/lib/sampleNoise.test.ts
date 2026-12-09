import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_DECODE_BYTES } from './audio';
import {
  estimateSnrDb,
  MAX_NOISE_WAV_BYTES,
  measureSampleNoise,
  mixDown,
  NOISE_DECODE_RATE,
  NOISY_BELOW_DB,
  sampleNoise,
} from './sampleNoise';

const RATE = 16_000;

/** A deterministic uniform generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Speech-like: 250 ms harmonic "syllables" with a smooth envelope and a
 * wandering pitch, separated by 150 ms pauses and a longer pause every few
 * syllables, as in read speech.
 */
function speechLike(seconds: number, seed = 1): Float32Array {
  const next = random(seed);
  const out = new Float32Array(Math.round(seconds * RATE));
  let i = 0;
  let syllable = 0;
  while (i < out.length) {
    const length = Math.round((0.18 + 0.14 * next()) * RATE);
    const pitch = 100 + 120 * next();
    for (let n = 0; n < length && i + n < out.length; n++) {
      const envelope = Math.sin((Math.PI * n) / length) ** 2;
      let value = 0;
      for (let h = 1; h <= 8; h++) value += Math.sin((2 * Math.PI * pitch * h * n) / RATE) / h;
      out[i + n] = 0.2 * envelope * value;
    }
    i += length + Math.round((syllable % 4 === 3 ? 0.4 : 0.15) * RATE);
    syllable++;
  }
  return out;
}

function rms(signal: Float32Array): number {
  let sum = 0;
  for (const x of signal) sum += x * x;
  return Math.sqrt(sum / signal.length);
}

/** `speech` with white noise added at `snrDb` below its RMS. */
function withNoise(speech: Float32Array, snrDb: number, seed = 7): Float32Array {
  const next = random(seed);
  const noise = Float32Array.from(speech, () => next() * 2 - 1);
  const gain = rms(speech) / rms(noise) / 10 ** (snrDb / 20);
  return Float32Array.from(speech, (x, i) => x + (noise[i] ?? 0) * gain);
}

describe('sample noise estimate (#189)', () => {
  const speech = speechLike(12);

  it('calls a clean recording clean, digital silence and all', () => {
    const result = sampleNoise(speech, RATE);
    expect(result?.noisy).toBe(false);
    expect(result?.snrDb).toBeGreaterThan(60);
  });

  it('calls a recording with a faint noise floor clean', () => {
    expect(sampleNoise(withNoise(speech, 45), RATE)?.noisy).toBe(false);
  });

  it.each([5, 0])('calls white noise at %i dB SNR noisy', (snr) => {
    expect(sampleNoise(withNoise(speech, snr), RATE)?.noisy).toBe(true);
  });

  it('falls as the noise rises', () => {
    const estimates = [40, 30, 20, 10, 5, 0].map((snr) => estimateSnrDb(withNoise(speech, snr), RATE) ?? NaN);
    for (let i = 1; i < estimates.length; i++) {
      expect(estimates[i]).toBeLessThan(estimates[i - 1] ?? -Infinity);
    }
  });

  it('does not depend on the recording level', () => {
    const noisy = withNoise(speech, 10);
    const quiet = noisy.map((x) => x * 0.05);
    expect(estimateSnrDb(quiet, RATE)).toBeCloseTo(estimateSnrDb(noisy, RATE) ?? NaN, 1);
  });

  it('ignores a DC offset', () => {
    const shifted = speech.map((x) => x + 0.1);
    expect(sampleNoise(shifted, RATE)?.noisy).toBe(false);
  });

  it('measures only the first ten seconds, which cleanup processes', () => {
    const clean = speechLike(10);
    const tail = withNoise(speechLike(20), 0).subarray(10 * RATE);
    const joined = new Float32Array(clean.length + tail.length);
    joined.set(clean);
    joined.set(tail, clean.length);
    expect(estimateSnrDb(joined, RATE)).toBe(estimateSnrDb(clean, RATE));
  });

  it('works at other sample rates', () => {
    const upsampled = Float32Array.from({ length: speech.length * 3 }, (_, i) => speech[Math.floor(i / 3)] ?? 0);
    expect(sampleNoise(upsampled, 48_000)?.noisy).toBe(false);
    expect(sampleNoise(withNoise(upsampled, 0), 48_000)?.noisy).toBe(true);
  });

  it('gives no estimate for silence or a recording under half a second', () => {
    expect(sampleNoise(new Float32Array(RATE * 5), RATE)).toBeUndefined();
    expect(sampleNoise(speech.subarray(0, RATE * 0.4), RATE)).toBeUndefined();
    expect(sampleNoise(speech, 0)).toBeUndefined();
  });

  it('uses the documented threshold', () => {
    expect(NOISY_BELOW_DB).toBe(31);
  });
});

describe('mixDown', () => {
  it('averages the channels', () => {
    const channels = [Float32Array.of(1, 0.5), Float32Array.of(0, -0.5)];
    const mono = mixDown({ numberOfChannels: 2, length: 2, getChannelData: (c) => channels[c] as Float32Array<ArrayBuffer> });
    expect([...mono]).toEqual([0.5, 0]);
  });
});

describe('measureSampleNoise', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDecoder(result: Float32Array | Error) {
    const created: unknown[][] = [];
    const decodeAudioData = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return { numberOfChannels: 1, length: result.length, sampleRate: RATE, getChannelData: () => result };
    });
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        constructor(...args: unknown[]) {
          created.push(args);
        }
        decodeAudioData = decodeAudioData;
      },
    );
    return { created, decodeAudioData };
  }

  const wav = (size = 100) => new File([new Uint8Array(size)], 'voice.wav', { type: 'audio/wav' });

  it('decodes at 16 kHz and measures', async () => {
    const { created } = stubDecoder(withNoise(speechLike(8), 0));
    expect((await measureSampleNoise(wav()))?.noisy).toBe(true);
    expect(created).toEqual([[1, 1, NOISE_DECODE_RATE]]);
  });

  it('gives up when the browser cannot decode the file', async () => {
    stubDecoder(new Error('EncodingError'));
    expect(await measureSampleNoise(wav())).toBeUndefined();
  });

  it('gives up without a decoder', async () => {
    vi.stubGlobal('OfflineAudioContext', undefined);
    expect(await measureSampleNoise(wav())).toBeUndefined();
  });

  it('does not decode large files', async () => {
    const { decodeAudioData } = stubDecoder(speechLike(8));
    expect(await measureSampleNoise(wav(MAX_NOISE_WAV_BYTES + 1))).toBeUndefined();
    const mp3 = new File([new Uint8Array(MAX_DECODE_BYTES + 1)], 'voice.mp3', { type: 'audio/mpeg' });
    expect(await measureSampleNoise(mp3)).toBeUndefined();
    expect(decodeAudioData).not.toHaveBeenCalled();
  });
});
