import { describe, expect, it } from 'vitest';
import {
  accountHref,
  ADMIN_HREF,
  adminCloneHref,
  HISTORY_HREF,
  historyCloneHref,
  jobHref,
  parseRoute,
  rememberReturnTo,
  RETURN_TO_KEY,
  SETTINGS_HREF,
  takeReturnTo,
} from './useRoute';

describe('parseRoute', () => {
  it('reads job pages and falls back to home', () => {
    const id = 'a'.repeat(32);
    expect(parseRoute(jobHref(id))).toEqual({ name: 'job', jobId: id });
    expect(parseRoute('#/jobs/not-an-id')).toEqual({ name: 'home' });
    expect(parseRoute('')).toEqual({ name: 'home' });
  });

  it('reads the account pages', () => {
    expect(parseRoute(accountHref('sign-up'))).toEqual({ name: 'account', page: 'sign-up' });
    expect(parseRoute('#/confirm')).toEqual({ name: 'account', page: 'confirm' });
    expect(parseRoute('#/log-in')).toEqual({ name: 'account', page: 'log-in' });
    expect(parseRoute('#/forgot-password')).toEqual({
      name: 'account',
      page: 'forgot-password',
    });
    expect(parseRoute('#/log-in/extra')).toEqual({ name: 'home' });
  });

  it('reads the history page (#118)', () => {
    expect(parseRoute(HISTORY_HREF)).toEqual({ name: 'history' });
    expect(parseRoute('#/history/x')).toEqual({ name: 'home' });
  });

  it('reads one clone on the history page, as the email links it (#120)', () => {
    const id = '0123456789abcdef0123456789abcdef';
    expect(historyCloneHref(id)).toBe(`#/history/${id}`);
    expect(parseRoute(historyCloneHref(id))).toEqual({ name: 'history', jobId: id });
    expect(parseRoute(`#/history/${id}/x`)).toEqual({ name: 'home' });
    expect(parseRoute(`#/history/${id.toUpperCase()}`)).toEqual({ name: 'home' });
  });

  it('remembers a history link to open once after logging in (#120)', () => {
    const link = historyCloneHref('c'.repeat(32));
    rememberReturnTo(link);
    expect(window.sessionStorage.getItem(RETURN_TO_KEY)).toBe(link);
    expect(takeReturnTo()).toBe(link);
    expect(takeReturnTo()).toBeUndefined();

    // Only history pages are kept.
    rememberReturnTo(SETTINGS_HREF);
    expect(takeReturnTo()).toBeUndefined();
    window.sessionStorage.setItem(RETURN_TO_KEY, 'https://evil.example/');
    expect(takeReturnTo()).toBeUndefined();
  });

  it('reads the admin page and a clone in it (#117)', () => {
    const id = 'b'.repeat(32);
    expect(parseRoute(ADMIN_HREF)).toEqual({ name: 'admin' });
    expect(parseRoute(adminCloneHref(id))).toEqual({ name: 'admin', jobId: id });
    expect(parseRoute('#/admin/clones/nope')).toEqual({ name: 'home' });
    expect(parseRoute('#/admin/x')).toEqual({ name: 'home' });
  });

  it('reads the settings page (#116)', () => {
    expect(parseRoute(SETTINGS_HREF)).toEqual({ name: 'settings' });
    expect(parseRoute('#/settings/x')).toEqual({ name: 'home' });
  });
});
