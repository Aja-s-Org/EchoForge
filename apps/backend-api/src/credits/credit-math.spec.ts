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
  SYLLABIC_CHARACTER_WEIGHT,
} from './credit-math.js';
import {
  SAMPLE_CLEANUP_CREDIT_RATE,
  sampleCleanupCreditSeconds,
  sampleCleanupDurationSeconds,
} from './credit-estimate.js';

describe('credit math (#115)', () => {
  it('quotes sample cleanup at the configured small add-on rate (#163)', () => {
    expect(SAMPLE_CLEANUP_CREDIT_RATE).toBe(0.25);
    expect(sampleCleanupDurationSeconds(8)).toBe(8);
    expect(sampleCleanupDurationSeconds(30)).toBe(10);
    expect(sampleCleanupCreditSeconds(1)).toBe(1);
    expect(sampleCleanupCreditSeconds(8)).toBe(2);
    expect(sampleCleanupCreditSeconds(30)).toBe(3);
    expect(sampleCleanupCreditSeconds(8, 1)).toBe(8);
    expect(sampleCleanupCreditSeconds(0)).toBe(0);
  });

  describe('estimateCreditSeconds', () => {
    const latin = (n: number) => 'a'.repeat(n);

    it('uses about 0.094 s of speech per character, rounded up', () => {
      expect(SPEECH_SECONDS_PER_CHARACTER).toBe(0.094);
      expect(estimateCreditSeconds(latin(100))).toBe(10); // 9.4 s
      expect(estimateCreditSeconds(latin(1000))).toBe(94);
      expect(estimateCreditSeconds(latin(5000))).toBe(470);
    });

    it('makes about 640 characters a minute without floating-point drift', () => {
      // 640 * 0.094 is 60.160000000000004 in floating point.
      expect(estimateCreditSeconds(latin(640))).toBe(61);
      // 500 * 0.094 is exactly 47 and must not round up to 48.
      expect(estimateCreditSeconds(latin(500))).toBe(47);
    });

    it('counts Cyrillic and accented Latin like plain Latin', () => {
      expect(estimateCreditSeconds('я'.repeat(1000))).toBe(94);
      expect(estimateCreditSeconds('é'.repeat(1000))).toBe(94);
    });

    it('counts CJK, kana and hangul at three times the Latin rate, as F5-TTS sizes them', () => {
      expect(SYLLABIC_CHARACTER_WEIGHT).toBe(3);
      expect(estimateCreditSeconds('你'.repeat(1000))).toBe(282);
      expect(estimateCreditSeconds('か'.repeat(1000))).toBe(282);
      expect(estimateCreditSeconds('カ'.repeat(1000))).toBe(282);
      expect(estimateCreditSeconds('한'.repeat(1000))).toBe(282);
      // An ideograph outside the BMP is one character, not two.
      expect(estimateCreditSeconds('𠀀'.repeat(1000))).toBe(282);
      // ~3,000 CJK characters no longer fit an anonymous 5-minute allowance.
      expect(estimateCreditSeconds('你'.repeat(3000))).toBe(846);
      // Mixed text: 500 Latin + 500 CJK.
      expect(estimateCreditSeconds(latin(500) + '你'.repeat(500))).toBe(188);
    });

    it('counts the untrimmed text it is given', () => {
      expect(estimateCreditSeconds(`  ${latin(998)}  `)).toBe(
        estimateCreditSeconds(latin(1002))
      );
    });

    it('scales with speed: faster speech is shorter', () => {
      expect(estimateCreditSeconds(latin(1000), 2)).toBe(47);
      expect(estimateCreditSeconds(latin(1000), 0.5)).toBe(188);
    });

    it('clamps speed to the accepted range so it can never undercut the audio', () => {
      expect(estimateCreditSeconds(latin(1000), 10)).toBe(47);
      expect(estimateCreditSeconds(latin(1000), 0.1)).toBe(188);
    });

    it('allows for F5-TTS slowing a text under 10 bytes', () => {
      // 9 bytes at 0.3 x speed: 9 * 0.094 / 0.3 = 2.82 s.
      expect(estimateCreditSeconds('Hello you')).toBe(3);
      expect(estimateCreditSeconds('Hello you!')).toBe(1);
    });

    it('ignores a nonsensical speed and never reserves less than a second', () => {
      expect(estimateCreditSeconds(latin(1000), 0)).toBe(94);
      expect(estimateCreditSeconds(latin(1000), Number.NaN)).toBe(94);
      expect(estimateCreditSeconds('a')).toBe(1);
      expect(estimateCreditSeconds('')).toBe(1);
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
