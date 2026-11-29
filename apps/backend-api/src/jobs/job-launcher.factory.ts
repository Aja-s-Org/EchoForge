import { GoogleApiClient } from './google-api-client';
import { JobEventHandler } from './job-events.service';
import { CloudRunJobLauncher, LocalVoiceJobLauncher, VoiceJobLauncher } from './job-launcher';
import { JobStore } from './job-store';
import { StorageService } from '../services/storage.service';
import { VoiceInferenceService } from '../services/voice-inference.service';

export function createVoiceJobLauncher(
  store: JobStore,
  storage: StorageService,
  inference: VoiceInferenceService,
  events: JobEventHandler,
  googleApi: GoogleApiClient
): VoiceJobLauncher {
  const configured = process.env['VOICE_JOB_LAUNCHER']?.trim();
  const mode =
    configured || (process.env['CLOUD_PROVIDER'] === 'gcp' ? 'gcp' : 'local');

  if (mode === 'gcp') return new CloudRunJobLauncher(googleApi);
  if (mode === 'local') return new LocalVoiceJobLauncher(store, storage, inference, events);
  throw new Error(`Unknown VOICE_JOB_LAUNCHER: ${mode}`);
}
