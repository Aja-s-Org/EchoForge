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
  | { name: 'job'; jobId: string }
  | { name: 'account'; page: AccountPage }
  | { name: 'history' }
  | { name: 'settings' }
  /** Admin tools (#117); `jobId` opens one clone's details. */
  | { name: 'admin'; jobId?: string };

/** The logged-in user's clone history (#118). */
export const HISTORY_HREF = '#/history';
/** Settings (#116): the theme for everyone, the account when logged in. */
export const SETTINGS_HREF = '#/settings';
/** Admin tools (#117), for members of the admin group. */
export const ADMIN_HREF = '#/admin';
export const adminCloneHref = (jobId: string) => `${ADMIN_HREF}/clones/${jobId}`;

export function parseRoute(hash: string): Route {
  const match = /^#\/jobs\/([a-f0-9]{32})$/.exec(hash);
  if (match?.[1]) return { name: 'job', jobId: match[1] };
  if (hash === HISTORY_HREF) return { name: 'history' };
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
