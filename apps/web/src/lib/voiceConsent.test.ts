import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  VOICE_CONSENT_OUTDATED,
  VOICE_CONSENT_REQUIRED,
  VOICE_CONSENT_TEXT,
  VOICE_CONSENT_VERSION,
} from './voiceConsent';

/** The API's copy, the source of truth (#119). */
const apiSource = readFileSync(
  resolve(__dirname, '../../../backend-api/src/config/voice-consent.ts'),
  'utf8',
);

/** The string value of `export const NAME = '...'` in the API source. */
function apiConstant(name: string): string | undefined {
  const match = new RegExp(
    `export const ${name}\\s*=\\s*'([^']*)'`,
    'm',
  ).exec(apiSource.replace(/=\s*\n\s*'/g, "= '"));
  return match?.[1];
}

describe('voice consent wording (#119)', () => {
  it('matches the API version and wording exactly', () => {
    expect(apiConstant('VOICE_CONSENT_VERSION')).toBe(VOICE_CONSENT_VERSION);
    expect(apiConstant('VOICE_CONSENT_TEXT')).toBe(VOICE_CONSENT_TEXT);
  });

  it('matches the API error codes', () => {
    expect(apiConstant('VOICE_CONSENT_REQUIRED_CODE')).toBe(VOICE_CONSENT_REQUIRED);
    expect(apiConstant('VOICE_CONSENT_OUTDATED_CODE')).toBe(VOICE_CONSENT_OUTDATED);
  });
});
