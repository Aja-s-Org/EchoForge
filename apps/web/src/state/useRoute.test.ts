import { describe, expect, it } from 'vitest';
import {
  accountHref,
  ADMIN_HREF,
  adminCloneHref,
  HISTORY_HREF,
  jobHref,
  parseRoute,
  SETTINGS_HREF,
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
