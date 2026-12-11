import { describe, expect, it, vi } from 'vitest';
import { EcsJobLauncher } from './ecs-job-launcher.js';
import { InMemoryJobStore } from './in-memory-job-store.js';
import {
  DescribeContainerInstancesCommand,
  DescribeTasksCommand,
  ListContainerInstancesCommand,
  RunTaskCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';

const JOB_ID = 'a'.repeat(32);
const LAUNCH_ID = 'launch-1';
const TASK_ARN = 'arn:aws:ecs:us-west-2:123456789012:task/echoforge/abc';

function makeStore(job: Record<string, unknown>) {
  const store = {
    get: vi.fn(async () => ({ ...job })),
    update: vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
      ...job,
      ...patch,
      metadata: patch.metadata,
    })),
  };
  return store as unknown as InMemoryJobStore;
}

describe('EcsJobLauncher', () => {
  it('throws when the cluster, task definition or network is not configured', async () => {
    const launcher = new EcsJobLauncher(makeStore({ id: JOB_ID, status: 'dispatched' }), {
      cluster: '',
      taskDefinition: 'task',
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
    });

    await expect(launcher.launch(JOB_ID)).rejects.toThrow(/not configured/);
  });

  it('launches one task per part and records a ready launch state', async () => {
    const job = { id: JOB_ID, status: 'dispatched', metadata: {} };
    const store = makeStore(job);
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof RunTaskCommand) {
        return { tasks: [{ taskArn: TASK_ARN }], failures: [] };
      }
      return {};
    });
    const launcher = new EcsJobLauncher(store, {
      client: { send } as never,
      cluster: 'echoforge',
      taskDefinition: 'arn:aws:ecs:us-west-2:123456789012:task-definition/echoforge-voice-inference:1',
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
      containerName: 'voice-inference',
    });

    await launcher.launch(JOB_ID, { taskCount: 2, backend: 'cpu' });

    expect(send).toHaveBeenCalledTimes(2);
    const runInput = (send.mock.calls[0][0] as RunTaskCommand).input;
    expect(runInput.cluster).toBe('echoforge');
    expect(runInput.count).toBe(1);
    expect(runInput.networkConfiguration).toMatchObject({
      awsvpcConfiguration: {
        assignPublicIp: 'ENABLED',
        subnets: ['subnet-1'],
      },
    });
    expect(runInput.overrides?.containerOverrides?.[0]?.environment).toEqual(
      expect.arrayContaining([
        { name: 'JOB_ID', value: JOB_ID },
        { name: 'PART_INDEX', value: '0' },
        { name: 'ECS_LAUNCH_GATE', value: 'true' },
      ])
    );
    expect(store.update).toHaveBeenLastCalledWith(JOB_ID, {
      metadata: expect.objectContaining({
        ecsLaunch: expect.objectContaining({ state: 'ready' }),
      }),
    });
  });

  it('uses the EC2 GPU capacity provider for GPU tasks', async () => {
    const send = vi.fn(async (command: unknown) =>
      command instanceof RunTaskCommand
        ? { tasks: [{ taskArn: TASK_ARN }], failures: [] }
        : {},
    );
    const launcher = new EcsJobLauncher(
      makeStore({ id: JOB_ID, status: 'dispatched' }),
      {
        client: { send } as never,
        cluster: 'echoforge',
        taskDefinition: 'cpu-task',
        gpuTaskDefinition: 'gpu-task',
        gpuCapacityProvider: 'echoforge-gpu',
        subnets: ['subnet-1'],
        securityGroups: ['sg-1'],
      },
    );

    await launcher.launch(JOB_ID, { backend: 'gpu' });

    const input = (send.mock.calls[0][0] as RunTaskCommand).input;
    expect(input.capacityProviderStrategy).toEqual([
      { capacityProvider: 'echoforge-gpu', weight: 1 },
    ]);
    expect(input.launchType).toBeUndefined();
    expect(input.networkConfiguration).toBeUndefined();
  });

  it('detects an already-warm ECS instance with an unallocated GPU', async () => {
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListContainerInstancesCommand) {
        return { containerInstanceArns: ['container-instance-arn'] };
      }
      if (command instanceof DescribeContainerInstancesCommand) {
        return {
          containerInstances: [
            { remainingResources: [{ name: 'GPU', stringSetValue: ['GPU-0'] }] },
          ],
        };
      }
      return {};
    });
    const launcher = new EcsJobLauncher(
      makeStore({ id: JOB_ID, status: 'queued' }),
      {
        client: { send } as never,
        cluster: 'echoforge',
        taskDefinition: 'cpu-task',
        gpuTaskDefinition: 'gpu-task',
        gpuCapacityProvider: 'echoforge-gpu',
        subnets: ['subnet-1'],
        securityGroups: ['sg-1'],
      },
    );

    await expect(launcher.hasWarmGpuCapacity()).resolves.toBe(true);
    await expect(launcher.hasWarmGpuCapacity()).resolves.toBe(true);
    expect(send.mock.calls.map(([command]) => command)).toEqual([
      expect.any(ListContainerInstancesCommand),
      expect.any(DescribeContainerInstancesCommand),
    ]);
  });

  it('reports the ECS state of a dispatched GPU task', async () => {
    const send = vi.fn(async (command: unknown) =>
      command instanceof DescribeTasksCommand
        ? { tasks: [{ lastStatus: 'PENDING' }] }
        : {},
    );
    const launcher = new EcsJobLauncher(
      makeStore({ id: JOB_ID, status: 'dispatched' }),
      {
        client: { send } as never,
        cluster: 'echoforge',
        taskDefinition: 'cpu-task',
        gpuTaskDefinition: 'gpu-task',
        gpuCapacityProvider: 'echoforge-gpu',
        subnets: ['subnet-1'],
        securityGroups: ['sg-1'],
      },
    );

    await expect(
      launcher.gpuTaskState({
        id: JOB_ID,
        metadata: { ecsLaunch: { taskArns: { '0': TASK_ARN } } },
      } as never),
    ).resolves.toBe('pending');
    expect((send.mock.calls[0][0] as DescribeTasksCommand).input.tasks).toEqual([
      TASK_ARN,
    ]);
  });

  it('aborts and stops already-started tasks when a later RunTask fails', async () => {
    const job = { id: JOB_ID, status: 'dispatched', metadata: {} };
    const store = makeStore(job);
    let runCount = 0;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof RunTaskCommand) {
        runCount += 1;
        if (runCount === 1) return { tasks: [{ taskArn: TASK_ARN }], failures: [] };
        return { tasks: [], failures: [{ reason: 'capacity' }] };
      }
      if (command instanceof StopTaskCommand) return {};
      return {};
    });
    const launcher = new EcsJobLauncher(store, {
      client: { send } as never,
      cluster: 'echoforge',
      taskDefinition: 'task-definition',
      subnets: ['subnet-1'],
      securityGroups: ['sg-1'],
    });

    await expect(launcher.launch(JOB_ID, { taskCount: 2 })).rejects.toThrow(/capacity/);
    expect(send).toHaveBeenCalledWith(expect.any(StopTaskCommand));
    expect(store.update).toHaveBeenLastCalledWith(JOB_ID, {
      metadata: expect.objectContaining({
        ecsLaunch: expect.objectContaining({ state: 'aborted' }),
      }),
    });
  });

  it('stops recorded tasks', async () => {
    const send = vi.fn(async () => ({}));
    const launcher = new EcsJobLauncher(
      {
        get: vi.fn(),
        update: vi.fn(),
      } as never,
      {
        client: { send } as never,
        cluster: 'echoforge',
        taskDefinition: 'task-definition',
        subnets: ['subnet-1'],
        securityGroups: ['sg-1'],
      }
    );

    await launcher.stopTasks({
      metadata: { ecsLaunch: { taskArns: { '0': TASK_ARN } } },
    } as never);

    expect(send).toHaveBeenCalledWith(expect.any(StopTaskCommand));
    expect((send.mock.calls[0][0] as StopTaskCommand).input.task).toBe(TASK_ARN);
  });

  it('does nothing when there are no recorded tasks', async () => {
    const send = vi.fn();
    const launcher = new EcsJobLauncher(
      { get: vi.fn(), update: vi.fn() } as never,
      {
        client: { send } as never,
        cluster: 'echoforge',
        taskDefinition: 'task-definition',
        subnets: ['subnet-1'],
        securityGroups: ['sg-1'],
      }
    );

    await launcher.stopTasks({} as never);
    expect(send).not.toHaveBeenCalled();
  });
});
