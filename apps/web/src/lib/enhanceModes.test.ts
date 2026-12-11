import { describe, expect, it } from 'vitest';
import { enhanceModeSummary } from './enhanceModes';

describe('enhanceModeSummary (#204)', () => {
  it('words each mode by what it did', () => {
    expect(enhanceModeSummary('denoise')).toBe('noise removed');
    expect(enhanceModeSummary('strong_denoise')).toBe('heavy noise removed');
    expect(enhanceModeSummary('remove_music')).toBe('music removed');
    expect(enhanceModeSummary('restore')).toBe('speech restored');
  });

  it('falls back to "enhanced" for a missing or unknown mode', () => {
    expect(enhanceModeSummary(undefined)).toBe('enhanced');
    expect(enhanceModeSummary('toString')).toBe('enhanced');
    expect(enhanceModeSummary('upscale')).toBe('enhanced');
  });
});
