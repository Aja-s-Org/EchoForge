import { describe, expect, it, vi } from 'vitest';
import { JobDispatcherService } from './job-dispatcher.service';
import { InMemoryCloneJobQueue } from './job-queue';
import { LocalQueueBridge } from './local-queue-bridge';

describe('LocalQueueBridge', () => {
  it('delivers in-memory publishes to the dispatcher', async () => {
    const queue = new InMemoryCloneJobQueue();
    const dispatch = vi.fn().mockResolvedValue('dispatched');
    new LocalQueueBridge(queue, { dispatch } as unknown as JobDispatcherService).onModuleInit();

    const jobId = 'a'.repeat(32);
    expect(await queue.publish(jobId)).toBe(true);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(jobId));
  });

  it('collects subscriber failures instead of rejecting submission', async () => {
    const queue = new InMemoryCloneJobQueue();
    const dispatch = vi.fn().mockRejectedValue(new Error('dispatch failed'));
    new LocalQueueBridge(queue, { dispatch } as unknown as JobDispatcherService).onModuleInit();

    expect(await queue.publish('a'.repeat(32))).toBe(true);
    await vi.waitFor(() => expect(queue.errors).toHaveLength(1));
  });
});
