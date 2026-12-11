import { createHash, randomBytes } from 'crypto';
import { JobEvent } from './job-event.js';
import { settledCreditSeconds } from '../credits/credit-math.js';
import { sampleCleanupCreditSeconds } from '../credits/credit-estimate.js';
import { enhanceCreditSeconds } from '../config/enhance-estimate.js';
import type { VoiceConsentExemption, VoiceConsentRecord } from '../config/voice-consent.js';
import type { EnhanceMode } from '../config/voice-constants.js';

/**
 * Lifecycle of a voice job.
 *
 * `queued` is the entry state. The queue dispatcher moves a job to
 * `dispatched` when it reserves a concurrency slot, and the worker's atomic
 * claim moves it to `running`. Progress states are informational and remain
 * active for concurrency accounting. `completed` and `failed` are terminal.
 *
 * `pending`, `processing` and `starting` are kept for compatibility with the
 * current synchronous flow and documents written before the queue pipeline.
 */
export const VOICE_JOB_STATUSES = [
  'queued',
  'dispatched',
  'running',
  'provisioning',
  'transcribing',
  'generating',
  'uploading',
  'completed',
  'failed',
  'pending',
  'processing',
  'starting',
] as const;

export type VoiceJobStatus = (typeof VOICE_JOB_STATUSES)[number];

export interface VoiceJobProgress {
  stage: string;
  current?: number;
  total?: number;
}

/**
 * Where a clone runs (#52/#73): the CPU worker or the configured GPU path
 * (a local CUDA ECS task on AWS).
 */
export type VoiceJobBackend = 'cpu' | 'gpu';

/** One entry in the single `voice-job-slots/active` document. */
export interface JobSlot {
  leaseUntil: Date;
  /** Missing on entries written before #52, which were all CPU jobs. */
  backend?: VoiceJobBackend;
  /** Worker tasks the job runs: its part count when split (#52). Missing means 1. */
  tasks?: number;
}

/** Progress of one part of a split clone, from that part's events (#52). */
export interface VoiceJobPart {
  stage: string;
  current?: number;
  total?: number;
  lastSeq: number;
}

export const JOB_SLOTS_COLLECTION = 'voice-job-slots';
export const JOB_SLOTS_DOCUMENT = 'active';
/** One document per browser tab session, used for per-IP creation limits (#58). */
export const WEB_SESSIONS_COLLECTION = 'web-sessions';
/**
 * CPU worker tasks at once. A clone is one task, or one task per part when it
 * is split (#52), so this should be at least the largest part count.
 */
export const DEFAULT_VOICE_JOB_MAX_CONCURRENT = 4;
/**
 * GPU jobs at once. The AWS task reserves one physical GPU and is provisioned
 * for one concurrent clone by default (#52/#73).
 */
export const DEFAULT_VOICE_GPU_MAX_CONCURRENT = 1;

/**
 * Tasks that `backend` holds; entries without a backend count as CPU and
 * entries without a task count as one task.
 */
export function countSlots(
  slots: Record<string, JobSlot>,
  backend: VoiceJobBackend,
  exceptJobId?: string
): number {
  return Object.entries(slots)
    .filter(([id, slot]) => id !== exceptJobId && (slot.backend ?? 'cpu') === backend)
    .reduce((sum, [, slot]) => sum + (slot.tasks ?? 1), 0);
}

/** Worker tasks a job runs: one per part when split, otherwise one. */
export function jobTaskCount(job: Pick<VoiceJob, 'partTexts'>): number {
  return job.partTexts && job.partTexts.length > 1 ? job.partTexts.length : 1;
}

/**
 * Whether a job needing `tasks` fits under `cap` with `used` tasks running.
 * A job larger than the cap still runs when nothing else does, so a cap set
 * below the part count can't block split clones forever.
 */
export function fitsUnderCap(used: number, tasks: number, cap: number): boolean {
  return used === 0 || used + tasks <= cap;
}
/** Covers the measured ~50 s launch-to-claim window with room to spare. */
export const DEFAULT_JOB_LEASE_MS = 10 * 60 * 1000;

/**
 * What a job does (#162): clone a voice (the default when missing), or
 * enhance an uploaded recording.
 */
export type VoiceJobKind = 'clone' | 'enhance';

/** The settings of an enhancement job (#162), fixed when it is accepted. */
export interface VoiceJobEnhancement {
  mode: EnhanceMode;
  /**
   * The recording's length as the client measured it, in seconds. The
   * reservation is made from it; the worker refuses a recording much longer.
   */
  durationSeconds: number;
  /** Credit seconds per input second at submission, so a later rate change can't alter the charge. */
  creditRate: number;
  /** Sample rate of the result. */
  sampleRate: number;
  outputFormat: 'wav';
  /**
   * The uploaded recording's file name, as sanitised into its upload key,
   * for history and job lists. Missing on jobs from before it was kept.
   */
  fileName?: string;
}

/** Optional cleanup applied to a clone's reference sample (#163). */
export interface VoiceJobSampleCleanup {
  mode: 'denoise';
  /** Effective input duration cleaned, capped to Chatterbox's first ten seconds. */
  durationSeconds: number;
  /** Credit rate and quote fixed when the job was accepted. */
  creditRate: number;
  creditSeconds: number;
}

/** Longest `VoiceJobEnhancement.fileName` kept (docs/job-schema.json). */
export const ENHANCEMENT_FILE_NAME_MAX_LENGTH = 100;

/**
 * The original file name inside an upload key (`uploads/[<sid>/]<ms>-<name>`),
 * cleaned to the characters upload keys use, or undefined if none is left.
 */
export function enhancementFileName(uploadKey: string): string | undefined {
  const base = uploadKey.split('/').pop() ?? '';
  const name = base
    .replace(/^\d+-/, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '-')
    .replace(/^[ .-]+|[ .-]+$/g, '')
    .slice(0, ENHANCEMENT_FILE_NAME_MAX_LENGTH)
    .trim();
  return name ? name : undefined;
}

