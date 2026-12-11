import { RESULT_AUDIO_TTL_MS } from '../config/voice-constants.js';
import type { VoiceJob } from '../jobs/job-store.js';

/** The web app's routes the email links to (apps/web/src/state/useRoute.ts). */
const JOB_ID = /^[a-f0-9]{32}$/;

/**
 * The clone on the History page (#118): `<site>/#/history/<jobId>`. Never a
 * file link: the page signs a fresh, short-lived download URL for the
 * signed-in owner, so a forwarded email gives nobody else the audio.
 */
export function historyLink(siteUrl: string, jobId: string): string {
  const base = siteUrl.replace(/\/+$/, '');
  return JOB_ID.test(jobId) ? `${base}/#/history/${jobId}` : `${base}/#/history`;
}

export function settingsLink(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/#/settings`;
}

export interface CloneEmailInput {
  job: Pick<VoiceJob, 'id' | 'status' | 'createdAt' | 'completedAt' | 'kind'>;
  siteUrl: string;
  /** The threshold the clone's estimate was over, for the footer. */
  minSeconds: number;
  name?: string;
  /** Used when the job has no `completedAt`. */
  now?: Date;
}

export interface CloneEmail {
  subject: string;
  text: string;
  html: string;
}

/**
 * The "clone finished" email (#120): says whether the clone completed or
 * failed, links to it on History, and for a completed clone says when the
 * audio is deleted. It never includes the clone's text.
 */
export function buildCloneEmail(input: CloneEmailInput): CloneEmail {
  const { job, siteUrl } = input;
  const link = historyLink(siteUrl, job.id);
  const settings = settingsLink(siteUrl);
  const started = formatUtc(job.createdAt);
  const greeting = input.name ? `Hi ${input.name},` : 'Hi,';
  const threshold = formatDuration(input.minSeconds);
  const words = emailWords(job.kind);
  const footer = `You're getting this because the ${words.job} was expected to take over ${threshold}. You can turn these emails off in Settings: ${settings}`;

  if (job.status === 'completed') {
    const finished = job.completedAt ?? input.now ?? new Date();
    const expires = formatUtc(new Date(finished.getTime() + RESULT_AUDIO_TTL_MS));
    const lines = [
      greeting,
      `Your ${words.result} from ${started} is ready.`,
      `Listen to it and download it from your history: ${link}`,
      `The audio is kept for 24 hours, until ${expires}, so download it before then if you want to keep it.`,
      footer,
      'EchoForge',
    ];
    return {
      subject: `Your EchoForge ${words.job} is ready`,
      text: lines.join('\n\n') + '\n',
      html: html([
        paragraph(greeting),
        paragraph(`Your ${words.result} from ${started} is ready.`),
        paragraph(linkTag(link, 'Open it in your history'), true),
        paragraph(
          `The audio is kept for 24 hours, until ${expires}, so download it before then if you want to keep it.`
        ),
        small(footer, settings),
        paragraph('EchoForge'),
      ]),
    };
  }

  const lines = [
    greeting,
    `Your ${words.started} from ${started} didn't finish. Any credits held for it were returned.`,
    `See what happened in your history: ${link}`,
    words.again,
    footer,
    'EchoForge',
  ];
  return {
    subject: `Your EchoForge ${words.job} didn't finish`,
    text: lines.join('\n\n') + '\n',
    html: html([
      paragraph(greeting),
      paragraph(
        `Your ${words.started} from ${started} didn't finish. Any credits held for it were returned.`
      ),
      paragraph(linkTag(link, 'See what happened in your history'), true),
      paragraph(words.again),
      small(footer, settings),
      paragraph('EchoForge'),
    ]),
  };
}

/** How the email names the job: a clone, or an enhancement (#162). */
function emailWords(kind: VoiceJob['kind']): {
  job: string;
  result: string;
  started: string;
  again: string;
} {
  return kind === 'enhance'
    ? {
        job: 'enhancement',
        result: 'enhanced recording',
        started: 'recording enhancement',
        again: 'You can start it again from the Enhance page.',
      }
    : {
        job: 'clone',
        result: 'voice clone',
        started: 'voice clone',
        again: 'You can start the clone again from the home page.',
      };
}

/** e.g. `7 Dec 2026, 14:05 UTC`. */
export function formatUtc(date: Date): string {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }).format(date);
  return `${formatted} UTC`;
}

/** `5 minutes`, `1 minute`, `90 seconds`. */
export function formatDuration(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const whole = Math.round(seconds);
  return `${whole} second${whole === 1 ? '' : 's'}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function paragraph(content: string, raw = false): string {
  return `<p style="margin:0 0 16px">${raw ? content : escapeHtml(content)}</p>`;
}

function linkTag(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

/** The footer, with the Settings URL turned into a link. */
function small(text: string, settings: string): string {
  const [before] = text.split(settings);
  return `<p style="margin:0 0 16px;font-size:13px;color:#555">${escapeHtml(
    before ?? text
  )}${linkTag(settings, settings)}</p>`;
}

function html(paragraphs: string[]): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8"></head>',
    '<body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">',
    ...paragraphs,
    '</body></html>',
  ].join('\n');
}
