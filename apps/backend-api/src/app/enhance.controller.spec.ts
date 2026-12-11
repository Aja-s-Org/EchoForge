import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { EnhanceController } from './enhance.controller.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import { EnhanceEstimateSchema, EnhanceVoiceSchema } from './dto/voice-enhance.schemas.js';
import type { VoiceService } from '../services/voice.service.js';
import type { ErrorHandlerService } from '../services/error-handler.service.js';
import type { AdminAccessService } from '../auth/admin-access.service.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';

const SID = 'a'.repeat(32);

function setup(admin = false) {
  const voiceService = {
    enhanceVoice: vi.fn(async () => ({
      jobId: 'f'.repeat(32),
      status: 'queued',
      estimatedTime: 95,
      creditSeconds: 62,
    })),
  };
  const adminAccess = { isActiveAdmin: vi.fn(async () => admin) };
  const controller = new EnhanceController(
    voiceService as unknown as VoiceService,
    { createHttpException: vi.fn((error: unknown) => error) } as unknown as ErrorHandlerService,
    adminAccess as unknown as AdminAccessService,
  );
  return { controller, voiceService, adminAccess };
}

function request(user: AuthenticatedRequest['user']): AuthenticatedRequest {
  return { user, headers: {}, ip: '203.0.113.9', socket: {} } as unknown as AuthenticatedRequest;
}

describe('EnhanceController (#162)', () => {
  const body = new ZodValidationPipe(EnhanceVoiceSchema).transform(
    { audioFile: `uploads/${SID}/1-noisy.wav`, durationSeconds: 61.5 },
    { type: 'body' },
  );

  it('fills in the defaults: denoise, 48 kHz WAV', () => {
    expect(body).toEqual({
      audioFile: `uploads/${SID}/1-noisy.wav`,
      mode: 'denoise',
      durationSeconds: 61.5,
      sampleRate: 48000,
      outputFormat: 'wav',
    });
  });

  it('accepts only the modes, rates and formats that exist', () => {
    const pipe = new ZodValidationPipe(EnhanceVoiceSchema);
    for (const bad of [
      { mode: 'not_a_mode' },
      { sampleRate: 8000 },
      { outputFormat: 'mp3' },
      { durationSeconds: 0 },
      { durationSeconds: -1 },
      { audioFile: '../etc/passwd' },
    ]) {
      expect(() =>
        pipe.transform(
          { audioFile: `uploads/${SID}/1-noisy.wav`, durationSeconds: 61.5, ...bad },
          { type: 'body' },
        ),
      ).toThrow(BadRequestException);
    }
  });

  it('passes a web session, its owner and the admin flag to the service', async () => {
    const { controller, voiceService } = setup(true);
    const account = { sub: 'sub-root' } as never;
    await controller.enhance(body, request({ webSessionId: SID, account } as never));
    expect(voiceService.enhanceVoice).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'denoise', durationSeconds: 61.5 }),
      expect.anything(),
      SID,
      'sub-root',
      { admin: true },
    );
  });

  it('treats a caller without a web session as an API-key client', async () => {
    const { controller, voiceService, adminAccess } = setup();
    await controller.enhance(body, request(undefined));
    expect(voiceService.enhanceVoice.mock.calls[0]).toHaveLength(2);
    expect(adminAccess.isActiveAdmin).not.toHaveBeenCalled();
  });

  it('accepts restore mode and delegates it to the service', async () => {
    const { controller, voiceService } = setup();
    const restoreBody = { ...body, mode: 'restore' as const };
    await controller.enhance(restoreBody, request(undefined));
    expect(voiceService.enhanceVoice).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'restore', durationSeconds: 61.5 }),
      expect.anything(),
    );
  });

  it('estimates from the query string', () => {
    const { controller } = setup();
    const query = new ZodValidationPipe(EnhanceEstimateSchema).transform(
      { durationSeconds: '600' },
      { type: 'query' },
    );
    expect(controller.estimate(query)).toMatchObject({
      mode: 'denoise',
      durationSeconds: 600,
      backend: 'cpu',
    });
  });
});
