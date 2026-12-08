import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decodedDuration,
  MAX_DECODE_BYTES,
  MAX_SAMPLE_BYTES,
  recordingDuration,
  sampleContentType,
  sampleProblem,
} from './audio';

describe('recording length (#162)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDecoder(duration: number | Error) {
    const decodeAudioData = vi.fn(async () => {
      if (duration instanceof Error) throw duration;
      return { duration };
    });
    const created: unknown[][] = [];
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        constructor(...args: unknown[]) {
          created.push(args);
        }
        decodeAudioData = decodeAudioData;
      }
    );
    return { decodeAudioData, created };
  }

  const mp3 = () => new File(['ID3'], 'talk.mp3', { type: 'audio/mpeg' });

  function stubMetadata(duration: number | undefined) {
    vi.stubGlobal(
      'Audio',
      class {
        duration = duration;
        onloadedmetadata: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_: string) {
          if (duration === undefined) this.onerror?.();
          else this.onloadedmetadata?.();
        }
      }
    );
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => undefined,
      })
    );
  }

  /** 128 kbit/s, 44.1 kHz MPEG-1 Layer III frames: 417 or 418 bytes, 1152 samples each. */
  function cbrFrames(count: number): Uint8Array[] {
    return Array.from({ length: count }, (_, i) => {
      const frame = new Uint8Array(i % 3 === 1 ? 418 : 417);
      frame.set([0xff, 0xfb, i % 3 === 1 ? 0x92 : 0x90, 0x00]);
      return frame;
    });
  }

  it('reads an MP3 length from its frames, without decoding or trusting the browser', async () => {
    const { decodeAudioData } = stubDecoder(1);
    stubMetadata(999);
    const file = new File(cbrFrames(2000) as BlobPart[], 'talk.mp3', { type: 'audio/mpeg' });
    expect(await recordingDuration(file)).toBeCloseTo((2000 * 1152) / 44100, 6);
    expect(decodeAudioData).not.toHaveBeenCalled();
  });

  it('decodes a small MP3 whose frames cannot be read, at a low rate', async () => {
    const { created } = stubDecoder(125.5);
    expect(await recordingDuration(mp3())).toBe(125.5);
    expect(created).toEqual([[1, 1, 8000]]);
  });

  it('never decodes a large file, using the browser length or nothing', async () => {
    const { decodeAudioData } = stubDecoder(1);
    const big = () => new File([new Uint8Array(MAX_DECODE_BYTES + 1)], 'talk.mp3', { type: 'audio/mpeg' });
    stubMetadata(3000);
    expect(await recordingDuration(big())).toBe(3000);
    stubMetadata(undefined);
    expect(await recordingDuration(big())).toBeUndefined();
    expect(await decodedDuration(big())).toBeUndefined();
    const wav = new File([new Uint8Array(MAX_DECODE_BYTES + 1)], 'a.wav', { type: 'audio/wav' });
    expect(await recordingDuration(wav)).toBeUndefined();
    expect(decodeAudioData).not.toHaveBeenCalled();
  });

  it('is undefined where the browser cannot decode', async () => {
    stubDecoder(new Error('EncodingError'));
    expect(await decodedDuration(mp3())).toBeUndefined();
    vi.stubGlobal('OfflineAudioContext', undefined);
    expect(await decodedDuration(mp3())).toBeUndefined();
  });

  it('falls back to decoding when the header cannot be read', async () => {
    // jsdom's Audio never loads metadata; make it fail at once.
    stubMetadata(undefined);
    stubDecoder(42);
    expect(await recordingDuration(new File(['RIFF'], 'a.wav', { type: 'audio/wav' }))).toBe(42);
  });
});

describe('sampleContentType', () => {
  it('uses an allowed reported type, normalises aliases and falls back to the extension', () => {
    expect(sampleContentType({ name: 'a.wav', type: 'audio/x-wav' })).toBe('audio/x-wav');
    expect(sampleContentType({ name: 'a.wav', type: 'audio/wave' })).toBe('audio/wav');
    expect(sampleContentType({ name: 'a.mp3', type: 'audio/mp3' })).toBe('audio/mpeg');
    expect(sampleContentType({ name: 'take.FLAC', type: '' })).toBe('audio/flac');
    expect(sampleContentType({ name: 'a.m4a', type: 'audio/mp4' })).toBeUndefined();
  });
});

describe('sampleProblem', () => {
  it('rejects unsupported, empty and oversized files', () => {
    expect(sampleProblem({ name: 'a.m4a', type: 'audio/mp4', size: 10 })).toMatch(/WAV, MP3/);
    expect(sampleProblem({ name: 'a.wav', type: 'audio/wav', size: 0 })).toMatch(/empty/);
    expect(sampleProblem({ name: 'a.wav', type: 'audio/wav', size: MAX_SAMPLE_BYTES + 1 })).toMatch(/50 MB/);
    expect(sampleProblem({ name: 'a.wav', type: 'audio/wav', size: 1000 })).toBeUndefined();
  });
});
