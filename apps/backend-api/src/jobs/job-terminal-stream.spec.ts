import { describe, expect, it, vi } from 'vitest';
import {
  DynamoDbStreamRecord,
  JobTerminalStreamHandler,
  compareSequenceNumbers,
  failedJobIdFrom,
  isDynamoDbStreamEvent,
  terminalTransitionFrom,
} from './job-terminal-stream.js';
import { isSqsEvent } from './queue-event-handler.js';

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
    const handler = new JobTerminalStreamHandler(cleanup);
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

  it('handles every record and reports only the lowest one worth a retry', async () => {
    const cleanup = {
      afterFailure: vi
        .fn()
        .mockResolvedValueOnce({ retry: false })
        .mockResolvedValueOnce({ retry: true })
        .mockResolvedValueOnce({ retry: false })
        .mockResolvedValueOnce({ retry: true }),
    };
    const handler = new JobTerminalStreamHandler(cleanup);

    const response = await handler.handle({
      Records: [
        record('running', 'failed', {}, 'a'.repeat(32), '9000000000000000000001'),
        record('running', 'failed', {}, 'b'.repeat(32), '9000000000000000000002'),
        record('running', 'failed', {}, 'c'.repeat(32), '9000000000000000000003'),
        record('running', 'failed', {}, 'd'.repeat(32), '9000000000000000000004'),
      ],
    });

    expect(response).toEqual({
      batchItemFailures: [{ itemIdentifier: '9000000000000000000002' }],
    });
    expect(cleanup.afterFailure).toHaveBeenCalledTimes(4);
  });

  it('orders sequence numbers as numbers, not text', () => {
    expect(compareSequenceNumbers('900', '1000')).toBe(-1);
    expect(compareSequenceNumbers('49668000000000000000000000002', '49668000000000000000000000001')).toBe(1);
    expect(compareSequenceNumbers('7', '7')).toBe(0);
  });

  it('treats a throw as worth a retry', async () => {
    const cleanup = { afterFailure: vi.fn().mockRejectedValue(new Error('boom')) };
    const response = await new JobTerminalStreamHandler(cleanup).handle({
      Records: [record('running', 'failed', {}, JOB, '7')],
    });
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '7' }] });
  });
});

