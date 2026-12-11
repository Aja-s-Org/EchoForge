import type { EnhanceMode } from '../api/types';
import { JOBS_KEY, readJson, writeJson } from './storage';

/** What this tab remembers about a clone it started. */
export interface StoredJob {
  jobId: string;
  /** Start of the script, for the list. */
  title: string;
  /** File name of the reference recording. */
  voice: string;
  /** The full script, so "Try again" and the detail page can show it. */
  script: string;
  language: string;
  createdAt: string;
  /** Seconds the API expected the job to run, from the clone response. */
  estimatedTime?: number;
  /**
   * `enhance` for an enhancement job (#162): `voice` is then the recording,
   * `script` and `language` are empty, `durationSeconds` its length and
   * `mode` what was done to it (missing on jobs stored before #204).
   */
  kind?: 'enhance';
  mode?: EnhanceMode;
  durationSeconds?: number;
  /** Cleanup applied to this clone's reference sample (#163). */
  sampleCleanup?: { mode: 'denoise'; durationSeconds: number };
}

/** An enhancement job (#162) rather than a clone. */
export function isEnhanceJob(job: Pick<StoredJob, 'kind'>): boolean {
  return job.kind === 'enhance';
}

const JOB_ID = /^[a-f0-9]{32}$/;
type Listener = () => void;

function isStoredJob(value: unknown): value is StoredJob {
  if (!value || typeof value !== 'object') return false;
  const job = value as Partial<StoredJob>;
  return (
    typeof job.jobId === 'string' &&
    JOB_ID.test(job.jobId) &&
    typeof job.title === 'string' &&
    typeof job.voice === 'string' &&
    typeof job.createdAt === 'string'
  );
}

function normalise(job: StoredJob): StoredJob {
  return {
    ...job,
    script: typeof job.script === 'string' ? job.script : job.title,
    language: typeof job.language === 'string' ? job.language : 'en',
  };
}

/** Builds the one-line title shown for a job: the script's start, cut at a word. */
export function titleFromScript(script: string, maxLength = 60): string {
  const flat = script.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLength) return flat;
  const cut = flat.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLength / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

/**
 * The jobs this tab started, newest first, kept in sessionStorage under
 * `echoforge.jobs`. Works as an external store for useSyncExternalStore.
 */
export class JobStore {
  private jobs: StoredJob[];
  private readonly listeners = new Set<Listener>();

  constructor() {
    const stored = readJson<unknown>(JOBS_KEY);
    this.jobs = Array.isArray(stored) ? stored.filter(isStoredJob).map(normalise) : [];
  }

  getSnapshot = (): StoredJob[] => this.jobs;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get(jobId: string): StoredJob | undefined {
    return this.jobs.find((job) => job.jobId === jobId);
  }

  add(job: StoredJob): void {
    this.jobs = [job, ...this.jobs.filter((existing) => existing.jobId !== job.jobId)];
    this.persist();
  }

  remove(jobId: string): void {
    this.jobs = this.jobs.filter((job) => job.jobId !== jobId);
    this.persist();
  }

  /** Forgets every job, e.g. after the account that owned them was deleted (#116). */
  clear(): void {
    this.jobs = [];
    this.persist();
  }

  private persist(): void {
    writeJson(JOBS_KEY, this.jobs);
    for (const listener of this.listeners) listener();
  }
}