/** One record in the voice-jobs store. */
export interface VoiceJob {
  id: string;
  /** Missing means `clone`. */
  kind?: VoiceJobKind;
  /** Only on enhancement jobs (#162). */
  enhancement?: VoiceJobEnhancement;
  /** Optional denoise pass on the clone reference sample (#163). */
  sampleCleanup?: VoiceJobSampleCleanup;
  /** The clone's reference sample, or the recording an enhancement job cleans up. */
  voiceSampleFile: string;
  /** Text to speak; clones only. */
  transcription?: string;
  /** Only on jobs from before #121; the worker ignores it. */
  sampleTranscript?: string;
  language?: string;
  /** Kept from older clients; Chatterbox has no speed setting (#121). */
  speed?: number;
  /** Chatterbox's exaggeration, 0.25 to 2 (#121). Missing means 0.5. */
  expressiveness?: number;
  /** Chatterbox's cfg_weight, 0 to 1 (#121). Missing means 0.5. */
  pacing?: number;
  status: VoiceJobStatus;
  progress?: VoiceJobProgress;
  /** Missing means cpu. */
  backend?: VoiceJobBackend;
  /** Best current estimate, including a GPU-to-CPU fallback adjustment (#73). */
  estimatedTime?: number;
  /** The text split into parts, one worker task each (#52). */
  partTexts?: string[];
  /** Per-part progress keyed by part index, written from part events. */
  parts?: Record<string, VoiceJobPart>;
  /** Written by the worker: when each task claimed its part. */
  partClaims?: Record<string, string>;
  /**
   * Written by the worker: each part's own heartbeat (#132), so the sweep can
   * fail a split clone when one part goes quiet while the others still beat.
   */
  partHeartbeats?: Record<string, string>;
  /** Written by the worker: each finished part's WAV. */
  partOutputs?: Record<string, string>;
  /** Written by the worker: the part whose task joins the parts. */
  assembledBy?: number;
  /** Browser tab that owns this job, when submitted with a web session (#58). */
  webSessionId?: string;
  /**
   * Cognito `sub` of the logged-in account that started the clone from the
   * web app (#118). Only owned jobs carry it, so only they appear in the
   * DynamoDB `ownerSub-createdAt-index` and keep the 30-day record TTL.
   */
  ownerSub?: string;
  /**
   * Credits held for a web clone (#115). `chargedSeconds` is written once,
   * in the same store write that settles or refunds the reservation.
   */
  credits?: VoiceJobCredits;
  /**
   * The voice-consent attestation the user accepted (#119). Web clones by
   * anonymous and signed-in users carry it; admin and API-key clones don't.
   */
  voiceConsent?: VoiceConsentRecord;
  /**
   * Set instead of `voiceConsent` when the API skipped the attestation: an
   * admin's clone or an API-key client's (#119). A job with neither was made
   * before consent was recorded.
   */
  voiceConsentExempt?: VoiceConsentExemption;
  /** Length of the finished audio, reported by the worker on `completed`. */
  audioDurationMs?: number;
  /** Actual sample seconds denoised before a clone, reported on completion (#163). */
  sampleCleanupDurationMs?: number;
  outputFile?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  executionName?: string;
  leaseUntil?: Date;
  dispatchedAt?: Date;
  heartbeatAt?: Date;
  lastEventSeq?: number;
  lastQueuedPublishAt?: Date;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  /**
   * When the API claimed the "clone finished" email for this job (#120).
   * Set once by `claimNotification`, so a redelivered or replayed terminal
   * event never sends a second email.
   */
  notifiedAt?: Date;
  updatedAt: Date;
  /**
   * The store's TTL removes the record one day after creation, or 30 days
   * after creation for a job with an owner (#118).
   */
  expiresAt: Date;
}

export type NewVoiceJob = Pick<VoiceJob, 'voiceSampleFile'> &
  Partial<
    Pick<
      VoiceJob,
      | 'kind'
      | 'enhancement'
      | 'sampleCleanup'
      | 'transcription'
      | 'sampleTranscript'
      | 'language'
      | 'speed'
      | 'expressiveness'
      | 'pacing'
      | 'status'
      | 'progress'
      | 'backend'
      | 'estimatedTime'
      | 'partTexts'
      | 'metadata'
      | 'webSessionId'
      | 'ownerSub'
      | 'credits'
      | 'voiceConsent'
      | 'voiceConsentExempt'
      | 'executionName'
      | 'leaseUntil'
      | 'dispatchedAt'
      | 'heartbeatAt'
      | 'lastEventSeq'
      | 'lastQueuedPublishAt'
    >
  >;

export interface ListJobsOptions {
  status?: VoiceJobStatus;
  webSessionId?: string;
  limit?: number;
  offset?: number;
  fromDate?: Date;
  toDate?: Date;
}

