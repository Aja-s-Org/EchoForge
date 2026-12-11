import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const JOB_EVENT_TYPES = [
  'running',
  // Waiting for GPU capacity to scale up from zero (#52).
  'provisioning',
  'transcribing',
  'generating',
  'uploading',
  // One part of a split clone is done (#52); not a job status.
  'partCompleted',
  'completed',
  'failed',
] as const;

export type JobEventType = (typeof JOB_EVENT_TYPES)[number];

/** One SQS message on job-events. Mirrors docs/job-event-schema.json. */
export interface JobEvent {
  jobId: string;
  executionName: string;
  seq: number;
  type: JobEventType;
  at: string;
  /** The part (worker task index) of a split clone; seq increases per part. */
  part?: number;
  current?: number;
  total?: number;
  outputFile?: string;
  /** On `completed`: length of the finished audio in milliseconds (#115). */
  durationMs?: number;
  /** On a cleaned clone: actual reference duration processed, in milliseconds (#163). */
  sampleCleanupDurationMs?: number;
  error?: string;
}

interface JsonSchema {
  type?: 'object' | 'string' | 'integer';
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  enum?: string[];
  pattern?: string;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
}

const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

let cachedSchema: JsonSchema | undefined;

/**
 * Load the same schema the Python worker tests use. The API image copies
 * `docs/` next to the compiled app, and tests run from the repository root.
 */
export function loadJobEventSchema(): JsonSchema {
  if (cachedSchema) return cachedSchema;

  const candidates = [resolve(process.cwd(), 'docs', 'job-event-schema.json')];
  for (let depth = 1; depth <= 6; depth += 1) {
    candidates.push(resolve(import.meta.dirname, ...Array(depth).fill('..'), 'docs', 'job-event-schema.json'));
  }

  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) {
    throw new Error('Cannot find docs/job-event-schema.json');
  }

  cachedSchema = JSON.parse(readFileSync(path, 'utf8')) as JsonSchema;
  return cachedSchema;
}

/** Validate an untrusted push payload against the shared event schema. */
export function validateJobEvent(
  value: unknown,
  schema: JsonSchema = loadJobEventSchema()
): value is JobEvent {
  const errors = validateValue(value, schema, 'event');
  return errors.length === 0;
}

/** Return every schema violation, for logging in tests and invalid-push reports. */
export function jobEventValidationErrors(
  value: unknown,
  schema: JsonSchema = loadJobEventSchema()
): string[] {
  return validateValue(value, schema, 'event');
}

function validateValue(value: unknown, schema: JsonSchema, path: string): string[] {
  const errors: string[] = [];

  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return [`${path}: expected object`];
    }

    const record = value as Record<string, unknown>;
    for (const field of schema.required ?? []) {
      if (!(field in record)) errors.push(`${path}.${field}: required`);
    }

    if (schema.additionalProperties === false) {
      for (const field of Object.keys(record)) {
        if (!schema.properties?.[field]) errors.push(`${path}.${field}: not allowed`);
      }
    }

    for (const [field, fieldSchema] of Object.entries(schema.properties ?? {})) {
      if (field in record) {
        errors.push(...validateValue(record[field], fieldSchema, `${path}.${field}`));
      }
    }
    return errors;
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path}: expected string`];
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} characters`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
    if (
      schema.format === 'date-time' &&
      (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))
    ) {
      errors.push(`${path}: expected an ISO date-time`);
    }
  } else if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return [`${path}: expected integer`];
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: must be at least ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: must be at most ${schema.maximum}`);
    }
  }

  if (schema.enum && !schema.enum.includes(String(value))) {
    errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  }

  return errors;
}
