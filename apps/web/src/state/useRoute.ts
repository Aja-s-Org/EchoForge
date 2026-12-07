import { useEffect, useState } from 'react';

/** Account pages (#114). Each has a fixed hash, e.g. `#/log-in`. */
export const ACCOUNT_PAGES = [
  'sign-up',
  'confirm',
  'log-in',
  'forgot-password',
] as const;
export type AccountPage = (typeof ACCOUNT_PAGES)[number];

export type Route =
  | { name: 'home' }
  /** Voice enhancement (#162). */
  | { name: 'enhance' }
  | { name: 'job'; jobId: string }
  | { name: 'account'; page: AccountPage }
  /** `jobId` highlights one clone: the link in a "clone finished" email (#120). */
  | { name: 'history'; jobId?: string }
  | { name: 'settings' }
  /** Admin tools (#117); `jobId` opens one clone's details. */
  | { name: 'admin'; jobId?: string };

/** Voice enhancement (#162): clean up a recording. */
export const ENHANCE_HREF = '#/enhance';
/** The logged-in user's clone history (#118). */
export const HISTORY_HREF = '#/history';
/** One clone on the history page, as the "clone finished" email links it (#120). */
export const historyCloneHref = (jobId: string) => `${HISTORY_HREF}/${jobId}`;
/** Settings (#116): the theme for everyone, the account when logged in. */
export const SETTINGS_HREF = '#/settings';
/** Admin tools (#117), for members of the admin group. */
export const ADMIN_HREF = '#/admin';
export const adminCloneHref = (jobId: string) => `${ADMIN_HREF}/clones/${jobId}`;

export function parseRoute(hash: string): Route {
  const match = /^#\/jobs\/([a-f0-9]{32})$/.exec(hash);
  if (match?.[1]) return { name: 'job', jobId: match[1] };
  if (hash === ENHANCE_HREF) return { name: 'enhance' };
  if (hash === HISTORY_HREF) return { name: 'history' };
  const historyClone = /^#\/history\/([a-f0-9]{32})$/.exec(hash);
  if (historyClone?.[1]) return { name: 'history', jobId: historyClone[1] };
  if (hash === SETTINGS_HREF) return { name: 'settings' };
  if (hash === ADMIN_HREF) return { name: 'admin' };
  const clone = /^#\/admin\/clones\/([a-f0-9]{32})$/.exec(hash);
  if (clone?.[1]) return { name: 'admin', jobId: clone[1] };
  const page = ACCOUNT_PAGES.find(
    (candidate) => hash === accountHref(candidate)
  );
  return page ? { name: 'account', page } : { name: 'home' };
}

export const jobHref = (jobId: string) => `#/jobs/${jobId}`;
export const accountHref = (page: AccountPage) => `#/${page}`;

/**
 * Where to go after logging in, kept in the tab's sessionStorage (#120): a
 * logged-out visitor who opens the link in a "clone finished" email logs in
 * and lands back on that clone. Only history links are kept.
 */
export const RETURN_TO_KEY = 'echoforge.returnTo';

export function rememberReturnTo(hash: string): void {
  if (parseRoute(hash).name !== 'history') return;
  try {
    window.sessionStorage.setItem(RETURN_TO_KEY, hash);
  } catch {
    // Storage blocked: the visitor lands on the home page after logging in.
  }
}

/**
 * Forgets the remembered page, on logging out: the next login on this tab,
 * maybe someone else's, should not jump to it.
 */
export function clearReturnTo(): void {
  try {
    window.sessionStorage.removeItem(RETURN_TO_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** The page to open after logging in, once; undefined when there is none. */
export function takeReturnTo(): string | undefined {
  try {
    const hash = window.sessionStorage.getItem(RETURN_TO_KEY);
    window.sessionStorage.removeItem(RETURN_TO_KEY);
    return hash && parseRoute(hash).name === 'history' ? hash : undefined;
  } catch {
    return undefined;
  }
}

/** Moves to another page of this single-page app. */
export function navigate(hash: string): void {
  window.location.hash = hash;
}

/** Hash routing: the static host serves one page and no server routes are needed. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
