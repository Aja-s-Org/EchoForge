import { randomBytes } from 'crypto';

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

/** One Firestore document in the `voice-jobs` collection. */
export interface VoiceJob {
  id: string;
  voiceSampleFile: string;
  transcription: string;
  sampleTranscript?: string;
  language?: string;
  speed?: number;
  status: VoiceJobStatus;
  progress?: VoiceJobProgress;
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
  updatedAt: Date;
  /** Firestore TTL removes the document one day after creation. */
  expiresAt: Date;
}

export type NewVoiceJob = Pick<VoiceJob, 'voiceSampleFile' | 'transcription'> &
  Partial<
    Pick<
      VoiceJob,
      | 'sampleTranscript'
      | 'language'
      | 'speed'
      | 'status'
      | 'progress'
      | 'metadata'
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
  limit?: number;
  offset?: number;
  fromDate?: Date;
  toDate?: Date;
}

/**
 * Persistence contract shared by the API and, in later PRs, the worker.
 * `claim` is atomic: exactly one caller can move a claimable job to `running`.
 */
export interface JobStore {
  create(job: NewVoiceJob): Promise<VoiceJob>;
  get(jobId: string): Promise<VoiceJob | null>;
  claim(jobId: string, ownerId: string): Promise<boolean>;
  update(jobId: string, patch: Partial<VoiceJob>): Promise<VoiceJob | null>;
  delete(jobId: string): Promise<boolean>;
  list(options?: ListJobsOptions): Promise<VoiceJob[]>;
  countRunning(): Promise<number>;
}

export const VOICE_JOB_TTL_MS = 24 * 60 * 60 * 1000;

const ACTIVE_STATUSES = new Set<VoiceJobStatus>([
  'dispatched',
  'running',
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

/** Generate the unguessable 32-hex ID the job endpoints validate. */
export function generateJobId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Decide whether `ownerId` can claim `job`, and return the fields to write.
 * Kept here so the in-memory and Firestore stores cannot drift apart.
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

/** Defensive copy so callers cannot mutate the stored job in place. */
export function cloneJob(job: VoiceJob): VoiceJob {
  return {
    ...job,
    progress: job.progress ? { ...job.progress } : undefined,
    metadata: job.metadata ? { ...job.metadata } : undefined,
    leaseUntil: job.leaseUntil ? new Date(job.leaseUntil) : undefined,
    dispatchedAt: job.dispatchedAt ? new Date(job.dispatchedAt) : undefined,
    heartbeatAt: job.heartbeatAt ? new Date(job.heartbeatAt) : undefined,
    lastQueuedPublishAt: job.lastQueuedPublishAt
      ? new Date(job.lastQueuedPublishAt)
      : undefined,
    createdAt: new Date(job.createdAt),
    startedAt: job.startedAt ? new Date(job.startedAt) : undefined,
    completedAt: job.completedAt ? new Date(job.completedAt) : undefined,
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
