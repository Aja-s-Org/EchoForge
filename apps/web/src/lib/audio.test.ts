import { describe, expect, it } from 'vitest';
import { MAX_SAMPLE_BYTES, sampleContentType, sampleProblem } from './audio';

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
