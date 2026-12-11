import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { VoiceJob } from './job-store.js';

type JsonSchema = {
  type?: string;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  const?: unknown;
  if?: JsonSchema;
  then?: JsonSchema;
  else?: JsonSchema;
};

const schema = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../../docs/job-schema.json'), 'utf8')
) as JsonSchema;

/**
 * Small validator for the subset of JSON Schema used by job-schema.json. It
 * lets both the TypeScript and Python suites check the same file without
 * adding a test-only dependency that could drift from CI.
 */
function validate(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  const type = schema.type;

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
  }
  if ('const' in schema && value !== schema.const) {
    errors.push(`${path} must be ${String(schema.const)}`);
  }
  // if/then/else (#162: an enhancement job needs `enhancement`, a clone `transcription`).
  if (schema.if) {
    const branch = validate(schema.if, value, path).length === 0 ? schema.then : schema.else;
    if (branch) errors.push(...validate(branch, value, path));
  }

  if (type === 'object' || (type === undefined && (schema.required || schema.properties))) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return [...errors, `${path} must be an object`];
    }
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in object)) {
        errors.push(`${path}.${key} is required`);
      }
    }
    for (const [key, nested] of Object.entries(object)) {
      const nestedSchema = schema.properties?.[key];
      if (nestedSchema) {
        errors.push(...validate(nestedSchema, nested, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not allowed`);
      } else if (typeof schema.additionalProperties === 'object') {
        errors.push(
          ...validate(schema.additionalProperties, nested, `${path}.${key}`)
        );
      }
    }
    return errors;
  }

  if (type === 'string') {
    if (typeof value !== 'string') {
      return [...errors, `${path} must be a string`];
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path} is shorter than ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path} does not match ${schema.pattern}`);
    }
    return errors;
  }

  if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return [...errors, `${path} must be a number`];
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      errors.push(`${path} must be an integer`);
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path} is below ${schema.minimum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${path} must be above ${schema.exclusiveMinimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path} is above ${schema.maximum}`);
    }
    return errors;
  }

  return errors;
}

function toJsonJob(job: VoiceJob): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(job)) {
    if (value === undefined) {
      continue;
    }
    result[key] = value instanceof Date ? value.toISOString() : value;
  }
  return result;
}

describe('shared job schema', () => {
  it('validates a job produced by the in-memory store', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      sampleTranscript: 'My voice sample.',
      language: 'en',
      speed: 1.2,
      expressiveness: 1.5,
      pacing: 0,
      status: 'queued',
      progress: { stage: 'generating', current: 2, total: 5 },
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);
  });

  it('rejects sliders outside their ranges (#121)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      status: 'queued',
    });

    for (const bad of [{ expressiveness: 0.1 }, { expressiveness: 2.5 }, { pacing: -1 }, { pacing: 1.1 }]) {
      expect(validate(schema, { ...toJsonJob(job), ...bad })).not.toEqual([]);
    }
  });

  it('accepts queue and worker fields', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      status: 'dispatched',
      executionName: 'projects/p/locations/l/jobs/j/executions/e',
      leaseUntil: new Date(),
      dispatchedAt: new Date(),
      heartbeatAt: new Date(),
      lastEventSeq: 3,
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);
  });

  it('accepts a web-session job (#58)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: `uploads/${'a'.repeat(32)}/123-audio.wav`,
      transcription: 'Hello, this is a test.',
      webSessionId: 'a'.repeat(32),
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);
  });

  it('accepts a job owned by a logged-in account (#118)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: `uploads/${'a'.repeat(32)}/123-audio.wav`,
      transcription: 'Hello, this is a test.',
      webSessionId: 'a'.repeat(32),
      ownerSub: '8f0c2f1e-1234-4abc-9def-0123456789ab',
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);
  });

  it('accepts a job with a voice-consent record (#119)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: `uploads/${'a'.repeat(32)}/123-audio.wav`,
      transcription: 'Hello, this is a test.',
      webSessionId: 'a'.repeat(32),
      voiceConsent: {
        version: 'consent-v1',
        acceptedAt: new Date().toISOString(),
        webSessionId: 'a'.repeat(32),
        ipHash: 'f'.repeat(64),
      },
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);
    const json = toJsonJob(job);
    json['voiceConsent'] = { ...job.voiceConsent, clientIp: '203.0.113.9' };
    // The schema has no place for a raw IP.
    expect(validate(schema, json).join()).toMatch(/clientIp/);
  });

  it('accepts the voice-consent exemption markers and nothing else (#119)', async () => {
    const store = new InMemoryJobStore();
    for (const voiceConsentExempt of ['admin', 'api-key'] as const) {
      const job = await store.create({
        voiceSampleFile: 'uploads/123-audio.wav',
        transcription: 'Hello, this is a test.',
        voiceConsentExempt,
      });
      expect(validate(schema, toJsonJob(job))).toEqual([]);
    }
    const job = await store.create({
      voiceSampleFile: 'uploads/123-audio.wav',
      transcription: 'Hello, this is a test.',
    });
    const json = toJsonJob(job);
    json['voiceConsentExempt'] = 'anyone';
    expect(validate(schema, json)).not.toEqual([]);
  });

  it('accepts an enhancement job without a transcription (#162)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      kind: 'enhance',
      voiceSampleFile: `uploads/${'a'.repeat(32)}/123-noisy.wav`,
      enhancement: {
        mode: 'denoise',
        durationSeconds: 61.5,
        creditRate: 1,
        sampleRate: 48000,
        outputFormat: 'wav',
      },
      webSessionId: 'a'.repeat(32),
      estimatedTime: 82,
    });

    expect(validate(schema, toJsonJob(job))).toEqual([]);

    const restoreMode = toJsonJob(job);
    restoreMode['enhancement'] = { ...job.enhancement, mode: 'restore' };
    expect(validate(schema, restoreMode)).toEqual([]);

    const unknownMode = toJsonJob(job);
    unknownMode['enhancement'] = { ...job.enhancement, mode: 'invalid' };
    expect(validate(schema, unknownMode).join()).toMatch(/mode/);

    const missing = toJsonJob(job);
    delete missing['enhancement'];
    expect(validate(schema, missing)).toContain('$.enhancement is required');
  });

  it('still requires a transcription on clones (#162)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
    });
    for (const kind of [undefined, 'clone']) {
      const json = toJsonJob(job);
      delete json['transcription'];
      if (kind) json['kind'] = kind;
      expect(validate(schema, json)).toContain('$.transcription is required');
    }
  });

  it('accepts optional sample cleanup settings on a clone (#163)', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      sampleCleanup: {
        mode: 'denoise',
        durationSeconds: 10,
        creditRate: 0.25,
        creditSeconds: 3,
      },
      sampleCleanupDurationMs: 8_000,
    });
    expect(validate(schema, toJsonJob(job))).toEqual([]);

    const invalid = toJsonJob(job);
    invalid['sampleCleanup'] = { ...job.sampleCleanup, mode: 'restore' };
    expect(validate(schema, invalid).join()).toMatch(/mode/);
  });

  it('rejects a job without an expiry', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
    });
    const json = toJsonJob(job);
    delete json.expiresAt;

    expect(validate(schema, json)).toContain('$.expiresAt is required');
  });
});
