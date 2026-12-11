import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { InMemoryCloneJobQueue } from './job-queue.js';
import { JobDispatcherService } from './job-dispatcher.service.js';
import { JobEventsService } from './job-events.service.js';
import { JobQueueService } from './job-queue.service.js';
import { JobSweepService } from './job-sweep.service.js';
import {
  isSqsEvent,
  QueueEventHandler,
  QueueEventTargets,
  SqsRecord,
  SWEEP_EVENT,
} from './queue-event-handler.js';

const CLONE_JOBS_ARN = 'arn:aws:sqs:us-west-2:123456789012:echoforge-clone-jobs';
const JOB_EVENTS_ARN = 'arn:aws:sqs:us-west-2:123456789012:echoforge-job-events.fifo';

const newJob = { voiceSampleFile: 'uploads/sample.wav', transcription: 'Hello' };

function record(body: unknown, messageId: string, arn = CLONE_JOBS_ARN): SqsRecord {
  return {
    messageId,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    eventSource: 'aws:sqs',
    eventSourceARN: arn,
  };
}

function targets(overrides: Partial<QueueEventTargets> = {}): QueueEventTargets {
  return {
    dispatch: vi.fn().mockResolvedValue('dispatched'),
    handleEvent: vi.fn().mockResolvedValue({ outcome: 'applied' }),
    sweep: vi.fn().mockResolvedValue({}),
    ...overrides,
  };
}

const jobId = 'a'.repeat(32);

function progress(seq: number, id = jobId) {
  return {
    jobId: id,
    executionName: 'execution-1',
    seq,
    type: 'generating',
    at: new Date().toISOString(),
    current: 1,
    total: 2,
  };
}

describe('QueueEventHandler', () => {
  it('routes standard-queue batches to the dispatcher and FIFO batches to events', async () => {
    const t = targets();
    const handler = new QueueEventHandler(t);

    const event = progress(1);
    await handler.handle({ Records: [record({ jobId }, 'm1')] });
    await handler.handle({ Records: [record(event, 'e1', JOB_EVENTS_ARN)] });

    expect(t.dispatch).toHaveBeenCalledWith(jobId);
    expect(t.handleEvent).toHaveBeenCalledWith(event);
  });

  it('runs the sweep for the schedule input and rejects anything else', async () => {
    const t = targets();
    const handler = new QueueEventHandler(t);

    await handler.handle({ ...SWEEP_EVENT });
    expect(t.sweep).toHaveBeenCalledTimes(1);
    await expect(handler.handle({ rawPath: '/api/health' })).rejects.toThrow(/Unsupported/);
    expect(isSqsEvent({ Records: [{ messageId: 'x', body: '{}', eventSource: 'aws:s3' }] })).toBe(
      false
    );
  });

  it('reports at-cap and failed launches as batch item failures, acks the rest', async () => {
    const results: Record<string, string> = {
      ['1'.repeat(32)]: 'dispatched',
      ['2'.repeat(32)]: 'at-cap',
      ['3'.repeat(32)]: 'launch-failed',
      ['4'.repeat(32)]: 'not-found',
      ['5'.repeat(32)]: 'already-active',
    };
    const handler = new QueueEventHandler(
      targets({ dispatch: vi.fn(async (id: string) => results[id] as never) })
    );

    const response = await handler.cloneJobs([
      ...Object.keys(results).map((id, index) => record({ jobId: id }, `m${index + 1}`)),
      record({ jobId: 'not-a-job' }, 'bad-id'),
      record('not json', 'bad-json'),
    ]);

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'm2' }, { itemIdentifier: 'm3' }]);
  });

  it('retries a record whose dispatch throws', async () => {
    const handler = new QueueEventHandler(
      targets({ dispatch: vi.fn().mockRejectedValue(new Error('store down')) })
    );

    expect(await handler.cloneJobs([record({ jobId }, 'm1')])).toEqual({
      batchItemFailures: [{ itemIdentifier: 'm1' }],
    });
  });

  it('stops a FIFO batch at the first failure and reports the rest in order', async () => {
    const handleEvent = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'applied' })
      .mockRejectedValueOnce(new Error('store down'));
    const handler = new QueueEventHandler(targets({ handleEvent }));

    const response = await handler.jobEvents([
      record(progress(1), 'e1', JOB_EVENTS_ARN),
      record({ jobId, seq: 'x' }, 'invalid', JOB_EVENTS_ARN),
      record(progress(2), 'e2', JOB_EVENTS_ARN),
      record(progress(3), 'e3', JOB_EVENTS_ARN),
    ]);

    expect(handleEvent).toHaveBeenCalledTimes(2);
    expect(response.batchItemFailures).toEqual([
      { itemIdentifier: 'e2' },
      { itemIdentifier: 'e3' },
    ]);
  });
});

