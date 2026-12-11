import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildVoiceConsentRecord,
  hashClientIp,
  VOICE_CONSENT_OUTDATED_CODE,
  VOICE_CONSENT_REQUIRED_CODE,
  VOICE_CONSENT_TEXT,
  VOICE_CONSENT_VERSION,
  voiceConsentIpSalt,
  voiceConsentProblem,
} from './voice-consent.js';

describe('voice consent (#119)', () => {
  it('has a versioned wording', () => {
    expect(VOICE_CONSENT_VERSION).toMatch(/^consent-v\d+$/);
    expect(VOICE_CONSENT_TEXT).toBe(
      'I am the person in this recording, or I have their permission to clone their voice.',
    );
  });

  it('accepts only an accepted attestation of the current version', () => {
    expect(voiceConsentProblem({ accepted: true, version: VOICE_CONSENT_VERSION })).toBeNull();
    expect(voiceConsentProblem(undefined)?.code).toBe(VOICE_CONSENT_REQUIRED_CODE);
    expect(
      voiceConsentProblem({ accepted: false, version: VOICE_CONSENT_VERSION })?.code,
    ).toBe(VOICE_CONSENT_REQUIRED_CODE);
    expect(voiceConsentProblem({ accepted: true, version: 'consent-v0' })?.code).toBe(
      VOICE_CONSENT_OUTDATED_CODE,
    );
    expect(voiceConsentProblem({ accepted: true })?.code).toBe(VOICE_CONSENT_OUTDATED_CODE);
  });

  it.each([
    ['a bare true', true],
    ['null', null],
    ['a string', 'yes'],
    ['an array', [true, VOICE_CONSENT_VERSION]],
    ['accepted as a string', { accepted: 'true', version: VOICE_CONSENT_VERSION }],
    ['accepted as 1', { accepted: 1, version: VOICE_CONSENT_VERSION }],
  ])('classifies %s as VoiceConsentRequired', (_label, consent) => {
    expect(voiceConsentProblem(consent)?.code).toBe(VOICE_CONSENT_REQUIRED_CODE);
  });

  it.each([
    ['a missing version', { accepted: true }],
    ['a numeric version', { accepted: true, version: 1 }],
    ['a null version', { accepted: true, version: null }],
    ['an array version', { accepted: true, version: [VOICE_CONSENT_VERSION] }],
  ])('classifies %s as VoiceConsentOutdated', (_label, consent) => {
    expect(voiceConsentProblem(consent)?.code).toBe(VOICE_CONSENT_OUTDATED_CODE);
  });

  it('uses VOICE_CONSENT_IP_SALT, or a salt derived from the signing key', () => {
    expect(voiceConsentIpSalt({ VOICE_CONSENT_IP_SALT: ' pepper ' })).toBe('pepper');
    const derived = voiceConsentIpSalt({ WEB_SESSION_SIGNING_KEY: 'k'.repeat(64) });
    expect(derived).toMatch(/^[a-f0-9]{64}$/);
    // Not the signing key itself, so the record never carries or reveals it.
    expect(derived).not.toContain('k'.repeat(64));
    expect(voiceConsentIpSalt({})).toBe('');
  });

  it('hashes the IP with HMAC-SHA256 under the salt, and only with both', () => {
    expect(hashClientIp('203.0.113.9', 'pepper')).toBe(
      createHmac('sha256', 'pepper').update('203.0.113.9').digest('hex'),
    );
    expect(hashClientIp('203.0.113.9', 'other')).not.toBe(hashClientIp('203.0.113.9', 'pepper'));
    expect(hashClientIp(undefined, 'pepper')).toBeUndefined();
    expect(hashClientIp('203.0.113.9', '')).toBeUndefined();
  });

  it('builds the record without the raw IP', () => {
    const record = buildVoiceConsentRecord({
      version: VOICE_CONSENT_VERSION,
      ownerSub: 'sub-ada',
      webSessionId: 'a'.repeat(32),
      clientIp: '2001:db8::1',
      now: new Date('2026-12-06T10:00:00.000Z'),
      salt: 'pepper',
    });

    expect(record).toEqual({
      version: VOICE_CONSENT_VERSION,
      acceptedAt: '2026-12-06T10:00:00.000Z',
      ownerSub: 'sub-ada',
      webSessionId: 'a'.repeat(32),
      ipHash: hashClientIp('2001:db8::1', 'pepper'),
    });
    expect(JSON.stringify(record)).not.toContain('2001:db8::1');
  });
});
