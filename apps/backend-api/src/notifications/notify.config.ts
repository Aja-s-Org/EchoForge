/**
 * "Clone finished" emails (#120). All plain environment variables, set by
 * Terraform on the API Lambda (infrastructure/aws/lambda.tf):
 *
 * - `VOICE_NOTIFY_MIN_SECONDS`: only clones whose estimate is over this many
 *   seconds get an email (default 300, five minutes). Shorter clones finish
 *   while the user is still watching.
 * - `VOICE_NOTIFY_MAILER`: `ses` sends with Amazon SES, `log` (the default
 *   outside AWS) logs that an email would have gone out, `off` sends nothing.
 * - `VOICE_NOTIFY_FROM`: the verified SES sender address. `ses` without it
 *   is treated as `off`.
 * - `VOICE_NOTIFY_SITE_URL`: the site's public URL, e.g.
 *   `https://app.example.com`, for the link to History. Emails are off
 *   without it, because a link is the point of the email.
 */
export const DEFAULT_VOICE_NOTIFY_MIN_SECONDS = 300;

export type VoiceNotifyMailerKind = 'ses' | 'log' | 'off';

export interface VoiceNotifyConfig {
  minSeconds: number;
  mailer: VoiceNotifyMailerKind;
  /** Set when `mailer` is `ses`. */
  from?: string;
  /** No trailing slash. Missing turns the emails off. */
  siteUrl?: string;
}

export function getVoiceNotifyConfig(
  env: NodeJS.ProcessEnv = process.env
): VoiceNotifyConfig {
  const minRaw = (env['VOICE_NOTIFY_MIN_SECONDS'] ?? '').trim();
  const minParsed = Number(minRaw);
  const minSeconds =
    minRaw !== '' && Number.isFinite(minParsed) && minParsed >= 0
      ? minParsed
      : DEFAULT_VOICE_NOTIFY_MIN_SECONDS;

  const from = (env['VOICE_NOTIFY_FROM'] ?? '').trim() || undefined;
  const siteUrl = normalizeSiteUrl(env['VOICE_NOTIFY_SITE_URL']);
  const requested = (env['VOICE_NOTIFY_MAILER'] ?? '').trim().toLowerCase();
  let mailer: VoiceNotifyMailerKind =
    requested === 'ses' || requested === 'off' ? requested : 'log';
  if (mailer === 'ses' && !from) mailer = 'off';
  if (!siteUrl) mailer = 'off';

  return {
    minSeconds,
    mailer,
    ...(mailer === 'ses' && from ? { from } : {}),
    ...(siteUrl ? { siteUrl } : {}),
  };
}

/** An http(s) origin with an optional path, without a trailing slash. */
export function normalizeSiteUrl(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.search || url.hash) return undefined;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