/** Record kept for one browser tab so session creation can be rate limited. */
export interface WebSessionRecord {
  sessionId: string;
  clientIp: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface CreateWebSessionInput extends WebSessionRecord {
  /** Only sessions created at or after this time count towards the limit. */
  rateLimitSince: Date;
  maxPerIp: number;
}

export interface RefreshWebSessionInput {
  sessionId: string;
  /** New token expiry, also stored on the session record. */
  expiresAt: Date;
  /** Refuse records that expired earlier than this. */
  notBefore: Date;
}

/** Credits on a job record (#115). */
export interface VoiceJobCredits {
  /** Seconds reserved from the estimate when the clone was accepted. */
  reservedSeconds: number;
  /** Seconds finally charged: the real duration, or 0 when refunded. */
  chargedSeconds?: number;
}

/**
 * One balance a web clone draws on (#115): a signed-in user's day, an
 * anonymous session, or an anonymous visitor's IP for the day. The store
 * treats `id` as opaque; the credit policy decides what it encodes.
 */
export interface CreditAccount {
  /** e.g. `user:<sub>:2026-12-06`, `session:<sid>`, `ip:<ip>:2026-12-06`. */
  id: string;
  /**
   * Seconds the balance allows. Missing means unlimited: usage is still
   * recorded but never refused (admins, #117).
   */
  allowanceSeconds?: number;
  /** When the balance item may be removed (the store's TTL). */
  expiresAt: Date;
}

/** Seconds to hold from every listed balance, atomically with the job insert. */
export interface CreditReservation {
  seconds: number;
  accounts: CreditAccount[];
}

export interface CreditBalance {
  id: string;
  /** Reserved plus settled seconds; can exceed the allowance after an overrun. */
  usedSeconds: number;
  /** Set on an anonymous session's balance once an account claimed it. */
  claimedBy?: string;
  /**
   * Extra seconds admins granted on this balance (#117), added to the
   * account's allowance. Present only once something was granted.
   */
  grantedSeconds?: number;
  /** Each grant, oldest first, with its note (#117). */
  grants?: CreditGrant[];
}

/** One admin credit grant (#117), kept on the balance item it raised. */
export interface CreditGrant {
  seconds: number;
  note?: string;
  /** Who granted it: the admin's account ID (`account_<sub>`). */
  grantedBy: string;
  /** ISO time of the grant. */
  at: string;
}

export interface GrantCreditsInput {
  /** The balance to raise, e.g. today's `user:<sub>:<day>`. */
  account: CreditAccount;
  /** Whole seconds to add to the balance's allowance; positive. */
  seconds: number;
  note?: string;
  grantedBy: string;
  now?: Date;
}

/**
 * One UTC day of settled usage (#117), kept as a small aggregate item that
 * every credit settlement adds to. Reports read 30 of these, never a scan.
 */
export interface DailyUsage {
  /** `YYYY-MM-DD`. */
  day: string;
  /** Seconds charged to signed-in users' balances. */
  accountSeconds: number;
  /** Seconds charged to anonymous web sessions. */
  anonymousSeconds: number;
  /**
   * Of the two above, seconds charged for enhancement jobs (#162). Missing
   * on days written before enhancement existed.
   */
  enhanceSeconds?: number;
  /** Seconds per signed-in user (Cognito `sub`) that day. */
  users: Record<string, number>;
}

/** Usage aggregates outlive the 30-day report by a few days. */
export const DAILY_USAGE_TTL_DAYS = 35;

/**
 * Per-user daily usage is spread over this many bucket items per day (#117),
 * `__usage:<day>:b00` to `__usage:<day>:b15`, chosen by hashing the user's
 * `sub`. Each `u:<sub>` attribute takes about 45 bytes, so one 400 KB item
 * holds about 9,000 users and a day holds roughly 16 × 9,000 ≈ 140,000
 * distinct signed-in users (less if the hash spreads them unevenly). The
 * day's totals stay on their own small item, so a full bucket can never
 * block a settlement's totals, and a report reads days × (1 + 16) items.
 */
export const DAILY_USAGE_BUCKETS = 16;

/** The bucket (0 to DAILY_USAGE_BUCKETS - 1) that holds a user's daily usage. */
export function usageBucketOf(sub: string): number {
  return (
    createHash('sha256').update(sub).digest().readUInt16BE(0) %
    DAILY_USAGE_BUCKETS
  );
}

/**
 * Admin grants (#117) a single day's balance can hold. The grants live in a
 * list on the balance item, so the cap keeps that item small.
 */
export const MAX_GRANTS_PER_BALANCE = 50;

/** A grant refused because the balance already holds the most grants. */
export class GrantLimitError extends Error {
  constructor() {
    super(
      `This account already has ${MAX_GRANTS_PER_BALANCE} grants today, the most one day can hold`
    );
    this.name = 'GrantLimitError';
  }
}

/**
 * Whom a settled charge counts for in the daily usage (#117), from the
 * balances it was reserved on. Balance IDs are written by the credit policy
 * (`user:<sub>:<day>`, `session:<sid>`, `ip:<ip>:<day>`); a charge on a
 * user's balance is that user's, anything else is anonymous.
 */
export function creditUsageOf(accountIds: string[]): {
  scope: 'account' | 'anonymous';
  ownerSub?: string;
} {
  for (const id of accountIds) {
    const match = /^user:([^:]+):/.exec(id);
    if (match?.[1]) return { scope: 'account', ownerSub: match[1] };
  }
  return { scope: 'anonymous' };
}

/** The UTC day a settlement at `now` counts towards. */
export function usageDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}
/**
 * A fixed-window allowance for one account and action (#116): at most `max`
 * uses per `windowSeconds`, counted per window starting at a multiple of
 * `windowSeconds` since the epoch.
 */
export interface AccountAllowanceInput {
  /** Short action name, e.g. `email-change` or `password`. */
  action: string;
  ownerSub: string;
  max: number;
  windowSeconds: number;
  now?: Date;
}

export type AccountAllowanceResult =
  /** `bucket` identifies the counter, for `returnAccountAllowance`. */
  | { allowed: true; bucket: string }
  | { allowed: false; retryAfterSeconds: number };

/** Count and insert in one transaction so parallel clones cannot beat the cap. */
export interface CreateWebSessionJobInput extends Omit<NewVoiceJob, 'webSessionId'> {
  webSessionId: string;
  maxActiveJobs: number;
  maxClonesPerHour: number;
  clonesSince: Date;
  now?: Date;
  /** Credits to reserve in the same transaction (#115); absent = no credits. */
  creditReservation?: CreditReservation;
}

export type CreateWebSessionJobResult =
  | { outcome: 'created'; job: VoiceJob }
  | { outcome: 'active-limit' }
  | { outcome: 'hourly-limit' }
  | { outcome: 'insufficient-credits'; balances: CreditBalance[] }
  /**
   * A balance in the reservation (an anonymous session's) was claimed by an
   * account, so it takes no new reservations; nothing was created. The
   * caller retries against `claimedBy`'s own balance (#115).
   */
  | { outcome: 'session-claimed'; claimedBy: string }
  /**
   * The job's owner (`ownerSub`) was disabled by an admin (#117): the store
   * holds a disabled marker for the account, so nothing was created.
   */
  | { outcome: 'owner-disabled' };

