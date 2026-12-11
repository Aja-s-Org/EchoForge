import { describe, expect, it } from 'vitest';
import {
  buildCloneEmail,
  formatDuration,
  formatUtc,
  historyLink,
  settingsLink,
} from './clone-email.js';

const ID = '0123456789abcdef0123456789abcdef';
const SITE = 'https://app.example.com';

describe('clone email links (#120)', () => {
  it('links to the clone on the History page', () => {
    expect(historyLink(SITE, ID)).toBe(`${SITE}/#/history/${ID}`);
    expect(historyLink(`${SITE}/`, ID)).toBe(`${SITE}/#/history/${ID}`);
    expect(historyLink('https://d111.cloudfront.net', ID)).toBe(
      `https://d111.cloudfront.net/#/history/${ID}`
    );
  });

  it('falls back to the History page for an id the web app would not route', () => {
    expect(historyLink(SITE, 'not-a-job-id')).toBe(`${SITE}/#/history`);
    expect(historyLink(SITE, `${ID}/../x`)).toBe(`${SITE}/#/history`);
  });

  it('links to Settings for the opt-out', () => {
    expect(settingsLink(`${SITE}/`)).toBe(`${SITE}/#/settings`);
  });
});

describe('buildCloneEmail (#120)', () => {
  const createdAt = new Date('2026-12-07T09:30:00.000Z');
  const completedAt = new Date('2026-12-07T09:42:00.000Z');

  it('says a completed clone is ready, links to History and says when the audio expires', () => {
    const email = buildCloneEmail({
      job: { id: ID, status: 'completed', createdAt, completedAt },
      siteUrl: SITE,
      minSeconds: 300,
      name: 'Ada',
    });

    expect(email.subject).toBe('Your EchoForge clone is ready');
    expect(email.text).toContain('Hi Ada,');
    expect(email.text).toContain('7 Dec 2026, 09:30 UTC');
    expect(email.text).toContain(`${SITE}/#/history/${ID}`);
    expect(email.text).toContain('kept for 24 hours, until 8 Dec 2026, 09:42 UTC');
    expect(email.text).toContain('over 5 minutes');
    expect(email.text).toContain(`${SITE}/#/settings`);
    expect(email.html).toContain(`href="${SITE}/#/history/${ID}"`);
    expect(email.html).toContain(`href="${SITE}/#/settings"`);
    expect(email.html).toContain('until 8 Dec 2026, 09:42 UTC');
  });

  it('says a failed clone did not finish, without an expiry', () => {
    const email = buildCloneEmail({
      job: { id: ID, status: 'failed', createdAt, completedAt },
      siteUrl: SITE,
      minSeconds: 300,
    });

    expect(email.subject).toBe("Your EchoForge clone didn't finish");
    expect(email.text.startsWith('Hi,')).toBe(true);
    expect(email.text).toContain("didn't finish");
    expect(email.text).toContain('credits held for it were returned');
    expect(email.text).toContain(`${SITE}/#/history/${ID}`);
    expect(email.text).not.toContain('24 hours');
  });

  it('names an enhancement job as one (#162)', () => {
    const ready = buildCloneEmail({
      job: { id: ID, kind: 'enhance', status: 'completed', createdAt, completedAt },
      siteUrl: SITE,
      minSeconds: 300,
    });
    expect(ready.subject).toBe('Your EchoForge enhancement is ready');
    expect(ready.text).toContain('Your enhanced recording from 7 Dec 2026, 09:30 UTC is ready.');
    expect(ready.text).toContain('the enhancement was expected to take over 5 minutes');
    expect(ready.text).not.toContain('clone');

    const failed = buildCloneEmail({
      job: { id: ID, kind: 'enhance', status: 'failed', createdAt, completedAt },
      siteUrl: SITE,
      minSeconds: 300,
    });
    expect(failed.subject).toBe("Your EchoForge enhancement didn't finish");
    expect(failed.text).toContain('Enhance page');
    expect(failed.text).not.toContain('clone');
  });

  it('escapes the name in the HTML', () => {
    const email = buildCloneEmail({
      job: { id: ID, status: 'completed', createdAt, completedAt },
      siteUrl: SITE,
      minSeconds: 300,
      name: '<b>Ada</b> & co',
    });
    expect(email.html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt; &amp; co,');
    expect(email.html).not.toContain('<b>Ada</b>');
  });

  it('counts the expiry from now when the job has no completedAt', () => {
    const email = buildCloneEmail({
      job: { id: ID, status: 'completed', createdAt },
      siteUrl: SITE,
      minSeconds: 300,
      now: new Date('2026-12-07T12:00:00.000Z'),
    });
    expect(email.text).toContain('until 8 Dec 2026, 12:00 UTC');
  });
});

describe('formatting', () => {
  it('formats times in UTC and durations in words', () => {
    expect(formatUtc(new Date('2026-01-02T03:04:00.000Z'))).toBe('2 Jan 2026, 03:04 UTC');
    expect(formatDuration(300)).toBe('5 minutes');
    expect(formatDuration(60)).toBe('1 minute');
    expect(formatDuration(90)).toBe('90 seconds');
    expect(formatDuration(1)).toBe('1 second');
  });
});
