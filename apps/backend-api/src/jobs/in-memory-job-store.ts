import {
  VoiceJob,
  JobStore,
  ListJobsOptions,
  NewVoiceJob,
  VOICE_JOB_TTL_MS,
  claimTransition,
  cloneJob,
  filterAndPaginateJobs,
  generateJobId,
  isRunningStatus,
} from './job-store';

/** Local/test implementation. Mutations are synchronous so claims are atomic. */
export class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, VoiceJob>();

  constructor(
    private readonly options: {
      idGenerator?: () => string;
      ttlMs?: number;
    } = {}
  ) {}

  async create(input: NewVoiceJob): Promise<VoiceJob> {
    const now = new Date();
    const job: VoiceJob = {
      voiceSampleFile: input.voiceSampleFile,
      transcription: input.transcription,
      sampleTranscript: input.sampleTranscript,
      language: input.language,
      speed: input.speed,
      status: input.status ?? 'queued',
      progress: input.progress ? { ...input.progress } : undefined,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      executionName: input.executionName,
      leaseUntil: input.leaseUntil ? new Date(input.leaseUntil) : undefined,
      dispatchedAt: input.dispatchedAt
        ? new Date(input.dispatchedAt)
        : undefined,
      heartbeatAt: input.heartbeatAt ? new Date(input.heartbeatAt) : undefined,
      lastEventSeq: input.lastEventSeq,
      lastQueuedPublishAt: input.lastQueuedPublishAt
        ? new Date(input.lastQueuedPublishAt)
        : undefined,
      id: (this.options.idGenerator ?? generateJobId)(),
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(
        now.getTime() + (this.options.ttlMs ?? VOICE_JOB_TTL_MS)
      ),
    };

    this.jobs.set(job.id, job);
    return cloneJob(job);
  }

  async get(jobId: string): Promise<VoiceJob | null> {
    const job = this.jobs.get(jobId);
    return job ? cloneJob(job) : null;
  }

  async claim(jobId: string, ownerId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return false;
    }

    const patch = claimTransition(job, ownerId);
    if (!patch) {
      return false;
    }

    this.jobs.set(jobId, { ...job, ...patch });
    return true;
  }

  async update(
    jobId: string,
    patch: Partial<VoiceJob>
  ): Promise<VoiceJob | null> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return null;
    }

    const updated: VoiceJob = {
      ...job,
      ...patch,
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: new Date(),
    };
    this.jobs.set(jobId, updated);
    return cloneJob(updated);
  }

  async delete(jobId: string): Promise<boolean> {
    return this.jobs.delete(jobId);
  }

  async list(options: ListJobsOptions = {}): Promise<VoiceJob[]> {
    return filterAndPaginateJobs([...this.jobs.values()], options).map(
      cloneJob
    );
  }

  async countRunning(): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (isRunningStatus(job.status)) {
        count += 1;
      }
    }
    return count;
  }
}
