import { describe, expect, it, vi } from 'vitest';
import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import {
  LogMailer,
  MailSendError,
  NoopMailer,
  SesMailer,
  createMailer,
  isAmbiguousSendError,
  isTransientAwsError,
} from './mailer.js';

const message = {
  to: 'owner@example.test',
  subject: 'Your EchoForge clone is ready',
  text: 'Plain words',
  html: '<p>Plain words</p>',
};

describe('SesMailer (#120)', () => {
  it('sends plain text and HTML from the verified sender, through a fake client', async () => {
    const send = vi.fn().mockResolvedValue({ MessageId: 'm-1' });
    await new SesMailer('sender@example.test', { send }).send(message);

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as SendEmailCommand;
    expect(command).toBeInstanceOf(SendEmailCommand);
    expect(command.input).toEqual({
      FromEmailAddress: 'sender@example.test',
      Destination: { ToAddresses: ['owner@example.test'] },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            Html: { Data: message.html, Charset: 'UTF-8' },
          },
        },
      },
    });
  });

  it('marks throttling as transient and a rejected message as permanent', async () => {
    const throttled = Object.assign(new Error('slow down'), {
      name: 'TooManyRequestsException',
      $metadata: { httpStatusCode: 429 },
    });
    const rejected = Object.assign(new Error('Email address is not verified'), {
      name: 'MessageRejected',
      $metadata: { httpStatusCode: 400 },
    });

    await expect(
      new SesMailer('s@example.test', { send: vi.fn().mockRejectedValue(throttled) }).send(message)
    ).rejects.toMatchObject({ name: 'MailSendError', transient: true });
    const error = await new SesMailer('s@example.test', {
      send: vi.fn().mockRejectedValue(rejected),
    })
      .send(message)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MailSendError);
    expect((error as MailSendError).transient).toBe(false);
    // The address is never in the error message.
    expect((error as MailSendError).message).not.toContain('owner@example.test');
  });

  it('marks a timeout or a dropped connection as ambiguous, not transient', async () => {
    for (const failure of [
      Object.assign(new Error('timed out'), { name: 'TimeoutError', $retryable: {} }),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ]) {
      const error = await new SesMailer('s@example.test', {
        send: vi.fn().mockRejectedValue(failure),
      })
        .send(message)
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: 'MailSendError', transient: false, ambiguous: true });
    }
  });
});

describe('isAmbiguousSendError', () => {
  it('recognises timeouts and lost connections only', () => {
    expect(isAmbiguousSendError({ name: 'TimeoutError' })).toBe(true);
    expect(isAmbiguousSendError({ name: 'NetworkingError' })).toBe(true);
    expect(isAmbiguousSendError({ code: 'ETIMEDOUT' })).toBe(true);
    expect(isAmbiguousSendError({ name: 'ThrottlingException' })).toBe(false);
    expect(isAmbiguousSendError({ $metadata: { httpStatusCode: 503 } })).toBe(false);
    expect(isAmbiguousSendError(null)).toBe(false);
  });
});

describe('isTransientAwsError', () => {
  it('recognises retryable, throttling and server errors', () => {
    expect(isTransientAwsError({ $retryable: {} })).toBe(true);
    expect(isTransientAwsError({ name: 'ThrottlingException' })).toBe(true);
    expect(isTransientAwsError({ $fault: 'server' })).toBe(true);
    expect(isTransientAwsError({ $metadata: { httpStatusCode: 503 } })).toBe(true);
    expect(isTransientAwsError({ name: 'MessageRejected', $metadata: { httpStatusCode: 400 } })).toBe(
      false
    );
    expect(isTransientAwsError(null)).toBe(false);
    expect(isTransientAwsError('boom')).toBe(false);
  });
});

describe('createMailer', () => {
  it('picks SES, the log mailer or nothing from the config', () => {
    expect(
      createMailer({ minSeconds: 300, mailer: 'ses', from: 's@example.test', siteUrl: 'https://x' })
    ).toBeInstanceOf(SesMailer);
    expect(createMailer({ minSeconds: 300, mailer: 'log', siteUrl: 'https://x' })).toBeInstanceOf(
      LogMailer
    );
    expect(createMailer({ minSeconds: 300, mailer: 'off' })).toBeInstanceOf(NoopMailer);
    expect(createMailer({ minSeconds: 300, mailer: 'ses' })).toBeInstanceOf(NoopMailer);
  });

  it('logs without the address or the body locally', async () => {
    const mailer = new LogMailer();
    const log = vi
      .spyOn((mailer as unknown as { logger: { log: (text: string) => void } }).logger, 'log')
      .mockImplementation(() => undefined);
    await mailer.send(message);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).not.toContain('owner@example.test');
    expect(String(log.mock.calls[0]?.[0])).not.toContain('Plain words');
  });
});
