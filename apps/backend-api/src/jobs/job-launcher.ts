import { Injectable, Logger } from '@nestjs/common';
import { VoiceJobBackend, VoiceJob } from './job-store';
import { GoogleApiClient } from './google-api-client';
import { JobEvent, JobEventType } from './job-event';
import { JobEventHandler } from './job-events.service';
import { JobStore } from './job-store';
import { StorageService } from '../services/storage.service';
import { VoiceInferenceService } from '../services/voice-inference.service';

export interface LaunchOptions {
  /** Tasks to start: one per part of a split clone (#52). Default 1. */
  taskCount?: number;
  backend?: VoiceJobBackend;
}

export interface VoiceJobLauncher {
  launch(jobId: string, options?: LaunchOptions): Promise<void>;
  /** Stop provider tasks recorded on a stale/expired job, when supported. */
  stopTasks?(job: VoiceJob): Promise<void>;
  /** True when a previously provisioned GPU has an unallocated ECS GPU resource. */
  hasWarmGpuCapacity?(): Promise<boolean>;
  /** State of a dispatched GPU task that has not claimed its job yet. */
  gpuTaskState?(
    job: VoiceJob,
  ): Promise<'pending' | 'running' | 'stopped' | 'unknown' | 'unavailable'>;
}

export const VOICE_JOB_LAUNCHER = Symbol('VOICE_JOB_LAUNCHER');

@Injectable()
export class CloudRunJobLauncher implements VoiceJobLauncher {
  private readonly logger = new Logger(CloudRunJobLauncher.name);

  constructor(private readonly api: GoogleApiClient) {}

  async launch(jobId: string, options: LaunchOptions = {}): Promise<void> {
    const project = this.project;
    const region = this.region;
    const job = this.jobName;
    if (!project || !region || !job) {
      throw new Error(
        'Voice launcher is not configured (GCP_PROJECT_ID / GCP_REGION / VOICE_CLONE_JOB_NAME)'
      );
    }

    const url =
      `https://${encodeURIComponent(region)}-run.googleapis.com/apis/run.googleapis.com/v1/` +
      `namespaces/${encodeURIComponent(project)}/jobs/${encodeURIComponent(job)}:run`;

    // A split clone runs one task per part in the same execution; each task
    // reads CLOUD_RUN_TASK_INDEX to pick its part.
    const taskCount = options.taskCount && options.taskCount > 1 ? options.taskCount : undefined;
    await this.api.request({
      url,
      method: 'POST',
      data: {
        overrides: {
          containerOverrides: [{ env: [{ name: 'JOB_ID', value: jobId }] }],
          ...(taskCount ? { taskCount } : {}),
        },
      },
    });
    this.logger.log(
      `Started voice clone job ${jobId}${taskCount ? ` with ${taskCount} tasks` : ''}`
    );
  }

  private get project(): string | undefined {
    return (
      process.env['GCP_PROJECT_ID']?.trim() ||
      process.env['GOOGLE_CLOUD_PROJECT']?.trim() ||
      undefined
    );
  }

  private get region(): string | undefined {
    return process.env['GCP_REGION']?.trim() || undefined;
  }

  private get jobName(): string | undefined {
    return process.env['VOICE_CLONE_JOB_NAME']?.trim() || undefined;
  }
}

/**
 * Local/test launcher. It claims the job through the store, clones through the
 * existing inference HTTP client and sends the same events as the Python
 * worker into the same event handler; no GCP services are involved.
 */
@Injectable()
export class LocalVoiceJobLauncher implements VoiceJobLauncher {
  private readonly logger = new Logger(LocalVoiceJobLauncher.name);

  constructor(
    private readonly store: JobStore,
    private readonly storage: StorageService,
    private readonly inference: VoiceInferenceService,
    private readonly events: JobEventHandler
  ) {}

  async launch(jobId: string): Promise<void> {
    const job = await this.store.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);

    const executionName = `local-${jobId}`;
    if (!(await this.store.claim(jobId, executionName))) {
      this.logger.debug(
        `Job ${jobId} is already claimed; local launcher is a no-op`
      );
      return;
    }

    let seq = 0;
    const emit = async (type: JobEventType, extra: Partial<JobEvent> = {}) => {
      seq += 1;
      await this.events.handle({
        jobId,
        executionName,
        seq,
        type,
        at: new Date().toISOString(),
        ...extra,
      });
    };

    try {
      await emit('running');
      await emit('transcribing');
      await emit('generating', { current: 1, total: 1 });

      const voiceSample = await this.storage.downloadFile(job.voiceSampleFile);
      const result = await this.inference.clone({
        voiceSample,
        voiceSampleFileName:
          job.voiceSampleFile.split('/').pop() || 'sample.wav',
        text: job.transcription,
        sampleTranscript: job.sampleTranscript,
        speed: job.speed,
      });

      const outputFile = await this.storage.generateVoiceResultFileName(jobId);
      await emit('uploading');
      await this.storage.uploadFile(outputFile, result.audio, 'audio/wav');
      await emit('completed', { outputFile });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Local voice clone failed for job ${jobId}: ${message}`
      );
      await emit('failed', { error: message });
    }
  }
}
