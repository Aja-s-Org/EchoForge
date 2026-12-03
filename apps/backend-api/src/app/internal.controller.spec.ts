import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { InternalController } from './internal.controller';
import { DispatchResult, JobDispatcherService } from '../jobs/job-dispatcher.service';
import { JobEventsService } from '../jobs/job-events.service';
import { JobSweepService } from '../jobs/job-sweep.service';

function envelope(payload: unknown): { message: { data: string } } {
  return { message: { data: Buffer.from(JSON.stringify(payload)).toString('base64') } };
}

function controller() {
  const dispatch = vi.fn();
  const handle = vi.fn();
  const run = vi.fn();
  const instance = new InternalController(
    { dispatch } as unknown as JobDispatcherService,
    { handle } as unknown as JobEventsService,
    { run } as unknown as JobSweepService
  );
  return { instance, dispatch, handle, run };
}

describe('InternalController', () => {
  const jobId = 'a'.repeat(32);

  it('dispatches a valid clone-jobs push', async () => {
    const { instance, dispatch } = controller();
    dispatch.mockResolvedValue('dispatched');

    await expect(instance.dispatch(envelope({ jobId }))).resolves.toEqual({ accepted: true });
    expect(dispatch).toHaveBeenCalledWith(jobId);
  });

  it('acks permanent dispatcher problems and retries transient ones', async () => {
    const { instance, dispatch } = controller();
    dispatch.mockResolvedValue('not-found');
    await expect(instance.dispatch(envelope({ jobId }))).resolves.toEqual({ accepted: false });

    dispatch.mockResolvedValue('at-cap');
    const capped = await instance.dispatch(envelope({ jobId })).catch((error: unknown) => error);
    expect(capped).toBeInstanceOf(HttpException);
    expect((capped as HttpException).getStatus()).toBe(429);

    dispatch.mockResolvedValue('launch-failed' as DispatchResult);
    const failed = await instance.dispatch(envelope({ jobId })).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(HttpException);
    expect((failed as HttpException).getStatus()).toBe(503);
  });

  it('acks invalid pushes without processing them', async () => {
    const { instance, dispatch } = controller();

    await expect(instance.dispatch({})).resolves.toEqual({ accepted: false });
    await expect(instance.dispatch(envelope({ jobId: 'bad' }))).resolves.toEqual({ accepted: false });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('validates events against the shared schema before applying them', async () => {
    const { instance, handle } = controller();
    handle.mockResolvedValue({ outcome: 'applied' });
    const event = {
      jobId,
      executionName: 'execution-1',
      seq: 1,
      type: 'running',
      at: new Date().toISOString(),
    };

    await expect(instance.applyEvent(envelope(event))).resolves.toEqual({ accepted: true });
    expect(handle).toHaveBeenCalledWith(event);

    await expect(instance.applyEvent(envelope({ ...event, seq: 0 }))).resolves.toEqual({
      accepted: false,
    });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('passes sweep results through', async () => {
    const { instance, run } = controller();
    const summary = {
      failedStaleRunning: 1,
      requeuedExpired: 2,
      republishedQueued: 3,
      freedTerminalSlots: 4,
      gpuFallbacks: 0,
    };
    run.mockResolvedValue(summary);

    await expect(instance.runSweep()).resolves.toEqual(summary);
  });
});
