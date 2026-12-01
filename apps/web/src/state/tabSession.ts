import type { WebSession } from '../api/types';
import { readJson, removeKey, SESSION_KEY, writeJson } from './storage';

/** Refresh this long before expiry so a request never goes out on a dying token. */
export const REFRESH_MARGIN_MS = 60_000;

function isWebSession(value: unknown): value is WebSession {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<WebSession>;
  return (
    typeof candidate.token === 'string' &&
    candidate.token.split('.').length === 3 &&
    typeof candidate.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(candidate.expiresAt))
  );
}

export function loadSession(): WebSession | undefined {
  const stored = readJson<unknown>(SESSION_KEY);
  return isWebSession(stored) ? stored : undefined;
}

export function saveSession(session: WebSession): void {
  writeJson(SESSION_KEY, { token: session.token, expiresAt: session.expiresAt });
}

export function clearSession(): void {
  removeKey(SESSION_KEY);
}

export function needsRefresh(session: WebSession, now = Date.now()): boolean {
  return Date.parse(session.expiresAt) - REFRESH_MARGIN_MS <= now;
}
