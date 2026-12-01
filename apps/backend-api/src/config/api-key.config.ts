import { createHash, timingSafeEqual } from 'crypto';

/**
 * Accepted API keys come from a secret injected as a plain environment
 * variable (Secret Manager on Cloud Run, any secret store elsewhere). Prefixes
 * alone are not credentials: without this variable every API key is rejected,
 * so a forged `sk_…` string cannot bypass Turnstile or web-session ownership.
 */
export const API_KEYS_ENV = 'ECHOFORGE_API_KEYS';
const API_KEY_PREFIXES = ['sk_', 'ek_', 'vc_'] as const;

export function getConfiguredApiKeys(): string[] {
  return (process.env[API_KEYS_ENV] ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0 && isKnownPrefix(key));
}

/** Compare hashed values so neither the key nor its length is leaked by timing. */
export function validateApiKey(candidate: string): boolean {
  const configured = getConfiguredApiKeys();
  if (configured.length === 0 || !isKnownPrefix(candidate)) return false;

  const candidateHash = hash(candidate);
  return configured.some((key) => timingSafeEqual(candidateHash, hash(key)));
}

function isKnownPrefix(key: string): boolean {
  return API_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function hash(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
