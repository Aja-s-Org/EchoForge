import { describe, expect, it, vi } from 'vitest';
import {
  DynamoDbStreamRecord,
  JobFailureStreamHandler,
  failedJobIdFrom,
  isDynamoDbStreamEvent,
} from './job-failure-stream';
import { isSqsEvent } from './queue-event-handler';

const JOB = 'a'.repeat(32);

function record(
  oldStatus: string | undefined,
  newStatus: string,
  patch: Partial<DynamoDbStreamRecord> = {},
  id = JOB,
  seq = '100'
): DynamoDbStreamRecord {
  return {
    eventSource: 'aws:dynamodb',
    eventName: 'MODIFY',
    dynamodb: {
      SequenceNumber: seq,
      Keys: { id: { S: id } },
      NewImage: { id: { S: id }, status: { S: newStatus } },
      ...(oldStatus ? { OldImage: { id: { S: id }, status: { S: oldStatus } } } : {}),
    },
    ...patch,
  };
}

describe('jobs table stream (#132)', () => {
  it('recognises DynamoDB stream events, and SQS does not claim them', () => {
    const event = { Records: [record('running', 'failed')] };
    expect(isDynamoDbStreamEvent(event)).toBe(true);
    expect(isSqsEvent(event)).toBe(false);
    expect(isDynamoDbStreamEvent({ Records: [{ eventSource: 'aws:sqs' }] })).toBe(false);
    expect(isDynamoDbStreamEvent({ Records: [] })).toBe(false);
    expect(isDynamoDbStreamEvent({ task: 'sweep' })).toBe(false);
  });

  it('only takes transitions of a job to failed', () => {
    expect(failedJobIdFrom(record('generating', 'failed'))).toBe(JOB);
    expect(failedJobIdFrom(record('failed', 'failed'))).toBeNull();
    expect(failedJobIdFrom(record('running', 'completed'))).toBeNull();
    expect(failedJobIdFrom(record(undefined, 'failed', { eventName: 'INSERT' }))).toBeNull();
    expect(failedJobIdFrom(record('running', 'failed', { eventName: 'REMOVE' }))).toBeNull();
    // Slots, counters and credit holds live in the same table.
    expect(failedJobIdFrom(record('running', 'failed', {}, `__slot:${JOB}`))).toBeNull();
  });

  it('cleans up each failed job and frees its slot', async () => {
    const cleanup = { afterFailure: vi.fn().mockResolvedValue({ retry: false }) };
    const handler = new JobFailureStreamHandler(cleanup);
    const other = 'b'.repeat(32);

    const response = await handler.handle({
      Records: [
        record('running', 'failed', {}, JOB, '1'),
        record('running', 'generating', {}, other, '2'),
        record('generating', 'failed', {}, other, '3'),
      ],
    });

    expect(response).toEqual({ batchItemFailures: [] });
    expect(cleanup.afterFailure.mock.calls).toEqual([
      [JOB, { freeSlot: true }],
      [other, { freeSlot: true }],
    ]);
  });

  it('reports the first record worth a retry and stops there', async () => {
    const cleanup = {
      afterFailure: vi
        .fn()
        .mockResolvedValueOnce({ retry: false })
        .mockResolvedValueOnce({ retry: true })
        .mockResolvedValue({ retry: false }),
    };
    const handler = new JobFailureStreamHandler(cleanup);

    const response = await handler.handle({
      Records: [
        record('running', 'failed', {}, 'a'.repeat(32), '1'),
        record('running', 'failed', {}, 'b'.repeat(32), '2'),
        record('running', 'failed', {}, 'c'.repeat(32), '3'),
      ],
    });

    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '2' }] });
    expect(cleanup.afterFailure).toHaveBeenCalledTimes(2);
  });

  it('treats a throw as worth a retry', async () => {
    const cleanup = { afterFailure: vi.fn().mockRejectedValue(new Error('boom')) };
    const response = await new JobFailureStreamHandler(cleanup).handle({
      Records: [record('running', 'failed', {}, JOB, '7')],
    });
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '7' }] });
  });
});
