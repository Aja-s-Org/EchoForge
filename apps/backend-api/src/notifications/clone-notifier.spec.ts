import { describe, expect, it, vi } from 'vitest';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { JobEventsService } from '../jobs/job-events.service.js';
import { JobStore, NewVoiceJob } from '../jobs/job-store.js';
import {
  CloneNotifier,
  InlineCloneFinishedHook,
  StreamCloneFinishedHook,
  notifySkipReason,
} from './clone-notifier.js';
import { MailMessage, MailSendError, Mailer } from './mailer.js';
import { VoiceNotifyConfig } from './notify.config.js';
import { NotifyRecipient, NotifyRecipientLookup } from './notify-recipients.js';

const SITE = 'https://echoforge.example';
const OWNER = 'sub-owner';

/** Collects messages instead of sending them: CI never sends real email. */
class FakeMailer implements Mailer {
  readonly kind = 'fake';
  readonly sent: MailMessage[] = [];
  failWith: Error | undefined;

  async send(message: MailMessage): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push(message);
  }
}

class FakeRecipients implements NotifyRecipientLookup {
  readonly enabled = true;
  readonly users = new Map<string, NotifyRecipient>([
    [OWNER, { email: 'owner@example.test', name: 'Ada', notifyLongClones: true }],
  ]);
  readonly find = vi.fn(async (sub: string) => this.users.get(sub) ?? null);
}

/** An error shaped like the AWS SDK's service exceptions. */
function awsError(name: string, httpStatusCode: number, message = name): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
}

const config: VoiceNotifyConfig ={ minSeconds: 300, mailer: 'ses', from: 'x', siteUrl: SITE };

function setup(
  overrides: { config?: VoiceNotifyConfig; store?: JobStore; mode?: 'inline' | 'stream' } = {}
) {
  const store = overrides.store ?? new InMemoryJobStore();
  const mailer = new FakeMailer();
  const recipients = new FakeRecipients();
  const notifier = new CloneNotifier(
    store,
    mailer,
    recipients,
    overrides.config ?? config,
    undefined,
    overrides.mode ?? 'inline'
  );
  return { store, mailer, recipients, notifier };
}

const longJob: NewVoiceJob = {
  voiceSampleFile: 'uploads/sample.wav',
  transcription: 'A long script that must never appear in the email.',
  ownerSub: OWNER,
  webSessionId: 'w'.repeat(32),
  estimatedTime: 600,
};

async function finished(
  store: JobStore,
  status: 'completed' | 'failed',
  job: Partial<NewVoiceJob> = {}
) {
  const created = await store.create({ ...longJob, ...job });
  await store.update(created.id, {
    status,
    completedAt: new Date('2026-12-07T10:00:00.000Z'),
    ...(status === 'failed' ? { error: 'boom' } : { outputFile: 'voice_results/x.wav' }),
  });
  return created.id;
}

