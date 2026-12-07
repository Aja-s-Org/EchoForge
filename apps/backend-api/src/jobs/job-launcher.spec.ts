import { describe, expect, it, vi } from 'vitest';
import { JobEventsService } from './job-events.service';
import { LocalVoiceJobLauncher } from './job-launcher';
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
