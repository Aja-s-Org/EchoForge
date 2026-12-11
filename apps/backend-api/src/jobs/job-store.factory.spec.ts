import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { DynamoDBJobStore } from './dynamodb-job-store.js';
import { createJobStore } from './job-store.factory.js';

describe('createJobStore', () => {
  const original = process.env['JOB_STORE'];

  afterEach(() => {
    if (original === undefined) {
      delete process.env['JOB_STORE'];
    } else {
      process.env['JOB_STORE'] = original;
    }
  });

  it('uses the in-memory store by default', () => {
    delete process.env['JOB_STORE'];
    expect(createJobStore()).toBeInstanceOf(InMemoryJobStore);
  });

  it('prefers an explicit type over the environment', () => {
    process.env['JOB_STORE'] = 'dynamodb';
    expect(createJobStore({ type: 'memory' })).toBeInstanceOf(InMemoryJobStore);
  });

  it('rejects unknown types', () => {
    expect(() => createJobStore({ type: 'nope' })).toThrow(
      'Unsupported JOB_STORE type'
    );
  });

  it('uses DynamoDB when configured', () => {
    delete process.env['JOB_STORE'];
    expect(createJobStore({ type: 'dynamodb' })).toBeInstanceOf(
      DynamoDBJobStore
    );
  });
});