describe('CloneNotifier (#120)', () => {
  it('sends one email for a long completed clone, linking to History', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'sent', retry: false });

    expect(mailer.sent).toHaveLength(1);
    const [email] = mailer.sent;
    expect(email?.to).toBe('owner@example.test');
    expect(email?.subject).toBe('Your EchoForge clone is ready');
    expect(email?.text).toContain(`${SITE}/#/history/${id}`);
    expect(email?.text).toContain('24 hours');
    expect(email?.text).not.toContain('A long script');
    expect(email?.html).not.toContain('A long script');
    expect(email?.text).not.toContain('voice_results');
    expect((await store.get(id))?.notifiedAt).toBeInstanceOf(Date);
  });

  it('sends one email for a long failed clone', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'failed');

    expect((await notifier.notify(id)).outcome).toBe('sent');
    expect(mailer.sent[0]?.subject).toBe("Your EchoForge clone didn't finish");
    expect(mailer.sent[0]?.text).toContain(`${SITE}/#/history/${id}`);
  });

  it('emails the owner of a long enhancement job, worded for a recording (#162)', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed', {
      kind: 'enhance',
      transcription: undefined,
      voiceSampleFile: 'uploads/1234567890-noisy-interview.wav',
      enhancement: {
        mode: 'denoise',
        durationSeconds: 3000,
        creditRate: 0.25,
        sampleRate: 48000,
        outputFormat: 'wav',
      },
    });

    expect(await notifier.notify(id)).toEqual({ outcome: 'sent', retry: false });
    const [email] = mailer.sent;
    expect(email?.to).toBe('owner@example.test');
    expect(email?.subject).toBe('Your EchoForge enhancement is ready');
    expect(email?.text).toContain('enhanced recording');
    expect(email?.text).not.toMatch(/clone/i);
    expect(email?.text).toContain(`${SITE}/#/history/${id}`);
    expect((await store.get(id))?.notifiedAt).toBeInstanceOf(Date);
  });

  it('never sends a second email for a redelivered or replayed record', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed');

    await notifier.notify(id);
    expect(await notifier.notify(id)).toEqual({ outcome: 'already-notified', retry: false });
    expect(await notifier.notify(id)).toEqual({ outcome: 'already-notified', retry: false });
    expect(mailer.sent).toHaveLength(1);
  });

  it('sends one email when two deliveries race', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed');

    const results = await Promise.all([notifier.notify(id), notifier.notify(id)]);
    expect(results.map((result) => result.outcome).sort()).toEqual(['already-notified', 'sent']);
    expect(mailer.sent).toHaveLength(1);
  });

  it.each([
    ['short', { estimatedTime: 120 }],
    ['short', { estimatedTime: 300 }],
    ['short', { estimatedTime: undefined }],
    ['anonymous', { ownerSub: undefined }],
    ['admin', { voiceConsentExempt: 'admin' as const }],
    ['api-key', { voiceConsentExempt: 'api-key' as const, ownerSub: undefined }],
  ])('sends nothing for a %s clone', async (outcome, job) => {
    const { store, mailer, recipients, notifier } = setup();
    const id = await finished(store, 'completed', job);

    expect(await notifier.notify(id)).toEqual({ outcome, retry: false });
    expect(mailer.sent).toHaveLength(0);
    expect(recipients.find).not.toHaveBeenCalled();
    expect((await store.get(id))?.notifiedAt).toBeUndefined();
  });

  it('sends nothing to a user who turned the emails off', async () => {
    const { store, mailer, recipients, notifier } = setup();
    recipients.users.set(OWNER, { email: 'owner@example.test', notifyLongClones: false });
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'opted-out', retry: false });
    expect(mailer.sent).toHaveLength(0);
    // Nothing claimed, so turning the setting back on still works for later clones.
    expect((await store.get(id))?.notifiedAt).toBeUndefined();
  });

  it('sends nothing when the owner is gone, disabled or has no verified email', async () => {
    const { store, mailer, recipients, notifier } = setup();
    recipients.users.delete(OWNER);
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'no-recipient', retry: false });
    expect(mailer.sent).toHaveLength(0);
  });

  it('sends nothing for a job still running or one that no longer exists', async () => {
    const { store, mailer, notifier } = setup();
    const running = await store.create({ ...longJob, status: 'running' });

    expect((await notifier.notify(running.id)).outcome).toBe('not-finished');
    expect((await notifier.notify('f'.repeat(32))).outcome).toBe('not-found');
    expect(mailer.sent).toHaveLength(0);
  });

  it('uses VOICE_NOTIFY_MIN_SECONDS as the threshold', async () => {
    const { store, mailer, notifier } = setup({ config: { ...config, minSeconds: 60 } });
    const id = await finished(store, 'completed', { estimatedTime: 90 });

    expect((await notifier.notify(id)).outcome).toBe('sent');
    expect(mailer.sent[0]?.text).toContain('over 1 minute');
  });

  it('is off without a site URL or with the mailer off', async () => {
    for (const off of [
      { ...config, siteUrl: undefined },
      { ...config, mailer: 'off' as const },
    ]) {
      const { store, mailer, recipients, notifier } = setup({ config: off });
      const id = await finished(store, 'completed');
      expect(await notifier.notify(id)).toEqual({ outcome: 'disabled', retry: false });
      expect(mailer.sent).toHaveLength(0);
      expect(recipients.find).not.toHaveBeenCalled();
    }
  });

  it('is unsupported on a store without the claim', async () => {
    const store = new InMemoryJobStore() as JobStore;
    Object.defineProperty(store, 'claimNotification', { value: undefined });
    const { mailer, notifier } = setup({ store });
    const id = await finished(store, 'completed');
    expect((await notifier.notify(id)).outcome).toBe('unsupported');
    expect(mailer.sent).toHaveLength(0);
  });

  it('gives the claim back and asks for a retry after a transient send failure', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed');
    mailer.failWith = new MailSendError('throttled', true);

    expect(await notifier.notify(id)).toEqual({ outcome: 'send-failed', retry: true });
    expect((await store.get(id))?.notifiedAt).toBeUndefined();

    // The stream's retry sends it, once.
    mailer.failWith = undefined;
    expect((await notifier.notify(id)).outcome).toBe('sent');
    expect((await notifier.notify(id)).outcome).toBe('already-notified');
    expect(mailer.sent).toHaveLength(1);
  });

  it('still asks for a retry after a transient send failure whose claim was released', async () => {
    const store = new InMemoryJobStore();
    const release = vi.spyOn(store, 'releaseNotification');
    const { mailer, notifier } = setup({ store });
    const id = await finished(store, 'completed');
    mailer.failWith = new MailSendError('SES SendEmail failed: Throttling', true);
    const log = vi
      .spyOn((notifier as unknown as { logger: { error: (text: string) => void } }).logger, 'error')
      .mockImplementation(() => undefined);

    expect(await notifier.notify(id)).toEqual({ outcome: 'send-failed', retry: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('asking for a retry');
    expect(String(log.mock.calls[0]?.[0])).not.toContain('stuck');
  });

  it('does not ask for a retry when a transient send failure cannot release the claim', async () => {
    const store = new InMemoryJobStore();
    vi.spyOn(store, 'releaseNotification').mockRejectedValueOnce(
      awsError('ProvisionedThroughputExceededException', 400, 'details about owner@example.test')
    );
    const { mailer, notifier } = setup({ store });
    const id = await finished(store, 'completed');
    mailer.failWith = new MailSendError('SES SendEmail failed: Throttling', true);
    const log = vi
      .spyOn((notifier as unknown as { logger: { error: (text: string) => void } }).logger, 'error')
      .mockImplementation(() => undefined);

    expect(await notifier.notify(id)).toEqual({ outcome: 'claim-stuck', retry: false });
    expect((await store.get(id))?.notifiedAt).toBeInstanceOf(Date);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain(`claim of job ${id} is stuck`);
    expect(line).toContain('ProvisionedThroughputExceededException');
    expect(line).toContain('will not be sent');
    expect(line).not.toContain('asking for a retry');
    // Never the address or the error's message.
    expect(line).not.toContain('owner@example.test');
    expect(line).not.toContain('details about');

    // What a retry would have done: find the claim and send nothing.
    mailer.failWith = undefined;
    expect(await notifier.notify(id)).toEqual({ outcome: 'already-notified', retry: false });
    expect(mailer.sent).toHaveLength(0);
  });

  it('does not ask for a retry after a permanent send failure', async () => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'failed');
    mailer.failWith = new MailSendError('MessageRejected', false);

    expect(await notifier.notify(id)).toEqual({ outcome: 'send-failed', retry: false });
    expect(mailer.sent).toHaveLength(0);
    // The claim stays, so a replayed record does not try again.
    expect((await store.get(id))?.notifiedAt).toBeInstanceOf(Date);
    expect(await notifier.notify(id)).toEqual({ outcome: 'already-notified', retry: false });
  });

  it.each([
    ['a timeout', new MailSendError('SES SendEmail failed: TimeoutError', false, true)],
    ['an error that is not a MailSendError', new Error('unexpected')],
  ])('keeps the claim and does not retry after %s: SES may have sent it', async (_label, error) => {
    const { store, mailer, notifier } = setup();
    const id = await finished(store, 'completed');
    mailer.failWith = error;

    expect(await notifier.notify(id)).toEqual({ outcome: 'send-unconfirmed', retry: false });
    expect((await store.get(id))?.notifiedAt).toBeInstanceOf(Date);

    // A redelivered record sends nothing: at most once.
    mailer.failWith = undefined;
    expect(await notifier.notify(id)).toEqual({ outcome: 'already-notified', retry: false });
    expect(mailer.sent).toHaveLength(0);
  });

  it.each([
    ['AccessDeniedException', 400],
    ['ResourceNotFoundException', 400],
    ['InvalidParameterException', 400],
  ])('does not retry a permanent Cognito error (%s)', async (name, status) => {
    const { store, recipients, notifier } = setup();
    recipients.find.mockRejectedValueOnce(awsError(name, status, 'details about owner@example.test'));
    const id = await finished(store, 'completed');
    const log = vi
      .spyOn((notifier as unknown as { logger: { error: (text: string) => void } }).logger, 'error')
      .mockImplementation(() => undefined);

    expect(await notifier.notify(id)).toEqual({ outcome: 'lookup-failed', retry: false });
    expect((await store.get(id))?.notifiedAt).toBeUndefined();
    // Only the error's name is logged, never Cognito's message.
    expect(String(log.mock.calls[0]?.[0])).toContain(name);
    expect(String(log.mock.calls[0]?.[0])).not.toContain('owner@example.test');
  });

  it('does not retry a permanent claim error', async () => {
    const store = new InMemoryJobStore();
    vi.spyOn(store, 'claimNotification').mockRejectedValueOnce(
      awsError('AccessDeniedException', 400)
    );
    const { mailer, notifier } = setup({ store });
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'claim-failed', retry: false });
    expect(mailer.sent).toHaveLength(0);
  });

  it('asks for a retry when Cognito cannot be reached, without claiming', async () => {
    const { store, recipients, notifier } = setup();
    recipients.find.mockRejectedValueOnce(awsError('TooManyRequestsException', 429));
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'lookup-failed', retry: true });
    expect((await store.get(id))?.notifiedAt).toBeUndefined();
  });

  it('asks for a retry when the claim cannot be written', async () => {
    const store = new InMemoryJobStore();
    vi.spyOn(store, 'claimNotification').mockRejectedValueOnce(
      awsError('ThrottlingException', 400)
    );
    const { mailer, notifier } = setup({ store });
    const id = await finished(store, 'completed');

    expect(await notifier.notify(id)).toEqual({ outcome: 'claim-failed', retry: true });
    expect(mailer.sent).toHaveLength(0);
  });
});

