import { Logger } from '@nestjs/common';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { VoiceNotifyConfig } from './notify.config.js';

/** One email: plain text plus a simple HTML version of the same words. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Sends the "clone finished" emails (#120). SES on AWS, a logging mailer
 * locally, and a fake in tests, so CI never sends real email.
 */
export interface Mailer {
  readonly kind: string;
  send(message: MailMessage): Promise<void>;
}

export const MAILER = Symbol('MAILER');

/**
 * A send that failed.
 *
 * - `transient`: SES answered and clearly did not take the message
 *   (throttling, a 5xx). Worth retrying.
 * - `ambiguous`: no clear answer (a timeout, a dropped connection). SES may
 *   already have accepted the message, so a retry could send it twice.
 * - neither: permanent (an unverified recipient while SES is in the sandbox,
 *   a rejected message); it would fail the same way again.
 */
export class MailSendError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    readonly ambiguous = false
  ) {
    super(message);
    this.name = 'MailSendError';
  }
}

/** Sends nothing: emails are turned off on this deployment. */
export class NoopMailer implements Mailer {
  readonly kind = 'off';

  async send(): Promise<void> {
    // Turned off.
  }
}

/**
 * Local development: logs that an email would have gone out, with its
 * subject and length. The address and the body are not logged.
 */
export class LogMailer implements Mailer {
  readonly kind = 'log';
  private readonly logger = new Logger('LogMailer');

  async send(message: MailMessage): Promise<void> {
    this.logger.log(
      `Would send "${message.subject}" (${message.text.length} characters of text)`
    );
  }
}

/** The subset of the SESv2 client the mailer uses; replaced in tests. */
export interface SesClientLike {
  send(command: SendEmailCommand): Promise<unknown>;
}

/**
 * Amazon SES (v2 SendEmail) from the one verified sender identity. The API
 * role may send only from that identity (infrastructure/aws/notify.tf).
 */
export class SesMailer implements Mailer {
  readonly kind = 'ses';
  private client: SesClientLike | undefined;

  constructor(
    private readonly from: string,
    client?: SesClientLike
  ) {
    this.client = client;
  }

  async send(message: MailMessage): Promise<void> {
    this.client ??= new SESv2Client({});
    try {
      await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: this.from,
          Destination: { ToAddresses: [message.to] },
          Content: {
            Simple: {
              Subject: { Data: message.subject, Charset: 'UTF-8' },
              Body: {
                Text: { Data: message.text, Charset: 'UTF-8' },
                Html: { Data: message.html, Charset: 'UTF-8' },
              },
            },
          },
        })
      );
    } catch (error) {
      const ambiguous = isAmbiguousSendError(error);
      throw new MailSendError(
        `SES SendEmail failed: ${errorName(error)}`,
        !ambiguous && isTransientAwsError(error),
        ambiguous
      );
    }
  }
}

export function createMailer(config: VoiceNotifyConfig): Mailer {
  if (config.mailer === 'ses' && config.from) return new SesMailer(config.from);
  if (config.mailer === 'log') return new LogMailer();
  return new NoopMailer();
}

const TRANSIENT_NAMES = new Set([
  'TooManyRequestsException',
  'ThrottlingException',
  'Throttling',
  'InternalFailure',
  'ServiceUnavailable',
  'TimeoutError',
  'NetworkingError',
]);

/** Throttling, a server-side 5xx or a network error: worth another try. */
export function isTransientAwsError(error: unknown): boolean {
  const value = error as {
    name?: unknown;
    $retryable?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    $fault?: unknown;
  } | null;
  if (!value || typeof value !== 'object') return false;
  if (value.$retryable) return true;
  if (typeof value.name === 'string' && TRANSIENT_NAMES.has(value.name)) return true;
  if (value.$fault === 'server') return true;
  const status = value.$metadata?.httpStatusCode;
  return typeof status === 'number' && (status === 429 || status >= 500);
}

const AMBIGUOUS_NAMES = new Set([
  'TimeoutError',
  'NetworkingError',
  'RequestTimeout',
  'RequestTimeoutException',
  'AbortError',
]);

const AMBIGUOUS_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
]);

/**
 * A timeout or a connection lost mid-request: the request may have reached
 * SES, and SES may have accepted the message, before the answer was lost.
 */
export function isAmbiguousSendError(error: unknown): boolean {
  const value = error as { name?: unknown; code?: unknown } | null;
  if (!value || typeof value !== 'object') return false;
  if (typeof value.name === 'string' && AMBIGUOUS_NAMES.has(value.name)) return true;
  return typeof value.code === 'string' && AMBIGUOUS_CODES.has(value.code);
}

/** An error's name only: AWS messages can quote the request (addresses). */
export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name === 'string' && name) return name;
  return 'unknown error';
}
