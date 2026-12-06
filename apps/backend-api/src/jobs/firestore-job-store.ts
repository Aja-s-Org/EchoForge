import { Injectable, Logger } from '@nestjs/common';
import {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  FieldValue,
  Firestore,
  Query,
  Timestamp,
  Transaction,
} from '@google-cloud/firestore';
import { JobEvent } from './job-event';
import {
  JobSlot,
  JobStore,
  JOB_SLOTS_COLLECTION,
  JOB_SLOTS_DOCUMENT,
  WEB_SESSIONS_COLLECTION,
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  RefreshWebSessionInput,
  WebSessionRecord,
  ListJobsOptions,
  NewVoiceJob,
  VoiceJob,
  DispatchReservation,
  EventApplication,
  SweepCandidates,
  SweepCutoffs,
  VOICE_JOB_TTL_MS,
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  claimTransition,
  countSlots,
  fitsUnderCap,
  jobTaskCount,
  eventTransition,
  filterAndPaginateJobs,
  generateJobId,
  makeVoiceJob,
  isRunningStatus,
  isWebJobActive,
  isTerminalStatus,
  isWorkerActiveStatus,
  webSessionLimitOutcome,
  DeleteOwnedJobOutcome,
  ListOwnerJobsOptions,
  OwnerHistoryUnsupportedError,
  OwnerJobsPage,
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreditBalance,
  CreditsUnsupportedError,
  DailyUsage,
  GrantCreditsInput,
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
    const job = makeVoiceJob(input, {
      id: this.idGenerator(),
      ttlMs: this.ttlMs,
    });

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

  /**
   * Clone history (#118) is AWS only: there is no Firestore owner index, and
   * GCP has no accounts. The rest of this store is unchanged.
   */
  async listOwnerJobs(
    _ownerSub: string,
    _options: ListOwnerJobsOptions
  ): Promise<OwnerJobsPage> {
    throw new OwnerHistoryUnsupportedError('Firestore');
  }

  async deleteOwnedJob(
    _jobId: string,
    _ownerSub: string
  ): Promise<DeleteOwnedJobOutcome> {
    throw new OwnerHistoryUnsupportedError('Firestore');
  }

  /**
   * Credits (#115) are AWS only, like clone history. Credit reservations,
   * balances and claims are refused; there are never holds to settle.
   */
  async getCreditBalances(_ids: string[]): Promise<CreditBalance[]> {
    throw new CreditsUnsupportedError('Firestore');
  }

  /** Firestore keeps no credit balances, so there is nothing to delete. */
  async deleteCreditBalances(_ids: string[]): Promise<{ inUse: string[] }> {
    return { inUse: [] };
  }

  async claimWebSession(
    _input: ClaimWebSessionInput
  ): Promise<ClaimWebSessionResult> {
    throw new CreditsUnsupportedError('Firestore');
  }

  async settleTerminalCredits(): Promise<number> {
    return 0;
  }

  /** Admin tools (#117) are AWS only: no grants or usage aggregates here. */
  async grantCredits(_input: GrantCreditsInput): Promise<CreditBalance> {
    throw new CreditsUnsupportedError('Firestore');
  }

  async getDailyUsage(_days: string[]): Promise<DailyUsage[]> {
    throw new CreditsUnsupportedError('Firestore');
  }

  async listRecentJobs(limit: number): Promise<VoiceJob[]> {
    return this.list({ limit });
  }

  /**
   * Admin tools (#117) are AWS only. Disabling an account cancels nothing
   * here (Firestore has no owner history to find its jobs), keeps no
   * disabled marker, and has no per-user usage to delete.
   */
  async cancelQueuedJob(
    _jobId: string,
    _error: string,
    _now?: Date
  ): Promise<VoiceJob | null> {
    return null;
  }

  async setOwnerDisabled(_ownerSub: string, _disabled: boolean): Promise<void> {
    return;
  }

  async isOwnerDisabled(_ownerSub: string): Promise<boolean> {
    return false;
  }

  async deleteUserUsage(_ownerSub: string, _days: string[]): Promise<void> {
    return;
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

  async countActiveWebSessionJobs(webSessionId: string): Promise<number> {
    const snapshot = await this.collection
      .where('webSessionId', '==', webSessionId)
      .get();
    return snapshot.docs.filter((doc) =>
      isWebJobActive(this.deserializeDocument(doc).status),
    ).length;
  }

  async countWebSessionClones(
    webSessionId: string,
    since: Date,
  ): Promise<number> {
    const snapshot = await this.collection
      .where('webSessionId', '==', webSessionId)
      .get();
    return snapshot.docs.filter((doc) => {
      const job = this.deserializeDocument(doc);
      return job.createdAt.getTime() >= since.getTime();
    }).length;
  }

  async countWebSessionsByIp(clientIp: string, since: Date): Promise<number> {
    const snapshot = await this.webSessionsCollection
      .where('clientIp', '==', clientIp)
      .get();
    return snapshot.docs.filter((doc) => {
      const createdAt = this.asDate(doc.data()?.['createdAt']);
      return createdAt !== undefined && createdAt.getTime() >= since.getTime();
    }).length;
  }

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    const ref = this.webSessionsCollection.doc(input.sessionId);
    return this.firestore.runTransaction(async (transaction) => {
      // Only filter on clientIp in Firestore: counting the window locally keeps
      // this query free of a composite-index requirement.
      const snapshot = await transaction.get(
        this.webSessionsCollection.where('clientIp', '==', input.clientIp),
      );
      const recent = snapshot.docs.filter((doc) => {
        const createdAt = this.asDate(doc.data()?.['createdAt']);
        return createdAt !== undefined && createdAt.getTime() >= input.rateLimitSince.getTime();
      });
      if (recent.length >= input.maxPerIp) return false;

      transaction.set(ref, {
        sessionId: input.sessionId,
        clientIp: input.clientIp,
        createdAt: Timestamp.fromDate(new Date(input.createdAt)),
        expiresAt: Timestamp.fromDate(new Date(input.expiresAt)),
      });
      return true;
    });
  }

  async getWebSession(sessionId: string): Promise<WebSessionRecord | null> {
    const snapshot = await this.webSessionsCollection.doc(sessionId).get();
    return snapshot.exists ? this.deserializeWebSession(snapshot) : null;
  }

  async refreshWebSession(input: RefreshWebSessionInput): Promise<boolean> {
    const ref = this.webSessionsCollection.doc(input.sessionId);
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return false;
      const record = this.deserializeWebSession(snapshot);
      if (!record || record.expiresAt.getTime() < input.notBefore.getTime()) {
        return false;
      }
      transaction.update(ref, {
        expiresAt: Timestamp.fromDate(new Date(input.expiresAt)),
      });
      return true;
    });
  }

  async deleteWebSession(sessionId: string): Promise<boolean> {
    const ref = this.webSessionsCollection.doc(sessionId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return false;
    await ref.delete();
    return true;
  }

  async createWebSessionJob(
    input: CreateWebSessionJobInput,
  ): Promise<CreateWebSessionJobResult> {
    if (input.creditReservation) {
      throw new CreditsUnsupportedError('Firestore');
    }
    return this.firestore.runTransaction(async (transaction) => {
      // One single-field query, with the time window filtered locally, avoids a
      // composite index. Reading and writing in the same transaction makes the
      // cap hold even when many tabs clone in parallel.
      const snapshot = await transaction.get(
        this.collection.where('webSessionId', '==', input.webSessionId),
      );
      const jobs = snapshot.docs.map((doc) => this.deserializeDocument(doc));
      const outcome = webSessionLimitOutcome(jobs, input);
      if (outcome) return { outcome };

      const job = makeVoiceJob(input, {
        id: this.idGenerator(),
        ttlMs: this.ttlMs,
        now: input.now,
      });
      transaction.set(this.collection.doc(job.id), this.serializeDocument(job));
      return { outcome: 'created' as const, job };
    });
  }

  private deserializeWebSession(snapshot: DocumentSnapshot): WebSessionRecord | null {
    const data = snapshot.data() as Record<string, unknown> | undefined;
    if (!data) return null;
    const sessionId = data['sessionId'];
    const clientIp = data['clientIp'];
    const createdAt = this.asDate(data['createdAt']);
    const expiresAt = this.asDate(data['expiresAt']);
    if (
      typeof sessionId !== 'string' ||
      typeof clientIp !== 'string' ||
      !createdAt ||
      !expiresAt
    ) {
      return null;
    }
    return { sessionId, clientIp, createdAt, expiresAt };
  }

  async reserveDispatch(input: {
    jobId: string;
    maxConcurrent: number;
    maxConcurrentGpu?: number;
    leaseUntil: Date;
    now?: Date;
  }): Promise<DispatchReservation> {
    const ref = this.collection.doc(input.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(ref);
      if (!jobSnapshot.exists) return { outcome: 'not-found' };

      const job = this.deserializeDocument(jobSnapshot);
      if (job.status !== 'queued') {
        return { outcome: 'already-active', job };
      }

      const slots = this.deserializeSlots(
        await transaction.get(this.slotRef())
      );
      const backend = job.backend ?? 'cpu';
      const cap =
        backend === 'gpu'
          ? input.maxConcurrentGpu ?? DEFAULT_VOICE_GPU_MAX_CONCURRENT
          : input.maxConcurrent;
      const tasks = jobTaskCount(job);
      if (!fitsUnderCap(countSlots(slots, backend, input.jobId), tasks, cap)) {
        return { outcome: 'at-cap', job };
      }

      const now = input.now ?? new Date();
      slots[input.jobId] = {
        leaseUntil: new Date(input.leaseUntil),
        backend,
        ...(tasks > 1 ? { tasks } : {}),
      };
      const patch: Partial<VoiceJob> = {
        status: 'dispatched',
        dispatchedAt: now,
        leaseUntil: input.leaseUntil,
        updatedAt: now,
      };
      transaction.update(ref, this.serializePatch(patch));
      this.writeSlots(transaction, slots);

      const updated: VoiceJob = {
        ...job,
        ...patch,
        id: job.id,
        createdAt: job.createdAt,
      };
      return { outcome: 'reserved', job: updated };
    });
  }

  async releaseDispatch(jobId: string): Promise<void> {
    const ref = this.collection.doc(jobId);
    await this.firestore.runTransaction(async (transaction) => {
      const [jobSnapshot, slotSnapshot] = await Promise.all([
        transaction.get(ref),
        transaction.get(this.slotRef()),
      ]);
      const slots = this.deserializeSlots(slotSnapshot);
      delete slots[jobId];
      this.writeSlots(transaction, slots);

      if (jobSnapshot.exists) {
        const job = this.deserializeDocument(jobSnapshot);
        if (job.status === 'dispatched') {
          transaction.update(
            ref,
            this.serializePatch({
              status: 'queued',
              dispatchedAt: undefined,
              leaseUntil: undefined,
              updatedAt: new Date(),
            })
          );
        }
      }
    });
  }

  async rerouteQueuedJob(input: {
    jobId: string;
    estimatedTime: number;
    partTexts?: string[];
    reason: string;
  }): Promise<boolean> {
    const ref = this.collection.doc(input.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return false;
      const job = this.deserializeDocument(snapshot);
      if (job.status !== 'queued' || job.backend !== 'gpu') return false;

      const previousFallback = job.metadata?.['gpuFallback'];
      const fallback =
        typeof previousFallback === 'object' &&
        previousFallback !== null &&
        !Array.isArray(previousFallback)
          ? (previousFallback as Record<string, unknown>)
          : {};
      transaction.update(
        ref,
        this.serializePatch({
          backend: 'cpu',
          estimatedTime: input.estimatedTime,
          partTexts: input.partTexts,
          metadata: {
            ...(job.metadata ?? {}),
            gpuFallback: { ...fallback, reason: input.reason, used: true },
          },
          updatedAt: new Date(),
        }),
      );
      return true;
    });
  }

  async applyEvent(event: JobEvent): Promise<EventApplication> {
    const ref = this.collection.doc(event.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const jobSnapshot = await transaction.get(ref);
      if (!jobSnapshot.exists) return { outcome: 'not-found' };

      const job = this.deserializeDocument(jobSnapshot);
      const transition = eventTransition(job, event);
      if (!transition) {
        let reason: EventApplication['reason'];
        if (isTerminalStatus(job.status)) reason = 'terminal';
        else if (job.executionName !== event.executionName)
          reason = 'execution-mismatch';
        else reason = 'stale';
        return { outcome: 'ignored', reason, job };
      }

      // Progress events must not contend with dispatchers for the single slots
      // document. Only terminal events need to read it, before any write.
      const slotSnapshot = transition.releaseSlot
        ? await transaction.get(this.slotRef())
        : undefined;
      transaction.update(ref, this.serializePatch(transition.patch));
      if (slotSnapshot) {
        const slots = this.deserializeSlots(slotSnapshot);
        delete slots[event.jobId];
        this.writeSlots(transaction, slots);
      }

      const updated: VoiceJob = {
        ...job,
        ...transition.patch,
        id: job.id,
        createdAt: job.createdAt,
      };
      return { outcome: 'applied', job: updated };
    });
  }

  async findSweepCandidates(cutoffs: SweepCutoffs): Promise<SweepCandidates> {
    const [runningSnapshot, dispatchedSnapshot, queuedSnapshot] =
      await Promise.all([
        this.collection
          .where('status', 'in', [
            'running',
            'provisioning',
            'transcribing',
            'generating',
            'uploading',
          ])
          .get(),
        this.collection.where('status', '==', 'dispatched').get(),
        this.collection.where('status', '==', 'queued').get(),
      ]);

    return {
      staleRunning: runningSnapshot.docs
        .map((doc) => this.deserializeDocument(doc))
        .filter((job) => {
          const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
          return heartbeat.getTime() < cutoffs.heartbeatBefore.getTime();
        }),
      expiredDispatched: dispatchedSnapshot.docs
        .map((doc) => this.deserializeDocument(doc))
        .filter(
          (job) =>
            job.leaseUntil !== undefined &&
            job.leaseUntil.getTime() <= cutoffs.leaseBefore.getTime()
        ),
      staleQueued: queuedSnapshot.docs
        .map((doc) => this.deserializeDocument(doc))
        .filter((job) => {
          const lastPublish = job.lastQueuedPublishAt ?? job.createdAt;
          return lastPublish.getTime() <= cutoffs.queuedBefore.getTime();
        }),
    };
  }

  async failStaleRunning(input: {
    jobId: string;
    heartbeatBefore: Date;
    error: string;
    now?: Date;
  }): Promise<boolean> {
    const ref = this.collection.doc(input.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const [jobSnapshot, slotSnapshot] = await Promise.all([
        transaction.get(ref),
        transaction.get(this.slotRef()),
      ]);
      if (!jobSnapshot.exists) return false;

      const job = this.deserializeDocument(jobSnapshot);
      if (!isWorkerActiveStatus(job.status)) return false;
      const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
      if (heartbeat.getTime() >= input.heartbeatBefore.getTime()) return false;

      const now = input.now ?? new Date();
      transaction.update(
        ref,
        this.serializePatch({
          status: 'failed',
          error: input.error,
          completedAt: now,
          updatedAt: now,
        })
      );
      this.removeSlot(transaction, slotSnapshot, input.jobId);
      return true;
    });
  }

  async requeueExpiredDispatch(input: {
    jobId: string;
    leaseBefore: Date;
    now?: Date;
  }): Promise<boolean> {
    const ref = this.collection.doc(input.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const [jobSnapshot, slotSnapshot] = await Promise.all([
        transaction.get(ref),
        transaction.get(this.slotRef()),
      ]);
      if (!jobSnapshot.exists) return false;

      const job = this.deserializeDocument(jobSnapshot);
      if (
        job.status !== 'dispatched' ||
        !job.leaseUntil ||
        job.leaseUntil.getTime() > input.leaseBefore.getTime()
      ) {
        return false;
      }

      transaction.update(
        ref,
        this.serializePatch({
          status: 'queued',
          dispatchedAt: undefined,
          leaseUntil: undefined,
          updatedAt: input.now ?? new Date(),
        })
      );
      this.removeSlot(transaction, slotSnapshot, input.jobId);
      return true;
    });
  }

  async markQueuedPublished(input: {
    jobId: string;
    publishedAt: Date;
    now?: Date;
  }): Promise<boolean> {
    const ref = this.collection.doc(input.jobId);
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return false;

      const job = this.deserializeDocument(snapshot);
      if (job.status !== 'queued') return false;

      transaction.update(
        ref,
        this.serializePatch({
          lastQueuedPublishAt: input.publishedAt,
          updatedAt: input.now ?? new Date(),
        })
      );
      return true;
    });
  }

  async releaseTerminalSlots(): Promise<number> {
    return this.firestore.runTransaction(async (transaction) => {
      const slotSnapshot = await transaction.get(this.slotRef());
      if (!slotSnapshot.exists) return 0;

      const slots = this.deserializeSlots(slotSnapshot);
      const ids = Object.keys(slots);
      const jobSnapshots = await Promise.all(
        ids.map((id) => transaction.get(this.collection.doc(id)))
      );

      let freed = 0;
      jobSnapshots.forEach((snapshot, index) => {
        // A TTL-deleted job no longer has a document, but it can still hold a
        // slot. Free those entries as well as terminal jobs.
        if (
          !snapshot.exists ||
          isTerminalStatus(this.deserializeDocument(snapshot).status)
        ) {
          delete slots[ids[index]!];
          freed += 1;
        }
      });
      if (freed > 0) this.writeSlots(transaction, slots);
      return freed;
    });
  }

  private slotRef(): DocumentReference {
    return this.firestore
      .collection(JOB_SLOTS_COLLECTION)
      .doc(JOB_SLOTS_DOCUMENT);
  }

  private deserializeSlots(
    snapshot: DocumentSnapshot
  ): Record<string, JobSlot> {
    const data = snapshot.data();
    const entries = this.deserializeValue(data?.['entries']) as
      | Record<string, JobSlot>
      | undefined;
    const result: Record<string, JobSlot> = {};
    for (const [jobId, slot] of Object.entries(entries ?? {})) {
      result[jobId] = {
        leaseUntil: new Date(slot.leaseUntil),
        ...(slot.backend ? { backend: slot.backend } : {}),
        ...(slot.tasks ? { tasks: slot.tasks } : {}),
      };
    }
    return result;
  }

  private serializeSlots(slots: Record<string, JobSlot>): DocumentData {
    const entries: Record<string, unknown> = {};
    for (const [jobId, slot] of Object.entries(slots)) {
      entries[jobId] = {
        leaseUntil: this.serializeValue(slot.leaseUntil),
        ...(slot.backend ? { backend: slot.backend } : {}),
        ...(slot.tasks ? { tasks: slot.tasks } : {}),
      };
    }
    return { entries };
  }

  private writeSlots(
    transaction: Transaction,
    slots: Record<string, JobSlot>
  ): void {
    // Every caller has just read this document in the same transaction. Replace
    // it wholesale so dropped entries are really removed; a merged set would
    // leave stale keys behind until the last slot is released.
    transaction.set(this.slotRef(), this.serializeSlots(slots));
  }

  private removeSlot(
    transaction: Transaction,
    slotSnapshot: DocumentSnapshot,
    jobId: string
  ): void {
    if (!slotSnapshot.exists) return;
    const slots = this.deserializeSlots(slotSnapshot);
    if (slots[jobId]) {
      delete slots[jobId];
      this.writeSlots(transaction, slots);
    }
  }

  private get collection() {
    return this.firestore.collection(this.collectionName);
  }

  private get webSessionsCollection() {
    return this.firestore.collection(WEB_SESSIONS_COLLECTION);
  }

  private asDate(value: unknown): Date | undefined {
    if (value instanceof Date) return value;
    if (value instanceof Timestamp) return value.toDate();
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as { toDate?: unknown }).toDate === 'function'
    ) {
      return (value as { toDate: () => Date }).toDate();
    }
    return undefined;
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
