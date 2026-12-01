/**
 * sessionStorage helpers. Everything this app remembers lives in the tab's
 * sessionStorage: a reload keeps it, closing the tab clears it, and a new tab
 * starts empty. Reads tolerate missing or corrupt values and storage that is
 * unavailable (private modes, blocked storage).
 */

export const SESSION_KEY = 'echoforge.session';
export const JOBS_KEY = 'echoforge.jobs';

export function readJson<T>(key: string): T | undefined {
  try {
    const raw = window.sessionStorage.getItem(key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function writeJson(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the app still works for this page view.
  }
}

export function removeKey(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore: nothing to clear.
  }
}
