import { randomUUID } from 'node:crypto';
import {
  DescribeContainerInstancesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListContainerInstancesCommand,
  RunTaskCommand,
  StopTaskCommand,
  type RunTaskCommandInput,
} from '@aws-sdk/client-ecs';
import { Injectable, Logger } from '@nestjs/common';
import { JobStore, VoiceJob } from './job-store.js';
import { LaunchOptions, VoiceJobLauncher } from './job-launcher.js';

const LAUNCH_METADATA_KEY = 'ecsLaunch';
const MAX_METADATA_RETRIES = 8;

export interface EcsJobLauncherOptions {
  client?: ECSClient;
  cluster?: string;
  taskDefinition?: string;
  gpuTaskDefinition?: string;
  gpuCapacityProvider?: string;
  containerName?: string;
  subnets?: string[];
  securityGroups?: string[];
}

/**
 * Starts one Fargate task per clone part. A launch gate is written to the job
 * before the first RunTask; workers wait for the API to publish every task ARN
 * and flip the gate to ready. If a later RunTask fails, already-started tasks
 * see the aborted gate and exit before claiming any work.
 */
@Injectable()
export class EcsJobLauncher implements VoiceJobLauncher {
  private readonly logger = new Logger(EcsJobLauncher.name);
  private readonly client: ECSClient;
  private readonly cluster: string;
  private readonly taskDefinition: string;
  private readonly gpuTaskDefinition?: string;
  private readonly gpuCapacityProvider?: string;
  private readonly containerName: string;
  private readonly subnets: string[];
  private readonly securityGroups: string[];
  private warmGpuCapacityCached = false;
  private warmGpuCapacityExpiresAt = 0;
  private warmGpuCapacityCheck?: Promise<boolean>;

  constructor(
    private readonly store: JobStore,
    options: EcsJobLauncherOptions = {},
  ) {
    this.client =
      options.client ??
      new ECSClient({
        region: process.env['AWS_REGION'] ?? 'us-west-2',
      });
    this.cluster = (
      options.cluster ?? process.env['ECS_CLUSTER'] ?? ''
    ).trim();
    this.taskDefinition = (
      options.taskDefinition ??
      process.env['VOICE_CLONE_ECS_TASK_DEFINITION'] ??
      ''
    ).trim();
    this.gpuTaskDefinition = (
      options.gpuTaskDefinition ??
      process.env['VOICE_CLONE_ECS_GPU_TASK_DEFINITION'] ??
      ''
    ).trim() || undefined;
    this.gpuCapacityProvider = (
      options.gpuCapacityProvider ??
      process.env['ECS_GPU_CAPACITY_PROVIDER'] ??
      ''
    ).trim() || undefined;
    this.containerName = (
      options.containerName ??
      process.env['VOICE_CLONE_ECS_CONTAINER_NAME'] ??
      'voice-inference'
    ).trim();
    this.subnets =
      options.subnets ?? splitCsv(process.env['ECS_SUBNETS'] ?? '');
    this.securityGroups =
      options.securityGroups ?? splitCsv(process.env['ECS_SECURITY_GROUPS'] ?? '');
  }

  async launch(jobId: string, options: LaunchOptions = {}): Promise<void> {
    const job = await this.store.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);

    const backend = options.backend ?? job.backend ?? 'cpu';
    const taskDefinition =
      backend === 'gpu' ? this.gpuTaskDefinition : this.taskDefinition;
    if (!this.cluster || !taskDefinition || this.subnets.length === 0) {
      throw new Error(
        'ECS launcher is not configured (ECS_CLUSTER, VOICE_CLONE_ECS_TASK_DEFINITION, ECS_SUBNETS)',
      );
    }
    if (this.securityGroups.length === 0) {
      throw new Error('ECS launcher is not configured (ECS_SECURITY_GROUPS)');
    }
    if (backend === 'gpu' && !this.gpuTaskDefinition) {
      throw new Error(
        'GPU job requires VOICE_CLONE_ECS_GPU_TASK_DEFINITION from the GPU task configuration (#73)',
      );
    }
    if (backend === 'gpu' && !this.gpuCapacityProvider) {
      throw new Error('GPU job requires ECS_GPU_CAPACITY_PROVIDER (#73)');
    }