/** Move an anonymous session's clones and spent credits to an account (#115). */
export interface ClaimWebSessionInput {
  webSessionId: string;
  ownerSub: string;
  /** The session's balance (`session:<sid>`). */
  sessionAccountId: string;
  /**
   * TTL for the session balance if it has none yet (it never cloned). It
   * must outlive the web session, so `claimedBy` is not lost while the tab
   * can still use it.
   */
  sessionExpiresAt: Date;
  /** The account's balance for today, which the session's usage is added to. */
  ownerAccount: CreditAccount;
}

export type ClaimWebSessionResult =
  | {
      outcome: 'claimed';
      /** Jobs that gained the owner by this call. */
      jobs: number;
      /** Seconds added to the account's balance by this call (0 on a repeat). */
      transferredSeconds: number;
      /**
       * False when some of the session's clones could not be given the owner
       * this time (contention or a failed write). The credits have still
       * moved; claiming again picks up the rest.
       */
      complete: boolean;
    }
  | { outcome: 'claimed-by-other' };

export type DispatchOutcome =
  | 'reserved'
  | 'already-active'
  | 'at-cap'
  | 'not-found';

export interface DispatchReservation {
  outcome: DispatchOutcome;
  job?: VoiceJob;
}

export type EventIgnoreReason = 'terminal' | 'execution-mismatch' | 'stale';

export interface EventApplication {
  outcome: 'applied' | 'ignored' | 'not-found';
  reason?: EventIgnoreReason;
  job?: VoiceJob;
}

export interface SweepCutoffs {
  heartbeatBefore: Date;
  leaseBefore: Date;
  queuedBefore: Date;
}

export interface SweepCandidates {
  staleRunning: VoiceJob[];
  expiredDispatched: VoiceJob[];
  staleQueued: VoiceJob[];
  /**
   * Every job a worker is running, whatever its heartbeat (#132). The sweep
   * checks each one for a stale or never-claimed part and for the hard upper
   * limit. Optional: a store without it skips those checks.
   */
  active?: VoiceJob[];
}

export interface FailActiveJobInput {
  jobId: string;
  error: string;
  now?: Date;
  /**
   * Checked again against the job as read for the atomic write, so a part
   * that heartbeats or a job that finishes in the meantime is left alone.
   */
  shouldFail: (job: VoiceJob) => boolean;
}

export interface ListOwnerJobsOptions {
  /** Page size; callers clamp it (the history API allows 1 to 50). */
  limit: number;
  /** Opaque value from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface OwnerJobsPage {
  /** Newest first. */
  jobs: VoiceJob[];
  /** Present when there may be more jobs after this page. */
  nextCursor?: string;
}

export type DeleteOwnedJobOutcome = 'deleted' | 'not-found' | 'active';

/** A history cursor that this store did not issue, or one for another owner. */
export class InvalidCursorError extends Error {
  constructor() {
    super('The cursor is not valid');
    this.name = 'InvalidCursorError';
  }
}

/**
 * Clone history (#118) needs an owner index. A store without one keeps
 * working for every other operation but refuses the owner queries with this
 * error.
 */
export class OwnerHistoryUnsupportedError extends Error {
  constructor(store: string) {
    super(`Clone history is not supported by the ${store} job store`);
    this.name = 'OwnerHistoryUnsupportedError';
  }
}

/**
 * Credits (#115) need store support. A store without it refuses credit
 * reservations, balances and claims with this error.
 */
export class CreditsUnsupportedError extends Error {
  constructor(store: string) {
    super(`Credits are not supported by the ${store} job store`);
    this.name = 'CreditsUnsupportedError';
  }
}

/**
 * Persistence contract shared by the API and the worker. Claims, dispatch
 * reservations and event applications are atomic so two API instances cannot
 * both win the same slot or apply the same event.
 */
export interface JobStore {
  create(job: NewVoiceJob): Promise<VoiceJob>;
  get(jobId: string): Promise<VoiceJob | null>;
  claim(jobId: string, ownerId: string): Promise<boolean>;
  update(jobId: string, patch: Partial<VoiceJob>): Promise<VoiceJob | null>;
  delete(jobId: string): Promise<boolean>;
  list(options?: ListJobsOptions): Promise<VoiceJob[]>;
  countRunning(): Promise<number>;

  /** Queued or running jobs owned by one browser tab (#58). */
  countActiveWebSessionJobs(webSessionId: string): Promise<number>;
  /** Jobs a tab created at or after `since` (#58). */
  countWebSessionClones(webSessionId: string, since: Date): Promise<number>;
  /** Count recent sessions from one IP; kept behind the store for AWS ports. */
  countWebSessionsByIp(clientIp: string, since: Date): Promise<number>;
  /** Atomically reject or record a new session for an IP. */
  createWebSession(input: CreateWebSessionInput): Promise<boolean>;
  /** Look up a session record before refreshing a token. */
  getWebSession(sessionId: string): Promise<WebSessionRecord | null>;
  /** Atomically extend a live session record, or return false if it is gone. */
  refreshWebSession(input: RefreshWebSessionInput): Promise<boolean>;
  /** Remove a session record (revocation and tests). */
  deleteWebSession(sessionId: string): Promise<boolean>;
  /**
   * Count one use of a per-account allowance (#116), e.g. email-change codes
   * or password attempts, with a conditional write. Optional: a store without
   * it does not limit these settings routes.
   */
  takeAccountAllowance?(
    input: AccountAllowanceInput,
  ): Promise<AccountAllowanceResult>;
  /** Give back one use taken by `takeAccountAllowance` (a correct password). */
  returnAccountAllowance?(bucket: string): Promise<void>;
  /** Atomically enforce both per-tab limits and create the job. */
  createWebSessionJob(
    input: CreateWebSessionJobInput,
  ): Promise<CreateWebSessionJobResult>;

