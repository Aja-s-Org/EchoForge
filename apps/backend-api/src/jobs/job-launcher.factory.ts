import { JobEventHandler } from './job-events.service';
import { EcsJobLauncher } from './ecs-job-launcher';
import { LocalVoiceJobLauncher, VoiceJobLauncher } from './job-launcher';
import { JobStore } from './job-store';
import { StorageService } from '../services/storage.service';
import { VoiceInferenceService } from '../services/voice-inference.service';

export function createVoiceJobLauncher(
  store: JobStore,
  storage: StorageService,
  inference: VoiceInferenceService,
  events: JobEventHandler
): VoiceJobLauncher {
  const configured = process.env['VOICE_JOB_LAUNCHER']?.trim();
  const mode =
    configured ||
    (process.env['CLOUD_PROVIDER'] === 'aws' ? 'ecs' : 'local');

  if (mode === 'ecs') return new EcsJobLauncher(store);
  if (mode === 'local') return new LocalVoiceJobLauncher(store, storage, inference, events);
  throw new Error(`Unknown VOICE_JOB_LAUNCHER: ${mode}`);
}
