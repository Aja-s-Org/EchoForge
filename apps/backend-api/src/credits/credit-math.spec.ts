import { describe, expect, it } from 'vitest';
import {
  creditBalanceExpiresAt,
  creditDay,
  estimateCreditSeconds,
  formatCreditMinutes,
  nextCreditReset,
  remainingCreditSeconds,
  settledCreditSeconds,
  SPEECH_SECONDS_PER_CHARACTER,
} from './credit-math';

describe('credit math (#115)', () => {
  describe('estimateCreditSeconds', () => {
    it('uses about 0.094 s of speech per character, rounded up', () => {
      expect(SPEECH_SECONDS_PER_CHARACTER).toBe(0.094);
      expect(estimateCreditSeconds(100)).toBe(10); // 9.4 s
      expect(estimateCreditSeconds(1000)).toBe(94);
      expect(estimateCreditSeconds(5000)).toBe(470);
    });

    it('makes about 640 characters a minute without floating-point drift', () => {
      // 640 * 0.094 is 60.160000000000004 in floating point.
      expect(estimateCreditSeconds(640)).toBe(61);
      // 500 * 0.094 is exactly 47 and must not round up to 48.
      expect(estimateCreditSeconds(500)).toBe(47);
    });

    it('scales with speed: faster speech is shorter', () => {
      expect(estimateCreditSeconds(1000, 2)).toBe(47);
      expect(estimateCreditSeconds(1000, 0.5)).toBe(188);
    });

    it('ignores a nonsensical speed and never reserves less than a second', () => {
      expect(estimateCreditSeconds(1000, 0)).toBe(94);
      expect(estimateCreditSeconds(1000, Number.NaN)).toBe(94);
      expect(estimateCreditSeconds(1)).toBe(1);
      expect(estimateCreditSeconds(0)).toBe(1);
    });
  });

  describe('settledCreditSeconds', () => {
    it('rounds the real duration up to whole seconds', () => {
      expect(settledCreditSeconds(0)).toBe(0);
      expect(settledCreditSeconds(1)).toBe(1);
      expect(settledCreditSeconds(59_000)).toBe(59);
      expect(settledCreditSeconds(59_001)).toBe(60);
      expect(settledCreditSeconds(-5)).toBe(0);
    });
  });

  describe('days and resets', () => {
    it('uses the UTC calendar day', () => {
      expect(creditDay(new Date('2026-12-06T23:59:59.999Z'))).toBe(
        '2026-12-06'
      );
      expect(creditDay(new Date('2026-12-07T00:00:00.000Z'))).toBe(
        '2026-12-07'
      );
    });

    it('resets at the next 00:00 UTC, including across months and years', () => {
      expect(
        nextCreditReset(new Date('2026-12-06T13:45:00Z')).toISOString()
      ).toBe('2026-12-07T00:00:00.000Z');
      expect(
        nextCreditReset(new Date('2026-12-31T23:59:59Z')).toISOString()
      ).toBe('2027-01-01T00:00:00.000Z');
      expect(
        nextCreditReset(new Date('2026-12-07T00:00:00Z')).toISOString()
      ).toBe('2026-12-08T00:00:00.000Z');
    });

    it('keeps a balance item for a few days after its day ends', () => {
      expect(creditBalanceExpiresAt('2026-12-06').toISOString()).toBe(
        '2026-12-10T00:00:00.000Z'
      );
    });
  });

  it('never reports a negative remaining balance', () => {
    expect(remainingCreditSeconds(0, 900)).toBe(900);
    expect(remainingCreditSeconds(600, 900)).toBe(300);
    expect(remainingCreditSeconds(950, 900)).toBe(0);
    expect(remainingCreditSeconds(-10, 900)).toBe(900);
  });

  it('formats minutes for messages', () => {
    expect(formatCreditMinutes(900)).toBe('15');
    expect(formatCreditMinutes(90)).toBe('1.5');
    expect(formatCreditMinutes(61)).toBe('1');
    expect(formatCreditMinutes(75)).toBe('1.3');
    expect(formatCreditMinutes(0)).toBe('0');
  });
});