  /**
   * Atomically reserve a slot and move `queued` to `dispatched`. CPU and GPU
   * jobs have separate caps; the job's `backend` decides which one applies.
   */
  reserveDispatch(input: {
    jobId: string;
    maxConcurrent: number;
    maxConcurrentGpu?: number;
    leaseUntil: Date;
    now?: Date;
  }): Promise<DispatchReservation>;
  /** Undo a dispatch after the launcher failed. */
  releaseDispatch(jobId: string): Promise<void>;
  /** Change a still-queued GPU job to CPU after capacity/fallback decisions. */
  rerouteQueuedJob(input: {
    jobId: string;
    estimatedTime: number;
    partTexts?: string[];
    reason: string;
  }): Promise<boolean>;
  /** Fail a still-queued job early (e.g. GPU-to-CPU fallback that cannot fit on CPU), releasing its credits. */
  failQueuedJob(input: { jobId: string; error: string }): Promise<boolean>;
  /** Apply one ordered worker event, ignoring stale/foreign/terminal events. */
  applyEvent(event: JobEvent): Promise<EventApplication>;
  findSweepCandidates(cutoffs: SweepCutoffs): Promise<SweepCandidates>;
  failStaleRunning(input: {
    jobId: string;
    heartbeatBefore: Date;
    error: string;
    now?: Date;
  }): Promise<boolean>;
  /**
   * Fail a job a worker is running while `shouldFail` still holds (#132): a
   * stale or never-claimed part, or the hard upper limit. Like
   * `failStaleRunning` it frees the slot and refunds the credits in the same
   * atomic write. Optional: not every store implements it.
   */
  failActiveJob?(input: FailActiveJobInput): Promise<boolean>;
  /**
   * Claim the "clone finished" email for a `completed` or `failed` job
   * (#120): set `notifiedAt` to `now` only if the job has none, in one
   * conditional write. True when this call made the claim; false when the
   * job is gone, not finished, or already claimed (a redelivered stream
   * record or a replayed event). Optional: a store without it makes the
   * notifier send nothing.
   */
  claimNotification?(jobId: string, now?: Date): Promise<boolean>;
  /**
   * Give back a claim whose email could not be sent, so a retry can send it.
   * Only removes `notifiedAt` while it still equals `claimedAt`.
   */
  releaseNotification?(jobId: string, claimedAt: Date): Promise<void>;
  requeueExpiredDispatch(input: {
    jobId: string;
    leaseBefore: Date;
    now?: Date;
  }): Promise<boolean>;
  markQueuedPublished(input: {
    jobId: string;
    publishedAt: Date;
    now?: Date;
  }): Promise<boolean>;
  /** Remove slots still held by completed/failed jobs. Returns the count freed. */
  releaseTerminalSlots(): Promise<number>;

  /**
   * One page of an account's jobs, newest first (#118). DynamoDB answers it
   * from the owner index with a Query; it never scans the table.
   * Throws InvalidCursorError for a bad cursor, and
   * OwnerHistoryUnsupportedError where the store has no owner index.
   */
  listOwnerJobs(
    ownerSub: string,
    options: ListOwnerJobsOptions,
  ): Promise<OwnerJobsPage>;
  /**
   * Delete a finished job only if `ownerSub` owns it (#118). Unknown and
   * foreign jobs are both `not-found`; queued or running jobs are `active`.
   * Unlike `delete`, it leaves the per-tab rate-limit counters alone, so
   * deleting history never frees clone allowance.
   */
  deleteOwnedJob(
    jobId: string,
    ownerSub: string,
  ): Promise<DeleteOwnedJobOutcome>;

  /**
   * Current balances (#115), in the order asked; a balance never used reads
   * as 0. Throws CreditsUnsupportedError where the store has no credits.
   *
   * Reservations are made by `createWebSessionJob` (`creditReservation`).
   * Every write that makes a job `completed` or `failed`, or deletes it,
   * settles its reservation in the same atomic write: a completed job is
   * charged its real duration (`creditChargeFor`), anything else is refunded.
   * A per-job hold record makes that happen exactly once.
   */
  getCreditBalances(ids: string[]): Promise<CreditBalance[]>;
  /**
   * Delete the listed credit balances (#116, account deletion). Missing ones
   * are fine. A balance still holding an open reservation is left alone and
   * returned in `inUse`, so the caller can retry once the clone has settled.
   */
  deleteCreditBalances(ids: string[]): Promise<{ inUse: string[] }>;
  /**
   * Give an anonymous session's jobs to an account and add the seconds the
   * session spent to the account's balance (#115). The transfer happens at
   * most once per session; repeating the call only picks up stragglers.
   *
   * Every open reservation charged to the session's balance is re-pointed
   * to the account in the same atomic write as the transfer, found from the
   * session balance itself (never from an eventually consistent index), so
   * a clone that later fails refunds the account it was charged to. Once
   * claimed, the session balance refuses new reservations
   * (`session-claimed`), so an anonymous submit racing the claim cannot
   * leave seconds on it.
   */
  claimWebSession(input: ClaimWebSessionInput): Promise<ClaimWebSessionResult>;
  /**
   * Settle holds whose job reached a terminal state without going through
   * the store (the worker's direct fallback write) or no longer exists.
   * Called by the sweep; returns the number settled.
   */
  settleTerminalCredits(): Promise<number>;

