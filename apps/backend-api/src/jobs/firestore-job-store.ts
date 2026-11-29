import { Injectable, Logger } from '@nestjs/common';
import {
  DocumentData,
  DocumentSnapshot,
  FieldValue,
  Firestore,
  Query,
  Timestamp,
} from '@google-cloud/firestore';
import {
  JobStore,
  ListJobsOptions,
  NewVoiceJob,
  VOICE_JOB_TTL_MS,
  VoiceJob,
  claimTransition,
  filterAndPaginateJobs,
  generateJobId,
  isRunningStatus,
} from './job-store';

export interface FirestoreJobStoreOptions {
  collectionName?: string;
  ttlMs?: number;
  idGenerator?: () => string;
}

/**
 * Firestore implementation of the job store. One document per job in
 * `voice-jobs`. Claims and updates run inside Firestore transactions so two
 * API instances cannot both win a claim.
 */
@Injectable()
export class FirestoreJobStore implements JobStore {
  private readonly logger = new Logger(FirestoreJobStore.name);
  private readonly collectionName: string;
  private readonly ttlMs: number;
  private readonly idGenerator: () => string;

  constructor(
    private readonly firestore: Firestore = new Firestore(),
    options: FirestoreJobStoreOptions = {}
  ) {
    this.collectionName = options.collectionName ?? 'voice-jobs';
    this.ttlMs = options.ttlMs ?? VOICE_JOB_TTL_MS;
    this.idGenerator = options.idGenerator ?? generateJobId;
  }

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
      id: this.idGenerator(),
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + this.ttlMs),
    };

    await this.collection.doc(job.id).set(this.serializeDocument(job));
    // Never log the request text: a job ID is enough for troubleshooting.
    this.logger.log(
      `Created voice cloning job ${job.id} with status ${job.status}`
    );
    return job;
  }

  async get(jobId: string): Promise<VoiceJob | null> {
    const snapshot = await this.collection.doc(jobId).get();
    return snapshot.exists ? this.deserializeDocument(snapshot) : null;
  }

  async claim(jobId: string, ownerId: string): Promise<boolean> {
    const ref = this.collection.doc(jobId);

    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) {
        return false;
      }

      const job = this.deserializeDocument(snapshot);
      const patch = claimTransition(job, ownerId);
      if (!patch) {
        return false;
      }

      transaction.update(ref, this.serializePatch(patch));
      return true;
    });
  }

  async update(
    jobId: string,
    patch: Partial<VoiceJob>
  ): Promise<VoiceJob | null> {
    const ref = this.collection.doc(jobId);

    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) {
        return null;
      }

      const { id: _id, createdAt: _createdAt, ...updatable } = patch;
      transaction.update(ref, {
        ...this.serializePatch(updatable),
        updatedAt: Timestamp.fromDate(new Date()),
      });

      const current = this.deserializeDocument(snapshot);
      return {
        ...current,
        ...patch,
        id: jobId,
        createdAt: current.createdAt,
        updatedAt: new Date(),
      };
    });
  }

  async delete(jobId: string): Promise<boolean> {
    const ref = this.collection.doc(jobId);
    const snapshot = await ref.get();
    if (!snapshot.exists) {
      return false;
    }
    await ref.delete();
    return true;
  }

  async list(options: ListJobsOptions = {}): Promise<VoiceJob[]> {
    let query: Query = this.collection;
    if (options.status) {
      query = query.where('status', '==', options.status);
    }

    const snapshot = await query.get();
    const jobs = snapshot.docs.map((doc) => this.deserializeDocument(doc));
    return filterAndPaginateJobs(jobs, options);
  }

  async countRunning(): Promise<number> {
    const jobs = await this.list();
    return jobs.filter((job) => isRunningStatus(job.status)).length;
  }

  private get collection() {
    return this.firestore.collection(this.collectionName);
  }

  private serializeDocument(job: VoiceJob): DocumentData {
    const data: Record<string, unknown> = { ...job };
    return this.serializeValue(data) as DocumentData;
  }

  private serializePatch(patch: Partial<VoiceJob>): DocumentData {
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      data[key] =
        value === undefined ? FieldValue.delete() : this.serializeValue(value);
    }
    return data as DocumentData;
  }

  private serializeValue(value: unknown): unknown {
    if (value === undefined) {
      return undefined;
    }
    if (value instanceof Date) {
      return Timestamp.fromDate(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.serializeValue(item));
    }
    if (typeof value === 'object' && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) {
        if (nested !== undefined) {
          result[key] = this.serializeValue(nested);
        }
      }
      return result;
    }
    return value;
  }

  private deserializeDocument(snapshot: DocumentSnapshot): VoiceJob {
    const data = this.deserializeValue(snapshot.data()) as Record<
      string,
      unknown
    >;
    return { ...data, id: snapshot.id } as unknown as VoiceJob;
  }

  private deserializeValue(value: unknown): unknown {
    if (value instanceof Timestamp) {
      return value.toDate();
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as { toDate?: unknown }).toDate === 'function'
    ) {
      return (value as { toDate: () => Date }).toDate();
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.deserializeValue(item));
    }
    if (typeof value === 'object' && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) {
        result[key] = this.deserializeValue(nested);
      }
      return result;
    }
    return value;
  }
}
