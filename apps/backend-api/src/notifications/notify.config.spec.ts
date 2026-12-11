import { describe, expect, it } from 'vitest';
import { getVoiceNotifyConfig, normalizeSiteUrl } from './notify.config.js';

describe('getVoiceNotifyConfig (#120)', () => {
  it('defaults to five minutes, the log mailer, and off without a site URL', () => {
    expect(getVoiceNotifyConfig({})).toEqual({ minSeconds: 300, mailer: 'off' });
    expect(getVoiceNotifyConfig({ VOICE_NOTIFY_SITE_URL: 'http://localhost:4200' })).toEqual({
      minSeconds: 300,
      mailer: 'log',
      siteUrl: 'http://localhost:4200',
    });
  });

  it('uses SES only with a sender and a site URL', () => {
    const env = {
      VOICE_NOTIFY_MAILER: 'ses',
      VOICE_NOTIFY_FROM: ' sender@example.test ',
      VOICE_NOTIFY_SITE_URL: 'https://app.example.com/',
      VOICE_NOTIFY_MIN_SECONDS: '600',
    };
    expect(getVoiceNotifyConfig(env)).toEqual({
      minSeconds: 600,
      mailer: 'ses',
      from: 'sender@example.test',
      siteUrl: 'https://app.example.com',
    });
    expect(getVoiceNotifyConfig({ ...env, VOICE_NOTIFY_FROM: '' }).mailer).toBe('off');
    expect(getVoiceNotifyConfig({ ...env, VOICE_NOTIFY_SITE_URL: '' }).mailer).toBe('off');
    expect(getVoiceNotifyConfig({ ...env, VOICE_NOTIFY_MAILER: 'off' }).mailer).toBe('off');
  });

  it('ignores a threshold that is not a number', () => {
    expect(getVoiceNotifyConfig({ VOICE_NOTIFY_MIN_SECONDS: 'soon' }).minSeconds).toBe(300);
    expect(getVoiceNotifyConfig({ VOICE_NOTIFY_MIN_SECONDS: '-5' }).minSeconds).toBe(300);
    expect(getVoiceNotifyConfig({ VOICE_NOTIFY_MIN_SECONDS: '0' }).minSeconds).toBe(0);
  });
});

describe('normalizeSiteUrl', () => {
  it('keeps http(s) URLs without a trailing slash, query or fragment', () => {
    expect(normalizeSiteUrl('https://d111.cloudfront.net/')).toBe('https://d111.cloudfront.net');
    expect(normalizeSiteUrl('https://example.com/app/')).toBe('https://example.com/app');
    expect(normalizeSiteUrl('ftp://example.com')).toBeUndefined();
    expect(normalizeSiteUrl('https://example.com/?x=1')).toBeUndefined();
    expect(normalizeSiteUrl('https://example.com/#/history')).toBeUndefined();
    expect(normalizeSiteUrl('not a url')).toBeUndefined();
    expect(normalizeSiteUrl(undefined)).toBeUndefined();
  });
});