  /**
   * Raise a balance's allowance by `seconds` for its day and record the
   * grant with its note (#117). Grants never decrease, so a reservation
   * that read the balance before a grant can only be stricter, never looser.
   * Returns the balance after the grant. Throws GrantLimitError once the
   * balance holds MAX_GRANTS_PER_BALANCE grants, and CreditsUnsupportedError
   * where the store has no credits.
   */
  grantCredits(input: GrantCreditsInput): Promise<CreditBalance>;
  /**
   * Settled usage for each listed UTC day (#117), in the order asked; a day
   * with no usage reads as zeros. Every settlement that charges seconds adds
   * them to its day's aggregate in the same atomic write. Throws
   * CreditsUnsupportedError where the store has no credits.
   */
  getDailyUsage(days: string[]): Promise<DailyUsage[]>;
  /**
   * The most recent jobs across every caller, newest first (#117). DynamoDB
   * answers it with one bounded Query per status on an existing index,
   * never a table Scan.
   */
  listRecentJobs(limit: number): Promise<VoiceJob[]>;
  /**
   * Fail a job only if it is still `queued` (#117, disabling an account).
   * The status condition and the credit refund and per-tab limit release
   * are one atomic write, so a job the dispatcher moved on in the meantime
   * (dispatched, running, finished) is left untouched. Returns the failed
   * job, or null when the job was not queued (not an error).
   */
  cancelQueuedJob(
    jobId: string,
    error: string,
    now?: Date,
  ): Promise<VoiceJob | null>;
  /**
   * Write (`disabled`) or delete the account's disabled marker (#117). While
   * it exists, `createWebSessionJob` refuses jobs owned by that account
   * (`owner-disabled`) in the same transaction as the insert, and the admin
   * routes treat the account as disabled, without waiting for its ID token
   * to expire. A store without markers treats every account as enabled.
   */
  setOwnerDisabled(ownerSub: string, disabled: boolean): Promise<void>;
  /** Whether the account has a disabled marker, from a consistent read. */
  isOwnerDisabled(ownerSub: string): Promise<boolean>;
  /**
   * Remove one user's per-user usage entries for the listed days (#116,
   * account deletion). The day totals keep their seconds, which no longer
   * name anyone. Missing entries are fine.
   */
  deleteUserUsage(ownerSub: string, days: string[]): Promise<void>;
}

/**
 * Seconds to charge for a job's reservation when it settles: the real
 * duration rounded up to whole seconds for a completed job (the reservation
 * when the worker did not report one), and nothing for any other outcome.
 * An enhancement is charged at most its reservation.
 */
export function creditChargeFor(
  job: Pick<
    VoiceJob,
    'status' | 'audioDurationMs' | 'kind' | 'enhancement' | 'sampleCleanup' | 'sampleCleanupDurationMs'
  > | null,
  reservedSeconds: number,
): number {
  if (!job || job.status !== 'completed') return 0;
  const cleanupSeconds =
    job.sampleCleanup === undefined
      ? 0
      : job.sampleCleanupDurationMs === undefined
        ? job.sampleCleanup.creditSeconds
        : Math.min(
            job.sampleCleanup.creditSeconds,
            sampleCleanupCreditSeconds(
              job.sampleCleanupDurationMs / 1000,
              job.sampleCleanup.creditRate,
            ),
          );
  if (job.audioDurationMs === undefined) {
    // The local launcher may not report the clone WAV length. Keep its speech
    // reservation, but settle a measured cleanup fee instead of charging the
    // full cleanup quote.
    if (job.sampleCleanup && job.sampleCleanupDurationMs !== undefined) {
      return (
        Math.max(0, reservedSeconds - job.sampleCleanup.creditSeconds) +
        cleanupSeconds
      );
    }
    return reservedSeconds;
  }
  // An enhancement (#162) is charged per second of the recording, at the
  // rate fixed when it was accepted; the result is as long as the input.
  // The worker accepts a recording a little longer than declared, so the
  // charge is capped at the reservation: never more than the quote.
  if (job.kind === 'enhance' && job.enhancement) {
    return Math.min(
      enhanceCreditSeconds(job.audioDurationMs / 1000, job.enhancement.creditRate),
      reservedSeconds,
    );
  }
  const speechSeconds = settledCreditSeconds(job.audioDurationMs);
  if (!job.sampleCleanup) return speechSeconds;
  return speechSeconds + cleanupSeconds;
}

/** Whether a job is an enhancement (#162) rather than a clone. */
export function isEnhanceJob(job: Pick<VoiceJob, 'kind'> | null | undefined): boolean {
  return job?.kind === 'enhance';
}

/**
 * Balances `reservation` would overdraw, given their current values. Only
 * balances with an allowance can refuse; unlimited ones just record usage.
 */
export function creditShortfall(
  reservation: CreditReservation,
  balances: CreditBalance[],
): CreditBalance[] {
  return reservation.accounts.flatMap((account, index) => {
    if (account.allowanceSeconds === undefined) return [];
    const balance = balances[index] ?? { id: account.id, usedSeconds: 0 };
    // Admin grants (#117) raise the allowance for the balance's day.
    const allowance = account.allowanceSeconds + (balance.grantedSeconds ?? 0);
    return balance.usedSeconds + reservation.seconds > allowance
      ? [balance]
      : [];
  });
}

