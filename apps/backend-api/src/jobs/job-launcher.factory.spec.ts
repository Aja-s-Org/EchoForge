import { afterEach, describe, expect, it } from 'vitest';
import { CloudRunJobLauncher, LocalVoiceJobLauncher } from './job-launcher';
import { EcsJobLauncher } from './ecs-job-launcher';
import { createVoiceJobLauncher } from './job-launcher.factory';
import { InMemoryJobStore } from './in-memory-job-store';

describe('createVoiceJobLauncher', () => {
  const originalMode = process.env['VOICE_JOB_LAUNCHER'];
  const originalProvider = process.env['CLOUD_PROVIDER'];

  afterEach(() => {
    if (originalMode === undefined) delete process.env['VOICE_JOB_LAUNCHER'];
    else process.env['VOICE_JOB_LAUNCHER'] = originalMode;
    if (originalProvider === undefined) delete process.env['CLOUD_PROVIDER'];
    else process.env['CLOUD_PROVIDER'] = originalProvider;
  });

  function make() {
    return createVoiceJobLauncher(
      new InMemoryJobStore(),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('uses the local launcher by default', () => {
    delete process.env['VOICE_JOB_LAUNCHER'];
    delete process.env['CLOUD_PROVIDER'];
    expect(make()).toBeInstanceOf(LocalVoiceJobLauncher);
  });

  it('selects Cloud Run when configured for GCP', () => {
    process.env['VOICE_JOB_LAUNCHER'] = 'gcp';
    expect(make()).toBeInstanceOf(CloudRunJobLauncher);
  });

  it('selects ECS when configured', () => {
    process.env['VOICE_JOB_LAUNCHER'] = 'ecs';
    expect(make()).toBeInstanceOf(EcsJobLauncher);
  });

  it('defaults to ECS on AWS', () => {
    delete process.env['VOICE_JOB_LAUNCHER'];
    process.env['CLOUD_PROVIDER'] = 'aws';
    expect(make()).toBeInstanceOf(EcsJobLauncher);
  });

  it('rejects unknown modes', () => {
    process.env['VOICE_JOB_LAUNCHER'] = 'nope';
    expect(() => make()).toThrow('Unknown VOICE_JOB_LAUNCHER');
  });
});
