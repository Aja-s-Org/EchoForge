import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { JobEventsService } from '../jobs/job-events.service.js';
import {
  JobFailureCleanupMode,
  JOB_FAILURE_CLEANUP_MODE,
  jobFailureCleanupMode,
} from '../jobs/job-failure-cleanup.js';
import { JobStore, VoiceJob } from '../jobs/job-store.js';
import { JOB_STORE } from '../jobs/job-store.factory.js';
import { buildCloneEmail } from './clone-email.js';
import {
  MailSendError,
  Mailer,
  MAILER,
  createMailer,
  errorName,
  isTransientAwsError,
} from './mailer.js';
import { VoiceNotifyConfig, getVoiceNotifyConfig } from './notify.config.js';
import {
  CognitoNotifyRecipients,
  NOTIFY_RECIPIENTS,
  NotifyRecipientLookup,
} from './notify-recipients.js';

export const VOICE_NOTIFY_CONFIG = Symbol('VOICE_NOTIFY_CONFIG');

/** Why a finished clone did or did not get an email. */
export type NotifyOutcome =
  | 'sent'
  | 'disabled'
  | 'unsupported'
  | 'not-found'
  | 'not-finished'
  | 'anonymous'
  | 'admin'
  | 'api-key'
  | 'short'
  | 'already-notified'
  | 'no-recipient'
  | 'opted-out'
  | 'lookup-failed'
  | 'claim-failed'
  | 'send-failed'
  | 'send-unconfirmed'
  | 'claim-stuck';

export interface NotifyResult {
  outcome: NotifyOutcome;
  /** True when another attempt could still send it (the stream retries). */
  retry: boolean;
}

/**
 * Whether a job, as stored, qualifies for an email (#120), before asking
 * Cognito about its owner. Null when it does.
 *
 * - Only `completed` and `failed` jobs, and only once (`notifiedAt`).
 * - Only signed-in users' clones: anonymous ones have no `ownerSub`.
 * - Not admins' clones (`voiceConsentExempt: 'admin'`, #117/#119) and not
 *   API-key clones (`'api-key'`), which are service clients.
 * - Only clones whose estimate was over `minSeconds`: shorter ones finish
 *   while the user is still watching.
 */
export function notifySkipReason(
  job: VoiceJob,
  minSeconds: number
): Exclude<NotifyOutcome, 'sent' | 'disabled' | 'unsupported' | 'not-found'> | null {
  if (job.status !== 'completed' && job.status !== 'failed') return 'not-finished';
  if (job.voiceConsentExempt === 'admin') return 'admin';
  if (job.voiceConsentExempt === 'api-key') return 'api-key';
  if (!job.ownerSub) return 'anonymous';
  if (job.estimatedTime === undefined || !(job.estimatedTime > minSeconds)) return 'short';
  if (job.notifiedAt) return 'already-notified';
  return null;
}

/** Called by the API right after one of its own writes finished a job. */
export interface CloneFinishedHook {
  readonly mode: JobFailureCleanupMode;
  jobFinished(job: Pick<VoiceJob, 'id'>): Promise<void>;
}

/** No stream (local, in-memory, tests): email at once. */
export class InlineCloneFinishedHook implements CloneFinishedHook {
  readonly mode = 'inline' as const;

  constructor(private readonly notifier: Pick<CloneNotifier, 'notify'>) {}

  async jobFinished(job: Pick<VoiceJob, 'id'>): Promise<void> {
    await this.notifier.notify(job.id);
  }
}

/** The jobs table stream delivers the transition; nothing to do here. */
export class StreamCloneFinishedHook implements CloneFinishedHook {
  readonly mode = 'stream' as const;

  async jobFinished(): Promise<void> {
    // The email goes out from the DynamoDB Stream (job-terminal-stream.ts).
  }
}

/**
 * Emails a signed-in user when their long clone finishes (#120).
 *
 * On AWS the jobs table stream calls `notify` for every transition into
 * `completed` or `failed`, whoever wrote it: worker events, the sweep, or a
 * worker's own fallback write. Without a stream (local, in-memory, tests) the
 * API's own terminal writes call it through `hook`, the same way
 * JobFailureCleanup works; `JOB_FAILURE_CLEANUP=stream` selects the stream
 * for both.
 *
 * No duplicates: before sending, `claimNotification` sets the job's
 * `notifiedAt` with a conditional write, so a redelivered stream record or a
 * replayed event finds the claim and sends nothing. If the send then fails
 * clearly before SES took the message (throttling, a 5xx), the claim is
 * given back (`releaseNotification`) and the stream is asked to retry, which
 * sends it then. If giving the claim back fails too, nothing retries (a retry
 * would find the claim and send nothing) and the log says the claim is stuck.
 * After a timeout or a dropped connection the claim stays and
 * nothing retries, since SES may already have sent it: at most once, so one
 * missed email rather than a duplicate. A permanent failure (SES refusing
 * the recipient, say) keeps the claim and is not retried either: one missed
 * email rather than a stream shard stuck on it.
 */
@Injectable()
export class CloneNotifier implements OnModuleInit {
  private readonly logger = new Logger(CloneNotifier.name);
  readonly hook: CloneFinishedHook;
  private readonly config: VoiceNotifyConfig;
  private readonly mailer: Mailer;
  private readonly recipients: NotifyRecipientLookup;