export const VOICE_JOB_TTL_MS = 24 * 60 * 60 * 1000;
/** Record TTL for a job a logged-in account started (#118). */
export const OWNED_VOICE_JOB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** History pages: default and largest page size (#118). */
export const OWNER_JOBS_DEFAULT_LIMIT = 20;
export const OWNER_JOBS_MAX_LIMIT = 50;

const ACTIVE_STATUSES = new Set<VoiceJobStatus>([
  'dispatched',
  'running',
  'provisioning',
  'transcribing',
  'generating',
  'uploading',
  'pending',
  'processing',
  'starting',
]);

export function isRunningStatus(status: VoiceJobStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

/** `queued` plus every active worker state; used by per-session caps (#58). */
export function isWebJobActive(status: VoiceJobStatus): boolean {
  return status === 'queued' || isRunningStatus(status);
}

/**
 * The counter key and window of an account allowance (#116), shared by the
 * stores. Windows start at multiples of `windowSeconds` since the epoch.
 */
export function accountAllowanceWindow(input: AccountAllowanceInput): {
  bucket: string;
  /** Epoch seconds at which this window ends. */
  endsAt: number;
  retryAfterSeconds: number;
} {
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const window = Math.max(1, Math.floor(input.windowSeconds));
  const start = now - (now % window);
  return {
    bucket: `account:${input.action}:${input.ownerSub}:${start}`,
    endsAt: start + window,
    retryAfterSeconds: Math.max(1, start + window - now),
  };
}

/** Shared by both stores so their atomic decisions cannot drift apart. */
export function webSessionLimitOutcome(
  jobs: VoiceJob[],
  limits: {
    maxActiveJobs: number;
    maxClonesPerHour: number;
    clonesSince: Date;
  },
): 'active-limit' | 'hourly-limit' | null {
  let active = 0;
  let recent = 0;
  for (const job of jobs) {
    if (isWebJobActive(job.status)) active += 1;
    if (job.createdAt.getTime() >= limits.clonesSince.getTime()) recent += 1;
  }
  if (active >= limits.maxActiveJobs) return 'active-limit';
  if (recent >= limits.maxClonesPerHour) return 'hourly-limit';
  return null;
}

/** Generate the unguessable 32-hex ID the job endpoints validate. */
export function generateJobId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Decide whether `ownerId` can claim `job`, and return the fields to write.
 * Kept here so the in-memory and cloud stores cannot drift apart.
 */
export function claimTransition(
  job: VoiceJob,
  ownerId: string,
  now = new Date()
): Partial<VoiceJob> | null {
  const claimable =
    job.status === 'queued' ||
    (job.status === 'dispatched' &&
      (!job.executionName || job.executionName === ownerId));

  if (!claimable) {
    return null;
  }

  return {
    status: 'running',
    executionName: ownerId,
    startedAt: job.startedAt ?? now,
    heartbeatAt: now,
    updatedAt: now,
  };
}

export function isTerminalStatus(status: VoiceJobStatus): boolean {
  return status === 'completed' || status === 'failed';
}

/** Statuses owned by a running worker that writes heartbeats. */
export function isWorkerActiveStatus(status: VoiceJobStatus): boolean {
  return (
    status === 'running' ||
    status === 'provisioning' ||
    status === 'transcribing' ||
    status === 'generating' ||
    status === 'uploading'
  );
}

/**
 * Decide how an event changes a job. Shared so the in-memory and cloud
 * stores use identical ordering and terminal-state rules.
 */
export function eventTransition(
  job: VoiceJob,
  event: JobEvent,
  now = new Date()
): { patch: Partial<VoiceJob>; releaseSlot: boolean } | null {
  if (isTerminalStatus(job.status)) return null;
  if (job.executionName !== event.executionName) return null;
  if (event.part !== undefined) return partEventTransition(job, event, now);
  if (event.seq <= (job.lastEventSeq ?? 0)) return null;
  // Only a part of a split clone can finish a part.
  if (event.type === 'partCompleted') return null;

  const at = new Date(event.at);
  const patch: Partial<VoiceJob> = {
    status: event.type,
    progress: {
      stage: event.type,
      ...(event.current !== undefined ? { current: event.current } : {}),
      ...(event.total !== undefined ? { total: event.total } : {}),
    },
    lastEventSeq: event.seq,
    updatedAt: now,
  };

  if (event.type === 'running' && !job.startedAt && !Number.isNaN(at.getTime())) {
    patch.startedAt = at;
  }
  if (event.type === 'completed') {
    patch.outputFile = event.outputFile;
    patch.completedAt = Number.isNaN(at.getTime()) ? now : at;
    if (event.durationMs !== undefined) patch.audioDurationMs = event.durationMs;
    if (event.sampleCleanupDurationMs !== undefined) {
      patch.sampleCleanupDurationMs = event.sampleCleanupDurationMs;
    }
  } else if (event.type === 'failed') {
    patch.error = event.error;
    patch.completedAt = Number.isNaN(at.getTime()) ? now : at;
  }

  return { patch, releaseSlot: event.type === 'completed' || event.type === 'failed' };
}

/** How far a job has got; a split job's status only moves forward. */
const STAGE_RANK: Partial<Record<VoiceJobStatus, number>> = {
  queued: 0,
  dispatched: 1,
  running: 2,
  transcribing: 3,
  generating: 4,
  uploading: 5,
};

/**
 * An event from one part of a split clone (#52). Each part has its own seq.
 * The job status is the furthest stage any part reached, except that it is
 * `uploading` only once every part is done (the joined result is uploading).
 * Progress counts finished parts; `parts` keeps each part's own progress.
 * A failed part fails the job; `completed` comes from the task that joined
 * the parts.
 */
function partEventTransition(
  job: VoiceJob,
  event: JobEvent,
  now: Date
): { patch: Partial<VoiceJob>; releaseSlot: boolean } | null {
  const key = String(event.part);
  const previous = job.parts?.[key];
  if (event.seq <= (previous?.lastSeq ?? 0)) return null;

  const parts = cloneParts(job.parts) ?? {};
  // Keep the part's chunk counts when a later event (uploading, partCompleted)
  // has none: the combined progress needs every part's total (#132).
  const current = event.current ?? previous?.current;
  const total = event.total ?? previous?.total;
  // A finished part stays finished: the task that joins the parts sends its
  // `uploading` after its own `partCompleted`.
  parts[key] =
    previous?.stage === 'partCompleted' && event.type !== 'completed' && event.type !== 'failed'
      ? { ...previous, lastSeq: event.seq }
      : {
          stage: event.type,
          ...(current !== undefined ? { current } : {}),
          ...(total !== undefined ? { total } : {}),
          lastSeq: event.seq,
        };
  const count = job.partTexts?.length ?? Object.keys(parts).length;
  const done = Object.values(parts).filter(
    (part) => part.stage === 'partCompleted' || part.stage === 'completed'
  ).length;

  const at = new Date(event.at);
  const patch: Partial<VoiceJob> = { parts, updatedAt: now };

  if (event.type === 'completed' || event.type === 'failed') {
    patch.status = event.type;
    patch.progress = { stage: event.type, current: done, total: count };
    patch.completedAt = Number.isNaN(at.getTime()) ? now : at;
    if (event.type === 'completed') {
      patch.outputFile = event.outputFile;
      if (event.durationMs !== undefined) patch.audioDurationMs = event.durationMs;
      if (event.sampleCleanupDurationMs !== undefined) {
        patch.sampleCleanupDurationMs = event.sampleCleanupDurationMs;
      }
    } else {
      patch.error = event.error;
    }
    return { patch, releaseSlot: true };
  }

  let stage: VoiceJobStatus =
    event.type === 'partCompleted' ||
    (event.type === 'uploading' && done < count)
      ? 'generating'
      : (event.type as VoiceJobStatus);
  if ((STAGE_RANK[stage] ?? 0) < (STAGE_RANK[job.status] ?? 0)) {
    stage = job.status;
  }
  patch.status = stage;
  patch.progress = { stage, current: done, total: count };
  if (event.type === 'running' && !job.startedAt && !Number.isNaN(at.getTime())) {
    patch.startedAt = at;
  }
  return { patch, releaseSlot: false };
}

function cloneParts(
  parts: Record<string, VoiceJobPart> | undefined
): Record<string, VoiceJobPart> | undefined {
  if (!parts) return undefined;
  return Object.fromEntries(
    Object.entries(parts).map(([key, part]) => [key, { ...part }])
  );
}

/**
 * Build a job record once so the plain and rate-limited paths stay in sync.
 * `ttlMs` applies to anonymous and API-key jobs; a job with an owner keeps
 * its record for `ownedTtlMs` (30 days by default, #118).
 */
export function makeVoiceJob(
  input: NewVoiceJob,
  options: { id?: string; now?: Date; ttlMs?: number; ownedTtlMs?: number } = {},
): VoiceJob {
  const now = options.now ?? new Date();
  const ttlMs = input.ownerSub
    ? (options.ownedTtlMs ?? OWNED_VOICE_JOB_TTL_MS)
    : (options.ttlMs ?? VOICE_JOB_TTL_MS);
  return {
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.enhancement ? { enhancement: { ...input.enhancement } } : {}),
    ...(input.sampleCleanup ? { sampleCleanup: { ...input.sampleCleanup } } : {}),
    voiceSampleFile: input.voiceSampleFile,
    transcription: input.transcription,
    sampleTranscript: input.sampleTranscript,
    language: input.language,
    speed: input.speed,
    expressiveness: input.expressiveness,
    pacing: input.pacing,
    status: input.status ?? 'queued',
    progress: input.progress ? { ...input.progress } : undefined,
    backend: input.backend,
    estimatedTime: input.estimatedTime,
    partTexts: input.partTexts ? [...input.partTexts] : undefined,
    metadata: input.metadata ? { ...input.metadata } : undefined,
    webSessionId: input.webSessionId,
    ...(input.ownerSub ? { ownerSub: input.ownerSub } : {}),
    ...(input.credits ? { credits: { ...input.credits } } : {}),
    ...(input.voiceConsent ? { voiceConsent: { ...input.voiceConsent } } : {}),
    ...(input.voiceConsentExempt ? { voiceConsentExempt: input.voiceConsentExempt } : {}),
    executionName: input.executionName,
    leaseUntil: input.leaseUntil ? new Date(input.leaseUntil) : undefined,
    dispatchedAt: input.dispatchedAt ? new Date(input.dispatchedAt) : undefined,
    heartbeatAt: input.heartbeatAt ? new Date(input.heartbeatAt) : undefined,
    lastEventSeq: input.lastEventSeq,
    lastQueuedPublishAt: input.lastQueuedPublishAt
      ? new Date(input.lastQueuedPublishAt)
      : undefined,
    id: options.id ?? generateJobId(),
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + ttlMs),
  };
}

