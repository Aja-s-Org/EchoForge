import { describe, expect, it } from 'vitest';
import {
  jobEventValidationErrors,
  loadJobEventSchema,
  validateJobEvent,
} from './job-event.js';

const valid = {
  jobId: 'a'.repeat(32),
  executionName: 'execution-1',
  seq: 2,
  type: 'generating',
  at: new Date().toISOString(),
  current: 1,
  total: 3,
};

describe('job event schema', () => {
  it('loads and uses the shared docs/job-event-schema.json', () => {
    const schema = loadJobEventSchema();
    expect(schema.required).toEqual(
      expect.arrayContaining(['jobId', 'executionName', 'seq', 'type', 'at'])
    );
    expect(schema.properties?.['type']?.enum).toEqual([
      'running',
      'provisioning',
      'transcribing',
      'generating',
      'uploading',
      'partCompleted',
      'completed',
      'failed',
    ]);
    expect(validateJobEvent(valid)).toBe(true);
  });

  it.each([
    ['jobId', { jobId: 'not-hex' }],
    ['seq', { seq: 0 }],
    ['type', { type: 'starting' }],
    ['at', { at: 'not-a-date' }],
    ['date-only at', { at: '2026-01-01' }],
    ['extra property', { unexpected: true }],
  ])('rejects an invalid %s', (_name, patch) => {
    expect(validateJobEvent({ ...valid, ...patch })).toBe(false);
    expect(jobEventValidationErrors({ ...valid, ...patch }).length).toBeGreaterThan(0);
  });

  it('requires terminal events to carry outputFile or error through the store, not the schema', () => {
    expect(
      validateJobEvent({ ...valid, type: 'completed', outputFile: 'voice_results/out.wav' })
    ).toBe(true);
  });

  it('accepts the audio duration a completed event reports for credits (#115)', () => {
    const completed = { ...valid, type: 'completed', outputFile: 'voice_results/out.wav' };
    expect(validateJobEvent({ ...completed, durationMs: 42_300 })).toBe(true);
    expect(validateJobEvent({ ...completed, durationMs: 1.5 })).toBe(false);
    expect(validateJobEvent({ ...completed, durationMs: -1 })).toBe(false);
    expect(validateJobEvent({ ...completed, sampleCleanupDurationMs: 8_000 })).toBe(true);
    expect(validateJobEvent({ ...completed, sampleCleanupDurationMs: -1 })).toBe(false);
    expect(validateJobEvent({ ...completed, sampleCleanupDurationMs: 10_001 })).toBe(false);
  });
});
