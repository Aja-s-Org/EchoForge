import { describe, expect, it, vi } from 'vitest';
import { JobEventsService } from './job-events.service.js';
import { LocalVoiceJobLauncher } from './job-launcher.js';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { StorageService } from '../services/storage.service.js';
import { VoiceInferenceService } from '../services/voice-inference.service.js';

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
    enhance: vi.fn().mockResolvedValue({
      audio: Buffer.from('cleaned sample'),
      inputDurationMs: 8_000,
    }),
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

  it('cleans the original sample before cloning and reports its measured duration (#163)', async () => {
    const { store, inference, launcher } = fixture();
    const job = await store.create({
      ...newJob,
      sampleCleanup: {
        mode: 'denoise',
        durationSeconds: 8,
        creditRate: 0.25,
        creditSeconds: 2,
      },
    });

    await launcher.launch(job.id);

    expect(inference.enhance).toHaveBeenCalledWith({
      audio: Buffer.from('voice sample'),
      audioFileName: '1234567890-sample.wav',
      mode: 'denoise',
      sampleCleanup: true,
    });
    expect(inference.clone).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceSample: Buffer.from('cleaned sample'),
        voiceSampleFileName: 'cleaned-sample.wav',
        text: newJob.transcription,
      }),
    );
    expect(await store.get(job.id)).toMatchObject({
      status: 'completed',
      sampleCleanupDurationMs: 8_000,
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
