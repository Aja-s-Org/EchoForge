import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobEventsService } from './job-events.service';
import { CloudRunJobLauncher, LocalVoiceJobLauncher } from './job-launcher';
import { GoogleApiClient } from './google-api-client';
import { InMemoryJobStore } from './in-memory-job-store';
import { StorageService } from '../services/storage.service';
import { VoiceInferenceService } from '../services/voice-inference.service';

function fixture() {
  const store = new InMemoryJobStore();
  const storage = {
    downloadFile: vi.fn(async () => Buffer.from('voice sample')),
    generateVoiceResultFileName: vi.fn(
      async (jobId: string) => `voice_results/${jobId}.wav`
    ),
    uploadFile: vi.fn().mockResolvedValue(undefined),
  } as unknown as StorageService;
  const inference = {
    clone: vi.fn().mockResolvedValue({ audio: Buffer.from('wav') }),
  } as unknown as VoiceInferenceService;
  const events = new JobEventsService(store);
  const launcher = new LocalVoiceJobLauncher(store, storage, inference, events);
  return { store, storage, inference, events, launcher };
}

const newJob = {
  voiceSampleFile: 'uploads/1234567890-sample.wav',
  transcription: 'Private request text',
  language: 'de',
  speed: 1.2,
  expressiveness: 0.9,
  pacing: 0.3,
};

describe('CloudRunJobLauncher', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends JOB_ID in the Cloud Run containerOverrides payload', async () => {
    vi.stubEnv('GCP_PROJECT_ID', 'test-project');
    vi.stubEnv('GCP_REGION', 'us-central1');
    vi.stubEnv('VOICE_CLONE_JOB_NAME', 'voice-clone');
    const request = vi.fn().mockResolvedValue({});
    const launcher = new CloudRunJobLauncher({
      request,
    } as unknown as GoogleApiClient);

    await launcher.launch('job-123');

    expect(request).toHaveBeenCalledWith({
      url:
        'https://us-central1-run.googleapis.com/apis/run.googleapis.com/v1/' +
        'namespaces/test-project/jobs/voice-clone:run',
      method: 'POST',
      data: {
        overrides: {
          containerOverrides: [{ env: [{ name: 'JOB_ID', value: 'job-123' }] }],
        },
      },
    });
  });
});

describe('LocalVoiceJobLauncher', () => {
  it('clones in-process and feeds the same event handler', async () => {
    const { store, storage, inference, launcher } = fixture();
    const job = await store.create(newJob);

    await launcher.launch(job.id);

    expect(inference.clone).toHaveBeenCalledWith({
      voiceSample: Buffer.from('voice sample'),
      voiceSampleFileName: '1234567890-sample.wav',
      text: newJob.transcription,
      language: 'de',
      expressiveness: 0.9,
      pacing: 0.3,
    });
    expect(storage.uploadFile).toHaveBeenCalledWith(
      `voice_results/${job.id}.wav`,
      Buffer.from('wav'),
      'audio/wav'
    );
    expect(await store.get(job.id)).toMatchObject({
      status: 'completed',
      progress: { stage: 'completed' },
      lastEventSeq: 4,
      outputFile: `voice_results/${job.id}.wav`,
    });
  });

  it('emits a failed event when inference fails', async () => {
    const { store, inference, launcher } = fixture();
    vi.mocked(inference.clone).mockRejectedValueOnce(
      new Error('inference unavailable')
    );
    const job = await store.create(newJob);

    await launcher.launch(job.id);

    expect(await store.get(job.id)).toMatchObject({
      status: 'failed',
      error: 'inference unavailable',
      lastEventSeq: 3,
    });
  });
});
