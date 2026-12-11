import { Injectable, Logger } from '@nestjs/common';
import { VoiceJobBackend, VoiceJob } from './job-store.js';
import { JobEvent, JobEventType } from './job-event.js';
import { JobEventHandler } from './job-events.service.js';
import { JobStore } from './job-store.js';
import { StorageService } from '../services/storage.service.js';
import { VoiceInferenceService } from '../services/voice-inference.service.js';
import { enhanceDurationLimitSeconds } from '../config/enhance-estimate.js';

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

/**
 * Local/test launcher. It claims the job through the store, clones through the
 * existing inference HTTP client and sends the same events as the Python
 * worker into the same event handler; no cloud services are involved.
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
      await emit('generating', { current: 1, total: 1 });

      const voiceSample = await this.storage.downloadFile(job.voiceSampleFile);
      if (job.kind === 'enhance') {
        await this.enhance(job, voiceSample, emit);
        return;
      }
      if (!job.transcription) throw new Error('The clone has no text');
      const sample = job.sampleCleanup
        ? await this.inference.enhance({
            audio: voiceSample,
            audioFileName: job.voiceSampleFile.split('/').pop() || 'sample.wav',
            mode: job.sampleCleanup.mode,
            sampleCleanup: true,
          })
        : undefined;
      const result = await this.inference.clone({
        voiceSample: sample?.audio ?? voiceSample,
        voiceSampleFileName: sample
          ? 'cleaned-sample.wav'
          : job.voiceSampleFile.split('/').pop() || 'sample.wav',
        text: job.transcription,
        language: job.language,
        expressiveness: job.expressiveness,
        pacing: job.pacing,
      });

      const outputFile = await this.storage.generateVoiceResultFileName(jobId);
      await emit('uploading');
      await this.storage.uploadFile(outputFile, result.audio, 'audio/wav');
      await emit('completed', {
        outputFile,
        ...(sample?.inputDurationMs !== undefined
          ? { sampleCleanupDurationMs: Math.round(sample.inputDurationMs) }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Local voice clone failed for job ${jobId}: ${message}`
      );
      await emit('failed', { error: message });
    }
  }

  /** An enhancement job (#162), through the app's POST /v1/enhance. */
  private async enhance(
    job: VoiceJob,
    audio: Buffer,
    emit: (type: JobEventType, extra?: Partial<JobEvent>) => Promise<void>,
  ): Promise<void> {
    const settings = job.enhancement;
    if (!settings) throw new Error('The enhancement job has no settings');
    const result = await this.inference.enhance({
      audio,
      audioFileName: job.voiceSampleFile.split('/').pop() || 'recording.wav',
      mode: settings.mode,
      sampleRate: settings.sampleRate,
      maxDurationSeconds: enhanceDurationLimitSeconds(settings.durationSeconds),
    });
    const outputFile = await this.storage.generateVoiceResultFileName(job.id);
    await emit('uploading');
    await this.storage.uploadFile(outputFile, result.audio, 'audio/wav');
    // Credits settle to the length of the recording, as on AWS.
    await emit('completed', {
      outputFile,
      ...(result.inputDurationMs !== undefined
        ? { durationMs: Math.round(result.inputDurationMs) }
        : {}),
    });
  }
}
