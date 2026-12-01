import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StorageService } from './storage.service';

// Mock AWS SDK
vi.mock('@aws-sdk/client-s3', () => {
  const HeadObjectCommand = vi.fn();
  const GetObjectCommand = vi.fn();
  const PutObjectCommand = vi.fn();
  const DeleteObjectCommand = vi.fn();
  const send = vi.fn();
  const S3Client = vi.fn(() => ({ send }));
  return { HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, S3Client };
});

// Mock GCP Storage
vi.mock('@google-cloud/storage', () => {
  const exists = vi.fn();
  const getMetadata = vi.fn();
  const file = vi.fn(() => ({ exists, getMetadata }));
  const bucket = vi.fn(() => ({ file }));
  const Storage = vi.fn(() => ({ bucket }));
  return { Storage };
});

// Mock storage-utils
vi.mock('@echoforge/storage-utils', () => ({
  getPresignedUpload: vi.fn(),
  getPresignedDownload: vi.fn(),
}));

import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { Storage } from '@google-cloud/storage';
import { getPresignedDownload, getPresignedUpload } from '@echoforge/storage-utils';

describe('StorageService', () => {
  let service: StorageService;
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    service = new StorageService();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe('getUploadUrl', () => {
    beforeEach(() => {
      vi.mocked(getPresignedUpload).mockImplementation(
        async (_provider, _bucket, _key, expiresAt) =>
          ({
            uploadUrl: 'https://presigned.url/upload',
            method: 'PUT',
            uploadHeaders: {
              'Content-Type': 'audio/wav',
              'x-goog-content-length-range': '1,52428800',
            },
            expiresAt: expiresAt instanceof Date ? expiresAt : new Date(expiresAt),
          }) as any
      );
    });

    it('should return the signed upload URL, key, headers and expiry', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const result = await service.getUploadUrl('audio.wav', 'audio/wav');

      expect(result.uploadUrl).toBe('https://presigned.url/upload');
      expect(result.fileName).toBe(`uploads/${now}-audio.wav`);
      expect(result.method).toBe('PUT');
      expect(result.uploadHeaders).toEqual({
        'Content-Type': 'audio/wav',
        'x-goog-content-length-range': '1,52428800',
      });
      expect(result.expiresAt).toBe(new Date(now + 300_000).toISOString());
      expect(getPresignedUpload).toHaveBeenCalledWith(
        'aws',
        'echoforge-samples',
        `uploads/${now}-audio.wav`,
        now + 300_000,
        'audio/wav',
        50 * 1024 * 1024
      );
    });

    it('namespaces web-session uploads under the tab sid (#58)', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const sid = 'a'.repeat(32);

      const result = await service.getUploadUrl('audio.wav', 'audio/wav', sid);

      expect(result.fileName).toBe(`uploads/${sid}/${now}-audio.wav`);
      expect(getPresignedUpload).toHaveBeenCalledWith(
        'aws',
        'echoforge-samples',
        `uploads/${sid}/${now}-audio.wav`,
        now + 300_000,
        'audio/wav',
        50 * 1024 * 1024
      );
    });

    it('should use AWS provider by default', async () => {
      await service.getUploadUrl('sample.wav', 'audio/wav');

      expect(getPresignedUpload).toHaveBeenCalledWith(
        'aws',
        expect.any(String),
        expect.any(String),
        expect.any(Number),
        'audio/wav',
        expect.any(Number)
      );
    });

    it('should use GCP provider when CLOUD_PROVIDER is gcp', async () => {
      process.env['CLOUD_PROVIDER'] = 'gcp';
      service = new StorageService();

      await service.getUploadUrl('sample.wav', 'audio/wav');

      expect(getPresignedUpload).toHaveBeenCalledWith(
        'gcp',
        expect.any(String),
        expect.any(String),
        expect.any(Number),
        'audio/wav',
        expect.any(Number)
      );
    });

    it('should use the configured VOICE_SAMPLE_MAX_BYTES', async () => {
      process.env['VOICE_SAMPLE_MAX_BYTES'] = '1024';
      service = new StorageService();

      await service.getUploadUrl('sample.wav', 'audio/wav');

      expect(getPresignedUpload).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Number),
        'audio/wav',
        1024
      );
    });

    it('should use custom bucket when ECHOFORGE_SAMPLES_BUCKET is set', async () => {
      process.env['ECHOFORGE_SAMPLES_BUCKET'] = 'custom-bucket';
      service = new StorageService();

      await service.getUploadUrl('sample.wav', 'audio/wav');

      expect(getPresignedUpload).toHaveBeenCalledWith(
        expect.any(String),
        'custom-bucket',
        expect.any(String),
        expect.any(Number),
        'audio/wav',
        expect.any(Number)
      );
    });

    it('should propagate errors from getPresignedUpload', async () => {
      vi.mocked(getPresignedUpload).mockRejectedValue(
        new Error('Cloud provider error')
      );

      await expect(
        service.getUploadUrl('sample.wav', 'audio/wav')
      ).rejects.toThrow('Cloud provider error');
    });
  });

  describe('getDownloadUrl', () => {
    it('signs a 15-minute download with an attachment filename', async () => {
      const now = 1234567890000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      vi.mocked(getPresignedDownload).mockImplementation(
        async (_provider, _bucket, _key, expiresAt, disposition) =>
          ({
            downloadUrl: 'https://presigned.url/download',
            expiresAt: expiresAt instanceof Date ? expiresAt : new Date(expiresAt),
            disposition,
          }) as any
      );

      const result = await service.getDownloadUrl(
        'voice_results/abc.wav',
        'abc',
      );

      expect(result).toEqual({
        downloadUrl: 'https://presigned.url/download',
        expiresAt: new Date(now + 900_000).toISOString(),
      });
      expect(getPresignedDownload).toHaveBeenCalledWith(
        'aws',
        'echoforge-samples',
        'voice_results/abc.wav',
        now + 900_000,
        'attachment; filename="abc.wav"'
      );
      expect(vi.mocked(getPresignedDownload).mock.calls[0]?.[4]).toContain('abc.wav');
    });

    it('propagates signing errors', async () => {
      vi.mocked(getPresignedDownload).mockRejectedValue(new Error('Signing failed'));

      await expect(service.getDownloadUrl('voice_results/abc.wav', 'abc')).rejects.toThrow(
        'Signing failed',
      );
    });
  });

  describe('fileExists - AWS', () => {
    let mockSend: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      process.env['CLOUD_PROVIDER'] = 'aws';
      process.env['AWS_REGION'] = 'us-west-2';
      service = new StorageService();
      mockSend = vi.fn();
      vi.mocked(S3Client).mockImplementation(() => ({ send: mockSend }) as any);
    });

    it('should return true when file exists', async () => {
      mockSend.mockResolvedValue({});

      const result = await service.fileExists('uploads/1234567890-audio.wav');

      expect(result).toBe(true);
      expect(S3Client).toHaveBeenCalledWith({ region: 'us-west-2' });
      expect(HeadObjectCommand).toHaveBeenCalledWith({
        Bucket: 'echoforge-samples',
        Key: 'uploads/1234567890-audio.wav',
      });
    });

    it('should return false when file does not exist (NotFound)', async () => {
      mockSend.mockRejectedValue({ name: 'NotFound' });

      const result = await service.fileExists('uploads/nonexistent.wav');

      expect(result).toBe(false);
    });

    it('should return false when file does not exist (NoSuchKey)', async () => {
      mockSend.mockRejectedValue({ name: 'NoSuchKey' });

      const result = await service.fileExists('uploads/missing.wav');

      expect(result).toBe(false);
    });

    it('should throw error for other AWS errors', async () => {
      mockSend.mockRejectedValue({
        name: 'AccessDenied',
        message: 'Access denied',
      });

      await expect(
        service.fileExists('uploads/file.wav')
      ).rejects.toMatchObject({
        name: 'AccessDenied',
      });
    });

    it('should use default region if AWS_REGION not set', async () => {
      delete process.env['AWS_REGION'];
      service = new StorageService();
      mockSend.mockResolvedValue({});

      await service.fileExists('uploads/file.wav');

      expect(S3Client).toHaveBeenCalledWith({ region: 'us-east-1' });
    });

    it('should use custom bucket when configured', async () => {
      process.env['ECHOFORGE_SAMPLES_BUCKET'] = 'my-custom-bucket';
      service = new StorageService();
      mockSend.mockResolvedValue({});

      await service.fileExists('uploads/file.wav');

      expect(HeadObjectCommand).toHaveBeenCalledWith({
        Bucket: 'my-custom-bucket',
        Key: 'uploads/file.wav',
      });
    });
  });

  describe('fileExists - GCP', () => {
    let mockExists: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      process.env['CLOUD_PROVIDER'] = 'gcp';
      service = new StorageService();
      mockExists = vi.fn();
      vi.mocked(Storage).mockImplementation(
        () =>
          ({
            bucket: vi.fn(() => ({
              file: vi.fn(() => ({
                exists: mockExists,
              })),
            })),
          }) as any
      );
    });

    it('should return true when file exists', async () => {
      mockExists.mockResolvedValue([true]);

      const result = await service.fileExists('uploads/1234567890-audio.wav');

      expect(result).toBe(true);
      expect(Storage).toHaveBeenCalled();
    });

    it('should return false when file does not exist', async () => {
      mockExists.mockResolvedValue([false]);

      const result = await service.fileExists('uploads/nonexistent.wav');

      expect(result).toBe(false);
    });

    it('should use configured bucket', async () => {
      process.env['ECHOFORGE_SAMPLES_BUCKET'] = 'gcp-bucket';
      service = new StorageService();
      const bucketMock = vi.fn(() => ({
        file: vi.fn(() => ({ exists: mockExists })),
      }));
      vi.mocked(Storage).mockImplementation(
        () => ({ bucket: bucketMock }) as any
      );
      mockExists.mockResolvedValue([true]);

      await service.fileExists('uploads/file.wav');

      expect(bucketMock).toHaveBeenCalledWith('gcp-bucket');
    });

    it('should propagate GCP errors', async () => {
      mockExists.mockRejectedValue(new Error('GCP permission error'));

      await expect(service.fileExists('uploads/file.wav')).rejects.toThrow(
        'GCP permission error'
      );
    });
  });

  describe('getObjectMetadata', () => {
    it('reads size and content type from S3', async () => {
      process.env['CLOUD_PROVIDER'] = 'aws';
      service = new StorageService();
      const send = vi.fn().mockResolvedValue({
        ContentLength: 1234,
        ContentType: 'audio/wav',
      });
      vi.mocked(S3Client).mockImplementation(() => ({ send }) as any);

      const result = await service.getObjectMetadata('uploads/sample.wav');

      expect(result).toEqual({ size: 1234, contentType: 'audio/wav' });
      expect(HeadObjectCommand).toHaveBeenCalledWith({
        Bucket: 'echoforge-samples',
        Key: 'uploads/sample.wav',
      });
    });

    it('returns undefined when the S3 object is missing', async () => {
      process.env['CLOUD_PROVIDER'] = 'aws';
      service = new StorageService();
      vi.mocked(S3Client).mockImplementation(
        () => ({ send: vi.fn().mockRejectedValue({ name: 'NotFound' }) }) as any
      );

      await expect(service.getObjectMetadata('uploads/missing.wav')).resolves.toBeUndefined();
    });

    it('reads size and content type from GCS', async () => {
      process.env['CLOUD_PROVIDER'] = 'gcp';
      service = new StorageService();
      const getMetadata = vi.fn().mockResolvedValue([{ size: '2048', contentType: 'audio/ogg' }]);
      const bucketMock = vi.fn(() => ({ file: vi.fn(() => ({ getMetadata })) }));
      vi.mocked(Storage).mockImplementation(() => ({ bucket: bucketMock }) as any);

      const result = await service.getObjectMetadata('uploads/sample.ogg');

      expect(result).toEqual({ size: 2048, contentType: 'audio/ogg' });
      expect(bucketMock).toHaveBeenCalledWith('echoforge-samples');
    });

    it('returns undefined when the GCS object is missing', async () => {
      process.env['CLOUD_PROVIDER'] = 'gcp';
      service = new StorageService();
      vi.mocked(Storage).mockImplementation(
        () =>
          ({
            bucket: vi.fn(() => ({
              file: vi.fn(() => ({
                getMetadata: vi.fn().mockRejectedValue({ code: 404 }),
              })),
            })),
          }) as any
      );

      await expect(service.getObjectMetadata('uploads/missing.wav')).resolves.toBeUndefined();
    });
  });

  describe('Edge cases', () => {
    it('should handle concurrent getUploadUrl calls with different timestamps', async () => {
      vi.mocked(getPresignedUpload).mockResolvedValue({
        uploadUrl: 'https://url',
        method: 'PUT',
        expiresAt: new Date(Date.now() + 300_000),
      } as any);
      let timestamp = 1000000;
      vi.spyOn(Date, 'now').mockImplementation(() => timestamp++);

      const [result1, result2] = await Promise.all([
        service.getUploadUrl('file1.wav', 'audio/wav'),
        service.getUploadUrl('file2.wav', 'audio/wav'),
      ]);

      expect(result1.fileName).not.toBe(result2.fileName);
    });

    it('should handle very long file names', async () => {
      const now = 1_000_004;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      vi.mocked(getPresignedUpload).mockResolvedValue({
        uploadUrl: 'https://url',
        method: 'PUT',
        expiresAt: new Date(now + 300_000),
      } as any);
      const longName = 'a'.repeat(200) + '.wav';

      const result = await service.getUploadUrl(longName, 'audio/wav');

      expect(result.fileName).toBe(`uploads/${now}-${'a'.repeat(100)}`);
    });
  });
});
