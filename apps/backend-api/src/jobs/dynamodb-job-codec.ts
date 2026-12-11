import { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { VoiceJob } from './job-store.js';

/**
 * Job item mapping for the DynamoDB job store: (de)serialising jobs, building
 * update expressions and version conditions, and reading loosely typed
 * attribute values. Nothing here talks to DynamoDB.
 */

/** Internal attributes are stripped before a job is returned to callers. */
const INTERNAL_JOB_FIELDS = [
  '_version',
  '_leaseUntilEpoch',
  '_heartbeatAtEpoch',
  '_queuedAtEpoch',
] as const;

const DATE_FIELDS = new Set([
  'createdAt',
  'updatedAt',
  'expiresAt',
  'startedAt',
  'completedAt',
  'notifiedAt',
  'leaseUntil',
  'dispatchedAt',
  'heartbeatAt',
  'lastQueuedPublishAt',
]);

export const INTERNAL_ID_PREFIX = '__';

export type AttributeMap = Record<string, unknown>;

export interface JobRecord {
  job: VoiceJob;
  version: number;
}

export type TransactItem = NonNullable<
  TransactWriteCommandInput['TransactItems']
>[number];

export function liveJobs(items: AttributeMap[]): VoiceJob[] {
  return items
    .filter((item) => stringValue(item['id']) !== undefined)
    .map((item) => deserializeJob(item).job)
    .filter((job) => !isExpired(job));
}

export function jobCondition(record: JobRecord, extra?: string): string {
  const base = 'attribute_exists(id) AND #version = :expected';
  return extra ? `${base} AND ${extra}` : base;
}

export function jobUpdate(
  record: JobRecord,
  patch: Partial<VoiceJob>
): {
  expression: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const next = record.version + 1;
  const merged = applyPatch(record.job, patch);
  const full = serializeJob(merged, next);
  const serialized: AttributeMap = {};
  for (const key of Object.keys(patch)) {
    serialized[key] = full[key];
  }
  for (const key of INTERNAL_JOB_FIELDS) {
    serialized[key] = full[key];
  }
  const update = updateExpression(serialized);
  return {
    expression: update.expression,
    // Every job write is guarded by the snapshot version. The aliases are
    // used by the caller's ConditionExpression, not by the UpdateExpression.
    names: { ...update.names, '#version': '_version' },
    values: { ...update.values, ':expected': record.version },
  };
}

export function applyPatch(job: VoiceJob, patch: Partial<VoiceJob>): VoiceJob {
  const merged = { ...job, ...patch, id: job.id } as VoiceJob;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete (merged as unknown as AttributeMap)[key];
    }
  }
  return merged;
}

function updateExpression(serialized: AttributeMap): {
  expression: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const sets: string[] = [];
  const removes: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  let index = 0;
  for (const [key, value] of Object.entries(serialized)) {
    const name = `#f${index}`;
    const valueName = `:f${index}`;
    names[name] = key;
    if (value === undefined) {
      removes.push(name);
    } else {
      values[valueName] = value;
      sets.push(`${name} = ${valueName}`);
    }
    index += 1;
  }
  const clauses: string[] = [];
  if (sets.length > 0) clauses.push(`SET ${sets.join(', ')}`);
  if (removes.length > 0) clauses.push(`REMOVE ${removes.join(', ')}`);
  return { expression: clauses.join(' '), names, values };
}

export function serializeJob(job: VoiceJob, version: number): AttributeMap {
  const data: AttributeMap = { ...job };
  const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
  const queuedAt = job.lastQueuedPublishAt ?? job.createdAt;
  data['_version'] = version;
  data['_leaseUntilEpoch'] = job.leaseUntil
    ? toEpochSeconds(job.leaseUntil)
    : undefined;
  data['_heartbeatAtEpoch'] = heartbeat
    ? toEpochSeconds(new Date(heartbeat))
    : undefined;
  data['_queuedAtEpoch'] = queuedAt
    ? toEpochSeconds(new Date(queuedAt))
    : undefined;

  const out: AttributeMap = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (key === 'expiresAt' && value instanceof Date) {
      out[key] = toEpochSeconds(value);
    } else if (DATE_FIELDS.has(key) && value instanceof Date) {
      out[key] = value.toISOString();
    } else {
      out[key] = stripUndefined(value);
    }
  }
  out['id'] = job.id;
  return out;
}

export function deserializeJob(item: AttributeMap): JobRecord {
  const data: AttributeMap = { ...item };
  for (const key of INTERNAL_JOB_FIELDS) delete data[key];
  delete data['ttl'];
  for (const key of DATE_FIELDS) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'number') {
      // expiresAt is the DynamoDB TTL attribute (epoch seconds). Other
      // numeric dates are legacy writes from the v1 store, also in seconds.
      data[key] = new Date(value * 1000);
    } else if (typeof value === 'string') {
      data[key] = new Date(value);
    }
  }
  return {
    job: data as unknown as VoiceJob,
    version: numberValue(item['_version']) ?? 1,
  };
}

function stripUndefined(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item));
  }
  if (typeof value === 'object') {
    const result: AttributeMap = {};
    for (const [key, nested] of Object.entries(value)) {
      if (nested !== undefined) result[key] = stripUndefined(nested);
    }
    return result;
  }
  return value;
}

export function isExpired(job: VoiceJob): boolean {
  if (
    !(job.expiresAt instanceof Date) ||
    Number.isNaN(job.expiresAt.getTime())
  ) {
    return false;
  }
  return job.expiresAt.getTime() <= Date.now();
}

export function toEpochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function numberMap(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, number> = {};
  for (const [key, nested] of Object.entries(value)) {
    const number = numberValue(nested);
    if (number !== undefined) result[key] = number;
  }
  return result;
}

export function ipMap(
  value: unknown
): Record<string, { createdAt: number; expiresAt: number }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, { createdAt: number; expiresAt: number }> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested !== 'object' || nested === null) continue;
    const entry = nested as Record<string, unknown>;
    const createdAt = numberValue(entry['createdAt']);
    const expiresAt = numberValue(entry['expiresAt']);
    if (createdAt === undefined || expiresAt === undefined) continue;
    result[key] = { createdAt, expiresAt };
  }
  return result;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A DynamoDB string set (unmarshalled as a JS Set) as a list. */
export function stringSet(value: unknown): string[] {
  if (!(value instanceof Set)) return [];
  return [...(value as Set<unknown>)].filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0
  );
}