/** The #75 acceptance cases, end to end through the real services. */
describe('QueueEventHandler with the job services', () => {
  const originalCap = process.env['VOICE_JOB_MAX_CONCURRENT'];
  let store: InMemoryJobStore;
  let queue: InMemoryCloneJobQueue;
  let launch: ReturnType<typeof vi.fn>;
  let handler: QueueEventHandler;
  let sweep: JobSweepService;

  beforeEach(() => {
    process.env['VOICE_JOB_MAX_CONCURRENT'] = '1';
    store = new InMemoryJobStore();
    queue = new InMemoryCloneJobQueue();
    launch = vi.fn().mockResolvedValue(undefined);
    const dispatcher = new JobDispatcherService(store, { launch });
    const events = new JobEventsService(store);
    sweep = new JobSweepService(store, new JobQueueService(queue, store));
    handler = new QueueEventHandler({
      dispatch: (id) => dispatcher.dispatch(id),
      handleEvent: (event) => events.handle(event),
      sweep: () => sweep.run(),
    });
  });

  afterEach(() => {
    if (originalCap === undefined) delete process.env['VOICE_JOB_MAX_CONCURRENT'];
    else process.env['VOICE_JOB_MAX_CONCURRENT'] = originalCap;
  });

  it('keeps a job queued at the cap and dispatches it on redelivery once a slot frees', async () => {
    const first = await store.create(newJob);
    const second = await store.create(newJob);

    await handler.cloneJobs([record({ jobId: first.id }, 'm1')]);
    const atCap = await handler.cloneJobs([record({ jobId: second.id }, 'm2')]);
    expect(atCap.batchItemFailures).toEqual([{ itemIdentifier: 'm2' }]);
    expect((await store.get(second.id))!.status).toBe('queued');

    await store.claim(first.id, 'execution-1');
    await handler.jobEvents([
      record(
        {
          jobId: first.id,
          executionName: 'execution-1',
          seq: 1,
          type: 'completed',
          at: new Date().toISOString(),
          outputFile: 'voice_results/out.wav',
        },
        'e1',
        JOB_EVENTS_ARN
      ),
    ]);

    // SQS redelivers m2 after the visibility timeout.
    expect((await handler.cloneJobs([record({ jobId: second.id }, 'm2')])).batchItemFailures).toEqual(
      []
    );
    expect((await store.get(second.id))!.status).toBe('dispatched');
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('does not move a job backwards on duplicate or out-of-order events', async () => {
    const job = await store.create(newJob);
    await handler.cloneJobs([record({ jobId: job.id }, 'm1')]);
    await store.claim(job.id, 'execution-1');

    const response = await handler.jobEvents(
      [3, 2, 3, 1].map((seq, index) => record(progress(seq, job.id), `e${index}`, JOB_EVENTS_ARN))
    );

    expect(response.batchItemFailures).toEqual([]);
    expect((await store.get(job.id))!.lastEventSeq).toBe(3);
  });

  it('recovers a lost clone-jobs message with the sweep', async () => {
    const job = await store.create(newJob);
    // The publish was lost: the job is queued but no message reached SQS.
    queue.failuresRemaining = 1;
    expect(await new JobQueueService(queue, store).publishJob(job.id)).toBe(false);

    const originalRepublish = process.env['VOICE_JOB_REPUBLISH_AFTER_MS'];
    process.env['VOICE_JOB_REPUBLISH_AFTER_MS'] = '1';
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await handler.handle({ ...SWEEP_EVENT });
    } finally {
      if (originalRepublish === undefined) delete process.env['VOICE_JOB_REPUBLISH_AFTER_MS'];
      else process.env['VOICE_JOB_REPUBLISH_AFTER_MS'] = originalRepublish;
    }

    expect(queue.published).toEqual([job.id]);
  });
});