    const launchId = randomUUID();
    const taskCount = Math.max(1, Math.min(16, Math.floor(options.taskCount ?? 1)));
    const taskArns: Record<string, string> = {};

    await this.writeLaunchState(jobId, launchId, 'launching', taskArns);
    try {
      for (let partIndex = 0; partIndex < taskCount; partIndex += 1) {
        const command = new RunTaskCommand(this.runTaskInput({
          jobId,
          launchId,
          partIndex,
          taskDefinition,
          backend,
        }));
        const response = await this.client.send(command);
        const failures = response.failures ?? [];
        const taskArn = response.tasks?.[0]?.taskArn;
        if (failures.length > 0 || !taskArn) {
          const failure = failures[0];
          throw new Error(
            failure
              ? `RunTask failed: ${failure.reason ?? failure.arn ?? failure.detail ?? 'unknown reason'}`
              : 'RunTask returned no task ARN',
          );
        }

        taskArns[String(partIndex)] = taskArn;
        await this.writeLaunchState(jobId, launchId, 'launching', taskArns);
      }

      await this.writeLaunchState(jobId, launchId, 'ready', taskArns);
      this.logger.log(
        `Started ${taskCount} ECS clone task(s) for job ${jobId}`,
      );
    } catch (error) {
      // Mark aborted before stopping. Tasks that are still booting also see the
      // aborted state and return without claiming the job.
      await this.writeLaunchState(jobId, launchId, 'aborted', taskArns).catch(
        () => undefined,
      );
      await this.stopTaskArns(Object.values(taskArns)).catch((stopError) => {
        this.logger.error(
          `Could not stop partially launched tasks for ${jobId}: ${errorMessage(stopError)}`,
        );
      });
      throw error;
    }
  }

  async stopTasks(job: VoiceJob): Promise<void> {
    const metadata = job.metadata;
    const launch = metadata?.[LAUNCH_METADATA_KEY];
    if (!isRecord(launch) || !isRecord(launch['taskArns'])) return;
    const taskArns = Object.values(launch['taskArns']).filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (taskArns.length === 0) return;
    await this.stopTaskArns(taskArns);
  }

  async hasWarmGpuCapacity(): Promise<boolean> {
    if (!this.cluster || !this.gpuTaskDefinition || !this.gpuCapacityProvider) return false;
    if (Date.now() < this.warmGpuCapacityExpiresAt) return this.warmGpuCapacityCached;
    if (this.warmGpuCapacityCheck) return this.warmGpuCapacityCheck;

    this.warmGpuCapacityCheck = this.readWarmGpuCapacity();
    try {
      const available = await this.warmGpuCapacityCheck;
      this.warmGpuCapacityCached = available;
      this.warmGpuCapacityExpiresAt = Date.now() + 5_000;
      return available;
    } finally {
      this.warmGpuCapacityCheck = undefined;
    }
  }

  private async readWarmGpuCapacity(): Promise<boolean> {
    const containerInstances: string[] = [];
    let nextToken: string | undefined;
    do {
      const response = await this.client.send(
        new ListContainerInstancesCommand({
          cluster: this.cluster,
          status: 'ACTIVE',
          nextToken,
        }),
      );
      containerInstances.push(...(response.containerInstanceArns ?? []));
      nextToken = response.nextToken;
    } while (nextToken);
    for (let offset = 0; offset < containerInstances.length; offset += 100) {
      const response = await this.client.send(
        new DescribeContainerInstancesCommand({
          cluster: this.cluster,
          containerInstances: containerInstances.slice(offset, offset + 100),
        }),
      );
      if (
        (response.containerInstances ?? []).some((instance) =>
          (instance.remainingResources ?? []).some(
            (resource) =>
              resource.name === 'GPU' &&
              (resource.stringSetValue?.length ?? resource.integerValue ?? 0) > 0,
          ),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  async gpuTaskState(
    job: VoiceJob,
  ): Promise<'pending' | 'running' | 'stopped' | 'unknown' | 'unavailable'> {
    const launch = job.metadata?.[LAUNCH_METADATA_KEY];
    if (!isRecord(launch) || !isRecord(launch['taskArns'])) return 'unknown';
    const taskArns = Object.values(launch['taskArns']).filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (taskArns.length === 0) return 'unknown';
    try {
      const response = await this.client.send(
        new DescribeTasksCommand({ cluster: this.cluster, tasks: taskArns }),
      );
      if ((response.failures ?? []).length > 0) return 'stopped';
      const tasks = response.tasks ?? [];
      if (tasks.length === 0) return 'stopped';
      if (tasks.some((task) => task.lastStatus === 'RUNNING')) return 'running';
      if (tasks.every((task) => task.lastStatus === 'STOPPED')) return 'stopped';
      if (
        tasks.some(
          (task) =>
            task.lastStatus === 'PENDING' ||
            task.lastStatus === 'PROVISIONING' ||
            task.lastStatus === 'ACTIVATING',
        )
      ) {
        return 'pending';
      }
      return 'unknown';
    } catch (error) {
      this.logger.warn(
        `Could not inspect pending GPU task for ${job.id}: ${errorMessage(error)}`,
      );
      return 'unavailable';
    }
  }

  private runTaskInput(input: {
    jobId: string;
    launchId: string;
    partIndex: number;
    taskDefinition: string;
    backend: 'cpu' | 'gpu';
  }): RunTaskCommandInput {
    return {
      cluster: this.cluster,
      taskDefinition: input.taskDefinition,
      count: 1,
      ...(input.backend === 'gpu'
        ? {
            capacityProviderStrategy: [
              { capacityProvider: this.gpuCapacityProvider ?? '', weight: 1 },
            ],
          }
        : { launchType: 'FARGATE' as const, platformVersion: 'LATEST' }),
      startedBy: input.launchId,
      ...(input.backend === 'cpu'
        ? {
            networkConfiguration: {
              awsvpcConfiguration: {
                subnets: this.subnets,
                securityGroups: this.securityGroups,
                assignPublicIp: 'ENABLED' as const,
              },
            },
          }
        : {}),
      overrides: {
        containerOverrides: [
          {
            name: this.containerName,
            environment: [
              { name: 'JOB_ID', value: input.jobId },
              { name: 'PART_INDEX', value: String(input.partIndex) },
              { name: 'VOICE_JOB_EXECUTION_NAME', value: input.launchId },
              { name: 'ECS_LAUNCH_GATE', value: 'true' },
              { name: 'ECS_LAUNCH_ID', value: input.launchId },
              ...(input.backend === 'gpu'
                ? [{ name: 'VOICE_DEVICE', value: 'cuda' }]
                : []),
            ],
          },
        ],
      },
    };
  }

  private async writeLaunchState(
    jobId: string,
    launchId: string,
    state: 'launching' | 'ready' | 'aborted',
    taskArns: Record<string, string>,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_METADATA_RETRIES; attempt += 1) {
      const current = await this.store.get(jobId);
      if (!current) throw new Error(`Job expired while launching ECS tasks: ${jobId}`);
      if (state !== 'aborted' && current.status !== 'dispatched') {
        throw new Error(
          `Job ${jobId} left dispatched state while ECS tasks were launching`,
        );
      }
      const metadata = {
        ...(current.metadata ?? {}),
        [LAUNCH_METADATA_KEY]: { launchId, state, taskArns: { ...taskArns } },
      };
      const updated = await this.store.update(jobId, { metadata });
      if (updated) return;
      await delay(Math.min(50, 2 ** attempt));
    }
    throw new Error(`Could not persist ECS launch state for job ${jobId}`);
  }

  private async stopTaskArns(taskArns: string[]): Promise<void> {
    if (!this.cluster) throw new Error('ECS_CLUSTER is not configured');
    const results = await Promise.allSettled(
      taskArns.map((task) =>
        this.client.send(
          new StopTaskCommand({
            cluster: this.cluster,
            task,
            reason: 'EchoForge job failed, its lease expired or its launch was aborted',
          }),
        ),
      ),
    );
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failures.length > 0) {
      throw new Error(
        `Could not stop ${failures.length} ECS task(s): ${failures
          .map((failure) => errorMessage(failure.reason))
          .join('; ')}`,
      );
    }
  }
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
