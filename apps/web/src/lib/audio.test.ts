import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decodedDuration,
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

  it('decodes an MP3 rather than trusting its header, at a low rate', async () => {
    const { created } = stubDecoder(125.5);
    expect(await recordingDuration(mp3())).toBe(125.5);
    expect(created).toEqual([[1, 1, 8000]]);
  });

  it('is undefined where the browser cannot decode', async () => {
    stubDecoder(new Error('EncodingError'));
    expect(await decodedDuration(mp3())).toBeUndefined();
    vi.stubGlobal('OfflineAudioContext', undefined);
    expect(await decodedDuration(mp3())).toBeUndefined();
  });

  it('falls back to decoding when the header cannot be read', async () => {
    // jsdom's Audio never loads metadata; make it fail at once.
    vi.stubGlobal(
      'Audio',
      class {
        onerror: (() => void) | null = null;
        set src(_: string) {
          this.onerror?.();
        }
      }
    );
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = () => 'blob:x';
        static revokeObjectURL = () => undefined;
      }
    );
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