/** Defensive copy so callers cannot mutate the stored job in place. */
export function cloneJob(job: VoiceJob): VoiceJob {
  return {
    ...job,
    progress: job.progress ? { ...job.progress } : undefined,
    partTexts: job.partTexts ? [...job.partTexts] : undefined,
    parts: cloneParts(job.parts),
    partClaims: job.partClaims ? { ...job.partClaims } : undefined,
    ...(job.partHeartbeats ? { partHeartbeats: { ...job.partHeartbeats } } : {}),
    partOutputs: job.partOutputs ? { ...job.partOutputs } : undefined,
    metadata: job.metadata ? { ...job.metadata } : undefined,
    ...(job.enhancement ? { enhancement: { ...job.enhancement } } : {}),
    ...(job.sampleCleanup ? { sampleCleanup: { ...job.sampleCleanup } } : {}),
    ...(job.credits ? { credits: { ...job.credits } } : {}),
    ...(job.voiceConsent ? { voiceConsent: { ...job.voiceConsent } } : {}),
    leaseUntil: job.leaseUntil ? new Date(job.leaseUntil) : undefined,
    dispatchedAt: job.dispatchedAt ? new Date(job.dispatchedAt) : undefined,
    heartbeatAt: job.heartbeatAt ? new Date(job.heartbeatAt) : undefined,
    lastQueuedPublishAt: job.lastQueuedPublishAt
      ? new Date(job.lastQueuedPublishAt)
      : undefined,
    createdAt: new Date(job.createdAt),
    startedAt: job.startedAt ? new Date(job.startedAt) : undefined,
    completedAt: job.completedAt ? new Date(job.completedAt) : undefined,
    ...(job.notifiedAt ? { notifiedAt: new Date(job.notifiedAt) } : {}),
    updatedAt: new Date(job.updatedAt),
    expiresAt: new Date(job.expiresAt),
  };
}

export function filterAndPaginateJobs(
  jobs: VoiceJob[],
  options: ListJobsOptions = {}
): VoiceJob[] {
  let result = jobs;

  if (options.status) {
    result = result.filter((job) => job.status === options.status);
  }

  if (options.webSessionId) {
    result = result.filter((job) => job.webSessionId === options.webSessionId);
  }

  if (options.fromDate) {
    result = result.filter((job) => job.createdAt >= options.fromDate!);
  }

  if (options.toDate) {
    result = result.filter((job) => job.createdAt <= options.toDate!);
  }

  result = [...result].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
  );

  const offset = options.offset ?? 0;
  const limit = options.limit ?? result.length;
  return result.slice(offset, offset + limit);
}
