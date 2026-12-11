import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { VoiceController } from './voice.controller.js';
import { VoiceService } from '../services/voice.service.js';
import { ErrorHandlerService } from '../services/error-handler.service.js';
import { DatabaseService } from '../services/database.service.js';
import { MetricsService } from '../services/metrics.service.js';
import { StorageService } from '../services/storage.service.js';
import { UploadAndCloneSchema } from './dto/voice-cloning.schemas.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { CreditsService } from '../credits/credits.service.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { VOICE_CONSENT_VERSION } from '../config/voice-consent.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';

/** A request whose guards set `user` (web session) as given. */
function requestFor(user: { webSessionId?: string }): AuthenticatedRequest {
  return { user } as unknown as AuthenticatedRequest;
}

describe('VoiceController', () => {
  let voiceController: VoiceController;
  let voiceService: VoiceService;
  let storageService: StorageService;
  let errorHandler: ErrorHandlerService;
  let credits: CreditsService;
  let database: DatabaseService;

  beforeEach(() => {
    vi.clearAllMocks();
    voiceService = {
      cloneVoice: vi.fn(),
      getJobStatus: vi.fn(),
      getResultDownload: vi.fn(),
      getResultPlayback: vi.fn(),
      getOriginalPlayback: vi.fn(),
    } as any;
    storageService = { uploadFile: vi.fn().mockResolvedValue(undefined) } as unknown as StorageService;

    // The real error handler maps errors to HTTP statuses; its database and
    // metrics services are in-memory.
    const databaseService = new DatabaseService(new InMemoryJobStore());
    database = databaseService;
    errorHandler = new ErrorHandlerService(databaseService, new MetricsService(databaseService));

    credits = {
      summary: vi.fn().mockResolvedValue({ scope: 'service', unlimited: true }),
    } as unknown as CreditsService;
    voiceController = new VoiceController(
      voiceService,
      errorHandler,
      storageService,
      credits,
      new AdminAccessService(databaseService),
    );
  });

  describe('credits and listen-only results (#115)', () => {
    it('asks for the balance of the session, account and IP', async () => {
      const req = {
        ip: '198.51.100.7',
        socket: { remoteAddress: '198.51.100.7' },
        headers: {},
        user: { webSessionId: 'a'.repeat(32), account: { sub: 'sub-a' } },
      } as any;

      await voiceController.getCredits(req);

      expect(credits.summary).toHaveBeenCalledWith({
        webSessionId: 'a'.repeat(32),
        ownerSub: 'sub-a',
        clientIp: '198.51.100.7',
      });
    });

    it('treats an admin as an admin only while the account is not disabled (#117)', async () => {
      const admin = { sub: 'sub-root', username: 'sub-root', groups: ['admin'] };
      const req = {
        ip: '198.51.100.7',
        socket: { remoteAddress: '198.51.100.7' },
        headers: {},
        user: { webSessionId: 'a'.repeat(32), account: admin },
      } as any;
      const body = {
        voiceSampleFile: `uploads/${'a'.repeat(32)}/a.wav`,
        transcription: 'Hello there.',
      } as any;
      vi.mocked(voiceService.cloneVoice).mockResolvedValue({} as any);

      await voiceController.getCredits(req);
      await voiceController.cloneVoice(body, req);
      expect(credits.summary).toHaveBeenLastCalledWith(
        expect.objectContaining({ ownerSub: 'sub-root', admin: true }),
      );
      expect(voiceService.cloneVoice).toHaveBeenLastCalledWith(
        expect.anything(),
        '198.51.100.7',
        'a'.repeat(32),
        'sub-root',
        { admin: true, voiceConsentExempt: 'admin' },
      );

      // A fresh controller, so no cached marker read from above.
      await database.setOwnerDisabled('sub-root', true);
      const fresh = new VoiceController(
        voiceService,
        errorHandler,
        storageService,
        credits,
        new AdminAccessService(database),
      );
      await fresh.getCredits(req);
      expect(vi.mocked(credits.summary).mock.lastCall?.[0]).not.toHaveProperty('admin');
      // A disabled admin is an ordinary user again, so voice consent (#119)
      // is required: without it the clone is refused before the service.
      vi.mocked(voiceService.cloneVoice).mockClear();
      await expect(fresh.cloneVoice(body, req)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'VoiceConsentRequired' }),
      });
      expect(voiceService.cloneVoice).not.toHaveBeenCalled();
      await fresh.cloneVoice(
        { ...body, voiceConsent: { accepted: true, version: VOICE_CONSENT_VERSION } },
        req,
      );
      expect(voiceService.cloneVoice).toHaveBeenLastCalledWith(
        expect.anything(),
        '198.51.100.7',
        'a'.repeat(32),
        'sub-root',
        {
          voiceConsent: expect.objectContaining({
            version: VOICE_CONSENT_VERSION,
            ownerSub: 'sub-root',
          }),
        },
      );
    });

    it('passes the signed-in account to status and download', async () => {
      vi.mocked(voiceService.getJobStatus).mockResolvedValue({} as any);
      vi.mocked(voiceService.getResultDownload).mockResolvedValue({} as any);
      const req = { user: { webSessionId: 'a'.repeat(32), account: { sub: 'sub-a' } } } as any;

      await voiceController.getJobStatus({ jobId: 'f'.repeat(32) }, req);
      await voiceController.downloadResult({ jobId: 'f'.repeat(32) }, req);

      expect(voiceService.getJobStatus).toHaveBeenCalledWith('f'.repeat(32), 'a'.repeat(32), 'sub-a');
      expect(voiceService.getResultDownload).toHaveBeenCalledWith(
        'f'.repeat(32),
        'a'.repeat(32),
        'sub-a',
      );
    });

    it('signs a playback link for the tab', async () => {
      const link = { playbackUrl: 'https://signed.example/p', expiresAt: '2030-01-01T00:00:00Z' };
      vi.mocked(voiceService.getResultPlayback).mockResolvedValue(link);
      const req = { user: { webSessionId: 'a'.repeat(32) } } as any;

      await expect(voiceController.playResult({ jobId: 'f'.repeat(32) }, req)).resolves.toBe(link);
      expect(voiceService.getResultPlayback).toHaveBeenCalledWith('f'.repeat(32), 'a'.repeat(32));
    });

    it('signs an enhancement’s original recording for the tab only (#162)', async () => {
      const link = { playbackUrl: 'https://signed.example/o', expiresAt: '2030-01-01T00:00:00Z' };
      vi.mocked(voiceService.getOriginalPlayback).mockResolvedValue(link);

      await expect(
        voiceController.playOriginal(
          { jobId: 'f'.repeat(32) },
          requestFor({ webSessionId: 'a'.repeat(32) }),
        ),
      ).resolves.toBe(link);
      expect(voiceService.getOriginalPlayback).toHaveBeenCalledWith('f'.repeat(32), 'a'.repeat(32));

      await voiceController.playOriginal({ jobId: 'f'.repeat(32) }, requestFor({}));
      expect(voiceService.getOriginalPlayback).toHaveBeenLastCalledWith('f'.repeat(32));
    });

    it('passes the service’s 404 for another tab’s job straight through', async () => {
      vi.mocked(voiceService.getOriginalPlayback).mockRejectedValue(
        new NotFoundException('Job not found'),
      );
      await expect(
        voiceController.playOriginal(
          { jobId: 'f'.repeat(32) },
          requestFor({ webSessionId: 'b'.repeat(32) }),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('should be defined', () => {
    expect(voiceController).toBeDefined();
  });

  describe('cloneVoice', () => {
    it('should call voiceService.cloneVoice with correct parameters', async () => {
      const mockRequest = {
        voiceSampleFile: 'uploads/1234567890-audio.wav',
        transcription: 'Hello, this is a test.',
        language: 'en',
        speed: 1.0,
      };

      const mockResponse = {
        jobId: 'test-job-id',
        status: 'queued',
        estimatedTime: 30,
      };

      vi.mocked(voiceService.cloneVoice).mockResolvedValue(mockResponse);

      const req = {
        ip: '127.0.0.1',
        connection: { remoteAddress: '127.0.0.1' },
      } as any;

      const result = await voiceController.cloneVoice(mockRequest, req);

      expect(voiceService.cloneVoice).toHaveBeenCalledWith(
        {
          voiceSampleFile: 'uploads/1234567890-audio.wav',
          transcription: 'Hello, this is a test.',
          language: 'en',
          speed: 1.0,
        },
        '127.0.0.1',
        undefined,
        undefined,
        { voiceConsentExempt: 'api-key' },
      );
      expect(result).toEqual(mockResponse);
    });

    it('passes the logged-in owner along with the web session (#118)', async () => {
      vi.mocked(voiceService.cloneVoice).mockResolvedValue({ jobId: 'j', status: 'queued' });
      const body = {
        voiceSampleFile: `uploads/${'a'.repeat(32)}/1-audio.wav`,
        transcription: 'Hello',
        language: 'en',
        speed: 1.0,
        voiceConsent: { accepted: true, version: VOICE_CONSENT_VERSION },
      };
      const base = { ip: '127.0.0.1', headers: {}, connection: { remoteAddress: '127.0.0.1' } };

      await voiceController.cloneVoice(body, {
        ...base,
        user: { id: 'web_a', webSessionId: 'a'.repeat(32), account: { sub: 'sub-ada' } },
      } as any);
      expect(voiceService.cloneVoice).toHaveBeenLastCalledWith(
        expect.anything(),
        '127.0.0.1',
        'a'.repeat(32),
        'sub-ada',
        {
          voiceConsent: expect.objectContaining({
            version: VOICE_CONSENT_VERSION,
            ownerSub: 'sub-ada',
            webSessionId: 'a'.repeat(32),
          }),
        },
      );

      await voiceController.cloneVoice(body, {
        ...base,
        user: { id: 'web_a', webSessionId: 'a'.repeat(32) },
      } as any);
      expect(voiceService.cloneVoice).toHaveBeenLastCalledWith(
        expect.anything(),
        '127.0.0.1',
        'a'.repeat(32),
        undefined,
        { voiceConsent: expect.objectContaining({ webSessionId: 'a'.repeat(32) }) },
      );
    });

    it('does not include request text in error context', async () => {
      const mockRequest = {
        voiceSampleFile: 'uploads/1234567890-audio.wav',
        transcription: 'Hello, this is a test.',
        sampleTranscript: 'Private sample transcript.',
        language: 'en',
        speed: 1.0,
      };
      vi.mocked(voiceService.cloneVoice).mockRejectedValue(new Error('Submission failed'));
      const createHttpException = vi.spyOn(errorHandler, 'createHttpException');

      await expect(
        voiceController.cloneVoice(mockRequest, {
          ip: '127.0.0.1',
          connection: { remoteAddress: '127.0.0.1' },
        } as any),
      ).rejects.toThrow();

      const context = createHttpException.mock.calls[0]?.[1];
      expect(JSON.stringify(context)).not.toContain('Hello, this is a test.');
      expect(JSON.stringify(context)).not.toContain('Private sample transcript.');
      expect(context?.['requestBody']).toEqual({
        voiceSampleFile: 'uploads/1234567890-audio.wav',
        language: 'en',
        speed: 1.0,
      });
      createHttpException.mockRestore();
    });

    it('preserves explicit validation errors instead of remapping them', async () => {
      const error = new UnprocessableEntityException('Voice sample file not found: uploads/missing.wav');
      vi.mocked(voiceService.cloneVoice).mockRejectedValue(error);

      await expect(
        voiceController.cloneVoice(
          { voiceSampleFile: 'uploads/missing.wav', transcription: 'Hello' },
          { ip: '127.0.0.1', connection: { remoteAddress: '127.0.0.1' } } as any,
        ),
      ).rejects.toBe(error);
    });
  });

  describe('getJobStatus', () => {
    it('should call voiceService.getJobStatus with correct jobId', async () => {
      const mockJobId = 'test-job-id';
      const mockStatus = {
        jobId: 'test-job-id',
        status: 'completed',
        createdAt: new Date(),
        completedAt: new Date(),
      };

      vi.mocked(voiceService.getJobStatus).mockResolvedValue(mockStatus);

      const result = await voiceController.getJobStatus({ jobId: mockJobId });

      expect(voiceService.getJobStatus).toHaveBeenCalledWith('test-job-id');
      expect(result).toEqual(mockStatus);
    });

    it('should handle job not found errors', async () => {
      vi.mocked(voiceService.getJobStatus).mockRejectedValue(
        new Error('Job not found: test-job-id'),
      );

      await expect(
        voiceController.getJobStatus({ jobId: 'test-job-id' }),
      ).rejects.toThrow(
        expect.objectContaining({
          status: 404,
        }),
      );
    });
  });

  describe('downloadResult', () => {
    it('returns the signed download instead of streaming the WAV', async () => {
      const mockJobId = 'test-job-id';
      const signed = {
        downloadUrl: 'https://signed.example/test-job-id.wav',
        expiresAt: '2030-01-01T00:00:00.000Z',
      };
      vi.mocked(voiceService.getResultDownload).mockResolvedValue(signed);

      const result = await voiceController.downloadResult({ jobId: mockJobId });

      expect(voiceService.getResultDownload).toHaveBeenCalledWith('test-job-id');
      expect(result).toEqual(signed);
    });

    it('passes a signing failure through as 503 instead of remapping it to 401', async () => {
      const error = new ServiceUnavailableException('Result download is temporarily unavailable');
      vi.mocked(voiceService.getResultDownload).mockRejectedValue(error);

      await expect(
        voiceController.downloadResult({ jobId: 'test-job-id' }),
      ).rejects.toBe(error);
    });

    it('should handle job not completed errors', async () => {
      vi.mocked(voiceService.getResultDownload).mockRejectedValue(
        new Error('Job not completed or no output available: test-job-id'),
      );

      await expect(
        voiceController.downloadResult({ jobId: 'test-job-id' }),
      ).rejects.toThrow(
        expect.objectContaining({
          status: 400,
        }),
      );
    });
  });

  describe('cloneWithUpload', () => {
    const req = { ip: '127.0.0.1', connection: { remoteAddress: '127.0.0.1' } } as any;
    const file = (overrides: Record<string, unknown> = {}) => ({
      fieldname: 'voiceSample',
      originalname: 'my voice.wav',
      mimetype: 'audio/wav',
      size: 4,
      buffer: Buffer.from('RIFF'),
      ...overrides,
    });
    const body = UploadAndCloneSchema.parse({
      transcription: 'Hello',
      sampleTranscript: 'My voice.',
      speed: '1.5',
      expressiveness: '1.2',
      pacing: '0',
    });

    it('stores the uploaded sample and queues a job for it', async () => {
      vi.mocked(voiceService.cloneVoice).mockResolvedValue({ jobId: 'a'.repeat(32), status: 'queued' });

      await voiceController.cloneWithUpload(file(), body, req);

      const [storedKey, data, contentType] = vi.mocked(storageService.uploadFile).mock.calls[0];
      expect(storedKey).toMatch(/^uploads\/\d+-my-voice\.wav$/);
      expect(data).toEqual(Buffer.from('RIFF'));
      expect(contentType).toBe('audio/wav');
      expect(voiceService.cloneVoice).toHaveBeenCalledWith(
        {
          voiceSampleFile: storedKey,
          transcription: 'Hello',
          sampleTranscript: 'My voice.',
          language: 'en',
          speed: 1.5,
          expressiveness: 1.2,
          pacing: 0,
        },
        '127.0.0.1',
        undefined,
        undefined,
        { voiceConsentExempt: 'api-key' },
      );
    });

    it('rejects a missing file', async () => {
      await expect(voiceController.cloneWithUpload(undefined as any, body, req)).rejects.toThrow(
        expect.objectContaining({ status: 400 }),
      );
      expect(storageService.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a file that is not audio', async () => {
      await expect(voiceController.cloneWithUpload(file({ mimetype: 'text/plain' }), body, req)).rejects.toThrow(
        expect.objectContaining({ status: 400 }),
      );
      expect(storageService.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a sample larger than the inference service accepts', async () => {
      await expect(
        voiceController.cloneWithUpload(file({ size: 10 * 1024 * 1024 + 1 }), body, req),
      ).rejects.toThrow(expect.objectContaining({ status: 413 }));
      expect(storageService.uploadFile).not.toHaveBeenCalled();
    });
  });
});