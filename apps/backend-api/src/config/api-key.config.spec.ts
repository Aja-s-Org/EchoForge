import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConfiguredApiKeys, validateApiKey } from './api-key.config.js';

describe('validateApiKey', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts only keys listed in ECHOFORGE_API_KEYS', () => {
    vi.stubEnv('ECHOFORGE_API_KEYS', ' sk_real-key-123 , ek_partner-key-123 ');
    expect(validateApiKey('sk_real-key-123')).toBe(true);
    expect(validateApiKey('ek_partner-key-123')).toBe(true);
    expect(validateApiKey('sk_made-up-key-123')).toBe(false);
  });

  it('rejects everything when no keys are configured', () => {
    vi.stubEnv('ECHOFORGE_API_KEYS', '');
    expect(validateApiKey('sk_real-key-123')).toBe(false);
  });

  it('drops configured entries without a known prefix', () => {
    vi.stubEnv('ECHOFORGE_API_KEYS', 'sk_real-key-123,plain-secret');
    expect(getConfiguredApiKeys()).toEqual(['sk_real-key-123']);
    expect(validateApiKey('plain-secret')).toBe(false);
  });
});