describe('notifySkipReason (#120)', () => {
  const base = {
    id: 'a'.repeat(32),
    voiceSampleFile: 'uploads/a.wav',
    transcription: 'Hello',
    status: 'completed' as const,
    ownerSub: OWNER,
    estimatedTime: 301,
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(),
  };

  it('qualifies only a finished, owned, long, non-admin clone not yet notified', () => {
    expect(notifySkipReason(base, 300)).toBeNull();
    expect(notifySkipReason({ ...base, status: 'failed' }, 300)).toBeNull();
    expect(notifySkipReason({ ...base, status: 'generating' }, 300)).toBe('not-finished');
    expect(notifySkipReason({ ...base, notifiedAt: new Date() }, 300)).toBe('already-notified');
    expect(notifySkipReason({ ...base, estimatedTime: 300 }, 300)).toBe('short');
  });
});

describe('clone finished hooks (#120)', () => {
  it('emails from the API write inline, and leaves it to the stream on AWS', async () => {
    expect(setup({ mode: 'inline' }).notifier.hook).toBeInstanceOf(InlineCloneFinishedHook);
    expect(setup({ mode: 'stream' }).notifier.hook).toBeInstanceOf(StreamCloneFinishedHook);

    const notify = vi.fn().mockResolvedValue({ outcome: 'sent', retry: false });
    await new InlineCloneFinishedHook({ notify }).jobFinished({ id: 'a'.repeat(32) });
    expect(notify).toHaveBeenCalledWith('a'.repeat(32));
  });

  it('sends one email when a worker event completes a long clone locally', async () => {
    const store = new InMemoryJobStore();
    const events = new JobEventsService(store);
    const mailer = new FakeMailer();
    const notifier = new CloneNotifier(
      store,
      mailer,
      new FakeRecipients(),
      config,
      events,
      'inline'
    );
    notifier.onModuleInit();

    const id = await runningJob(store);
    await events.handle(completedEvent(id));
    // The same event redelivered: ignored by the store, and no second email.
    await events.handle(completedEvent(id));

    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.text).toContain(`${SITE}/#/history/${id}`);
  });

  it('sends one email when a worker event fails a long clone locally', async () => {
    const store = new InMemoryJobStore();
    const events = new JobEventsService(store);
    const mailer = new FakeMailer();
    new CloneNotifier(store, mailer, new FakeRecipients(), config, events, 'inline').onModuleInit();

    const id = await runningJob(store);
    await events.handle({
      jobId: id,
      executionName: 'exec-1',
      seq: 1,
      type: 'failed',
      at: new Date().toISOString(),
      error: 'boom',
    });

    expect(mailer.sent.map((email) => email.subject)).toEqual([
      "Your EchoForge clone didn't finish",
    ]);
  });

  it('sends nothing from the API write when the stream handles it', async () => {
    const store = new InMemoryJobStore();
    const events = new JobEventsService(store);
    const mailer = new FakeMailer();
    new CloneNotifier(store, mailer, new FakeRecipients(), config, events, 'stream').onModuleInit();

    const id = await runningJob(store);
    expect((await events.handle(completedEvent(id))).outcome).toBe('applied');
    expect(mailer.sent).toHaveLength(0);
  });
});

async function runningJob(store: JobStore): Promise<string> {
  const job = await store.create({ ...longJob, status: 'queued' });
  await store.reserveDispatch({
    jobId: job.id,
    maxConcurrent: 1,
    leaseUntil: new Date(Date.now() + 600_000),
  });
  expect(await store.claim(job.id, 'exec-1')).toBe(true);
  return job.id;
}

function completedEvent(jobId: string) {
  return {
    jobId,
    executionName: 'exec-1',
    seq: 1,
    type: 'completed' as const,
    at: new Date().toISOString(),
    outputFile: `voice_results/${jobId}.wav`,
  };
}