describe('jobs table stream: finished clones (#120)', () => {
  it('takes transitions into completed or failed, once each', () => {
    expect(terminalTransitionFrom(record('uploading', 'completed'))).toEqual({
      jobId: JOB,
      status: 'completed',
    });
    expect(terminalTransitionFrom(record('running', 'failed'))).toEqual({
      jobId: JOB,
      status: 'failed',
    });
    // The notification claim and credit settlements rewrite a finished job.
    expect(terminalTransitionFrom(record('completed', 'completed'))).toBeNull();
    expect(terminalTransitionFrom(record('failed', 'failed'))).toBeNull();
    expect(terminalTransitionFrom(record('queued', 'running'))).toBeNull();
    expect(terminalTransitionFrom(record(undefined, 'completed', { eventName: 'INSERT' }))).toBeNull();
    expect(terminalTransitionFrom(record('running', 'completed', {}, `__hold:${JOB}`))).toBeNull();
  });

  it('sends failed records to cleanup and the notifier, completed ones to the notifier only', async () => {
    const calls: string[] = [];
    const cleanup = {
      afterFailure: vi.fn(async (id: unknown) => {
        calls.push(`cleanup ${String(id)}`);
        return { retry: false };
      }),
    };
    const notifier = {
      notify: vi.fn(async (id: string) => {
        calls.push(`notify ${id}`);
        return { retry: false };
      }),
    };
    const done = 'b'.repeat(32);
    const response = await new JobTerminalStreamHandler(cleanup, notifier).handle({
      Records: [
        record('running', 'failed', {}, JOB, '1'),
        record('uploading', 'completed', {}, done, '2'),
        record('completed', 'completed', {}, done, '3'),
      ],
    });

    expect(response).toEqual({ batchItemFailures: [] });
    expect(calls).toEqual([`cleanup ${JOB}`, `notify ${JOB}`, `notify ${done}`]);
    expect(cleanup.afterFailure).toHaveBeenCalledWith(JOB, { freeSlot: true });
  });

  it('still cleans up a failed job when there is no notifier', async () => {
    const cleanup = { afterFailure: vi.fn().mockResolvedValue({ retry: false }) };
    const response = await new JobTerminalStreamHandler(cleanup).handle({
      Records: [
        record('uploading', 'completed', {}, 'b'.repeat(32), '1'),
        record('running', 'failed', {}, JOB, '2'),
      ],
    });
    expect(response).toEqual({ batchItemFailures: [] });
    expect(cleanup.afterFailure.mock.calls).toEqual([[JOB, { freeSlot: true }]]);
  });

  it('asks for a retry when the email is worth another try, or the notifier throws', async () => {
    const cleanup = { afterFailure: vi.fn().mockResolvedValue({ retry: false }) };
    const retrying = { notify: vi.fn().mockResolvedValue({ retry: true }) };
    expect(
      await new JobTerminalStreamHandler(cleanup, retrying).handle({
        Records: [record('uploading', 'completed', {}, JOB, '9')],
      })
    ).toEqual({ batchItemFailures: [{ itemIdentifier: '9' }] });

    const throwing = { notify: vi.fn().mockRejectedValue(new Error('boom')) };
    expect(
      await new JobTerminalStreamHandler(cleanup, throwing).handle({
        Records: [record('running', 'failed', {}, JOB, '10')],
      })
    ).toEqual({ batchItemFailures: [{ itemIdentifier: '10' }] });
    // Cleanup ran before the email, so the retry only repeats idempotent work.
    expect(cleanup.afterFailure).toHaveBeenCalledWith(JOB, { freeSlot: true });
  });

  it('emails even when cleanup asks for a retry, and reports the record', async () => {
    const cleanup = { afterFailure: vi.fn().mockResolvedValue({ retry: true }) };
    const notifier = { notify: vi.fn().mockResolvedValue({ retry: false }) };
    const response = await new JobTerminalStreamHandler(cleanup, notifier).handle({
      Records: [record('running', 'failed', {}, JOB, '4')],
    });
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '4' }] });
    expect(notifier.notify).toHaveBeenCalledWith(JOB);
  });

  it('still cleans up the failed jobs after a completed one whose email needs a retry', async () => {
    const cleanup = { afterFailure: vi.fn().mockResolvedValue({ retry: false }) };
    const done = 'b'.repeat(32);
    const failedLater = 'c'.repeat(32);
    const notifier = {
      notify: vi.fn(async (id: string) => ({ retry: id === done })),
    };

    const response = await new JobTerminalStreamHandler(cleanup, notifier).handle({
      Records: [
        record('uploading', 'completed', {}, done, '11'),
        record('running', 'failed', {}, JOB, '12'),
        record('generating', 'failed', {}, failedLater, '13'),
      ],
    });

    // Only the completed record is reported; Lambda retries from it, and the
    // later records' cleanup is repeated, harmlessly.
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '11' }] });
    expect(cleanup.afterFailure.mock.calls).toEqual([
      [JOB, { freeSlot: true }],
      [failedLater, { freeSlot: true }],
    ]);
    expect(notifier.notify.mock.calls.map(([id]) => id)).toEqual([done, JOB, failedLater]);
  });

  it('runs cleanup before the email in a failed record, and a throwing email cannot hide its retry', async () => {
    const calls: string[] = [];
    const cleanup = {
      afterFailure: vi.fn(async () => {
        calls.push('cleanup');
        return { retry: true };
      }),
    };
    const notifier = {
      notify: vi.fn(async () => {
        calls.push('notify');
        throw new Error('boom');
      }),
    };
    const response = await new JobTerminalStreamHandler(cleanup, notifier).handle({
      Records: [record('running', 'failed', {}, JOB, '21')],
    });
    expect(calls).toEqual(['cleanup', 'notify']);
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: '21' }] });
  });
});