  constructor(
    @Optional() @Inject(JOB_STORE) private readonly store?: JobStore,
    @Optional() @Inject(MAILER) mailer?: Mailer,
    @Optional() @Inject(NOTIFY_RECIPIENTS) recipients?: NotifyRecipientLookup,
    @Optional() @Inject(VOICE_NOTIFY_CONFIG) config?: VoiceNotifyConfig,
    @Optional() private readonly events?: JobEventsService,
    @Optional() @Inject(JOB_FAILURE_CLEANUP_MODE) mode?: JobFailureCleanupMode
  ) {
    this.config = config ?? getVoiceNotifyConfig();
    this.mailer = mailer ?? createMailer(this.config);
    this.recipients = recipients ?? new CognitoNotifyRecipients();
    this.hook =
      (mode ?? jobFailureCleanupMode()) === 'stream'
        ? new StreamCloneFinishedHook()
        : new InlineCloneFinishedHook(this);
  }

  /** Every completed or failed event the event handler applies. */
  onModuleInit(): void {
    this.events?.onJobFinished((job) => this.hook.jobFinished(job));
  }

  get enabled(): boolean {
    return (
      this.config.mailer !== 'off' &&
      this.config.siteUrl !== undefined &&
      this.mailer.kind !== 'off' &&
      this.recipients.enabled
    );
  }

  /**
   * Email the owner of a finished job if it qualifies. The job is always
   * read again, so the decision uses what the store holds now, not a stream
   * image or a sweep candidate read before the write. Never throws.
   */
  async notify(jobId: string, now: Date = new Date()): Promise<NotifyResult> {
    if (!this.enabled) return { outcome: 'disabled', retry: false };
    const store = this.store;
    if (!store?.claimNotification) return { outcome: 'unsupported', retry: false };

    let job: VoiceJob | null;
    try {
      job = await store.get(jobId);
    } catch (error) {
      this.logger.error(`Could not read finished job ${jobId}: ${errorMessage(error)}`);
      return { outcome: 'lookup-failed', retry: true };
    }
    if (!job) return { outcome: 'not-found', retry: false };
    const skip = notifySkipReason(job, this.config.minSeconds);
    if (skip) return { outcome: skip, retry: false };
    const ownerSub = job.ownerSub as string;

    // Cognito and claim errors are retried only when they are transient
    // (throttling, a 5xx, a network problem). A permanent one (AccessDenied,
    // ResourceNotFound, a bad parameter) would fail every retry the same way
    // and hold up the stream shard, so it is logged and dropped.
    let recipient;
    try {
      recipient = await this.recipients.find(ownerSub);
    } catch (error) {
      const retry = isTransientAwsError(error);
      // The name only: Cognito messages can quote the request.
      this.logger.error(
        `Could not look up the owner of job ${jobId} for its email: ${errorName(error)}` +
          (retry ? '; asking for a retry' : '; not retrying')
      );
      return { outcome: 'lookup-failed', retry };
    }
    if (!recipient) return { outcome: 'no-recipient', retry: false };
    if (!recipient.notifyLongClones) return { outcome: 'opted-out', retry: false };

    let claimed: boolean;
    try {
      claimed = await store.claimNotification(jobId, now);
    } catch (error) {
      const retry = isTransientAwsError(error);
      this.logger.error(
        `Could not claim the email for job ${jobId}: ${errorName(error)}` +
          (retry ? '; asking for a retry' : '; not retrying')
      );
      return { outcome: 'claim-failed', retry };
    }
    if (!claimed) return { outcome: 'already-notified', retry: false };

    const email = buildCloneEmail({
      job,
      siteUrl: this.config.siteUrl as string,
      minSeconds: this.config.minSeconds,
      now,
      ...(recipient.name ? { name: recipient.name } : {}),
    });
    try {
      await this.mailer.send({ to: recipient.email, ...email });
    } catch (error) {
      // At most once. Only a clear pre-send failure (throttling, a 5xx: SES
      // answered and did not take the message) gives the claim back and asks
      // for a retry. After a timeout or a dropped connection SES may already
      // have accepted the message, so the claim stays and nothing retries:
      // a missed email is better than a duplicate. A permanent failure keeps
      // the claim too, so a replayed record does not try again. Anything that
      // is not a MailSendError is unknown and treated as ambiguous.
      const failure = error instanceof MailSendError ? error : undefined;
      if (failure?.transient) {
        if (!(await this.release(jobId, now))) {
          // The claim is still there, so a retry would only find it and send
          // nothing: say so (release logged it) instead of asking for one.
          return { outcome: 'claim-stuck', retry: false };
        }
        this.logger.error(
          `Could not email the owner of ${job.status} job ${jobId}: ${failure.message}; ` +
            'asking for a retry'
        );
        return { outcome: 'send-failed', retry: true };
      }
      if (!failure || failure.ambiguous) {
        this.logger.error(
          `Sending the email for ${job.status} job ${jobId} may or may not have worked ` +
            `(${failure ? failure.message : errorName(error)}); keeping the claim, not retrying`
        );
        return { outcome: 'send-unconfirmed', retry: false };
      }
      this.logger.error(
        `Could not email the owner of ${job.status} job ${jobId}: ${failure.message}; not retrying`
      );
      return { outcome: 'send-failed', retry: false };
    }
    this.logger.log(`Emailed the owner of ${job.status} job ${jobId}`);
    return { outcome: 'sent', retry: false };
  }

  /**
   * Gives a claim back after a clear pre-send failure. True when it was
   * released; false when the claim stays (the write failed, or the store
   * cannot release), in which case the email will not be sent.
   */
  private async release(jobId: string, claimedAt: Date): Promise<boolean> {
    let reason: string;
    try {
      if (this.store?.releaseNotification) {
        await this.store.releaseNotification(jobId, claimedAt);
        return true;
      }
      reason = 'the store cannot release claims';
    } catch (error) {
      // The name only, never the message or the address.
      reason = errorName(error);
    }
    // The claim stays: a retry would find it and send nothing.
    this.logger.error(
      `The email claim of job ${jobId} is stuck: could not release it after a ` +
        `transient send failure (${reason}); the email will not be sent`
    );
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
