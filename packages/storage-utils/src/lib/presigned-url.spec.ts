import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getPresignedDownload,
  getPresignedUpload,
  getUniversalPresignedUrl,
} from './presigned-url';

// Mock AWS SDK
vi.mock('@aws-sdk/client-s3', () => {
  const GetObjectCommand = vi.fn();
  const PutObjectCommand = vi.fn();
  const S3Client = vi.fn(() => ({
    send: vi.fn(),
  }));
  return { GetObjectCommand, PutObjectCommand, S3Client };
});

// Mock AWS presigner
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(),
}));

// Mock S3 presigned POST (the only way to enforce content-length-range on S3)
vi.mock('@aws-sdk/s3-presigned-post', () => ({
  createPresignedPost: vi.fn(),
}));

import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl as getAwsSignedUrl } from '@aws-sdk/s3-request-presigner';

describe('getUniversalPresignedUrl', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env['AWS_REGION'] = 'us-west-2';
    vi.mocked(getAwsSignedUrl).mockResolvedValue('https://s3.aws.presigned.url');
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should generate presigned URL for read operation', async () => {
    const expiresAt = Date.now() + 600_000; // 10 minutes

    const url = await getUniversalPresignedUrl(
      'test-bucket',
      'uploads/file.wav',
      'read',
      expiresAt,
    );

    expect(url).toBe('https://s3.aws.presigned.url');
    expect(S3Client).toHaveBeenCalledWith({ region: 'us-west-2' });
    expect(GetObjectCommand).toHaveBeenCalledWith({
      Bucket: 'test-bucket',
      Key: 'uploads/file.wav',
    });
    expect(getAwsSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        expiresIn: expect.any(Number),
      }),
    );
  });

  it('should generate presigned URL for write operation with contentType', async () => {
    const expiresAt = Date.now() + 300_000; // 5 minutes

    const url = await getUniversalPresignedUrl(
      'test-bucket',
      'uploads/audio.mp3',
      'write',
      expiresAt,
      'audio/mpeg',
    );

    expect(url).toBe('https://s3.aws.presigned.url');
    expect(PutObjectCommand).toHaveBeenCalledWith({
      Bucket: 'test-bucket',
      Key: 'uploads/audio.mp3',
      ContentType: 'audio/mpeg',
    });
  });

  it('should accept Date object for expiresAt', async () => {
    const expiresAt = new Date(Date.now() + 600_000);

    const url = await getUniversalPresignedUrl(
      'test-bucket',
      'file.txt',
      'read',
      expiresAt,
    );

    expect(url).toBe('https://s3.aws.presigned.url');
    expect(getAwsSignedUrl).toHaveBeenCalled();
  });

  it('should use default region if AWS_REGION not set', async () => {
    delete process.env['AWS_REGION'];

    await getUniversalPresignedUrl(
      'test-bucket',
      'file.txt',
      'read',
      Date.now() + 300_000,
    );

    expect(S3Client).toHaveBeenCalledWith({ region: 'us-east-1' });
  });

  it('should throw error if expiresAt is in the past', async () => {
    const pastTimestamp = Date.now() - 10_000;

    await expect(
      getUniversalPresignedUrl('test-bucket', 'file.txt', 'read', pastTimestamp),
    ).rejects.toThrow('EchoForge Error: expiresAt must be in the future.');
  });

  it('should throw error if expiresAt is exactly now', async () => {
    const now = new Date();
    vi.useFakeTimers();
    vi.setSystemTime(now);

    await expect(
      getUniversalPresignedUrl('test-bucket', 'file.txt', 'read', now),
    ).rejects.toThrow('EchoForge Error: expiresAt must be in the future.');

    vi.useRealTimers();
  });

  it('should handle keys with special characters', async () => {
    const specialKey = 'uploads/file with spaces & symbols!@#.wav';

    await getUniversalPresignedUrl(
      'test-bucket',
      specialKey,
      'read',
      Date.now() + 300_000,
    );

    expect(GetObjectCommand).toHaveBeenCalledWith({
      Bucket: 'test-bucket',
      Key: specialKey,
    });
  });

  it('should handle very long expiration times', async () => {
    const farFuture = Date.now() + 86_400_000 * 7; // 7 days

    const url = await getUniversalPresignedUrl(
      'test-bucket',
      'file.txt',
      'read',
      farFuture,
    );

    expect(url).toBe('https://s3.aws.presigned.url');
  });

  it('should handle minimal valid expiration (1s in future)', async () => {
    const now = new Date('2020-01-01T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const url = await getUniversalPresignedUrl(
      'test-bucket',
      'file.txt',
      'read',
      now.getTime() + 1_000,
    );

    expect(url).toBe('https://s3.aws.presigned.url');

    vi.useRealTimers();
  });
});

describe('getPresignedUpload', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('uses an S3 presigned POST with a content-length-range condition', async () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    vi.mocked(createPresignedPost).mockResolvedValue({
      url: 'https://s3.presigned.url/post',
      fields: { key: 'uploads/sample.wav', policy: 'policy', 'x-amz-signature': 'sig' },
    });
    const expiresAt = new Date(Date.now() + 300_000);

    const result = await getPresignedUpload(
      'samples',
      'uploads/sample.wav',
      expiresAt,
      'audio/flac',
      1024,
    );

    expect(S3Client).toHaveBeenCalledWith({ region: 'eu-west-1' });
    expect(createPresignedPost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        Bucket: 'samples',
        Key: 'uploads/sample.wav',
        Fields: { 'Content-Type': 'audio/flac' },
        Conditions: [
          ['content-length-range', 1, 1024],
          ['eq', '$Content-Type', 'audio/flac'],
        ],
      }),
    );
    expect(createPresignedPost.mock.calls[0]?.[1]).toHaveProperty('Expires');
    expect(result.method).toBe('POST');
    expect(result.uploadFields).toEqual({
      key: 'uploads/sample.wav',
      policy: 'policy',
      'x-amz-signature': 'sig',
    });
    expect(result.expiresAt).toBe(expiresAt);
  });

  it('rejects an expiry in the past', async () => {
    await expect(
      getPresignedUpload(
        'samples',
        'uploads/sample.wav',
        Date.now() - 1,
        'audio/wav',
        100,
      ),
    ).rejects.toThrow('expiresAt must be in the future');
  });
});

describe('getPresignedDownload', () => {
  const originalEnv = process.env;
  const disposition = 'attachment; filename="abc123.wav"';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('signs the S3 download with response-content-disposition', async () => {
    vi.mocked(getAwsSignedUrl).mockResolvedValue('https://s3.presigned.url/download');
    const expiresAt = new Date(Date.now() + 900_000);

    const result = await getPresignedDownload(
      'samples',
      'voice_results/abc123.wav',
      expiresAt,
      disposition,
    );

    expect(GetObjectCommand).toHaveBeenCalledWith({
      Bucket: 'samples',
      Key: 'voice_results/abc123.wav',
      ResponseContentDisposition: disposition,
    });
    expect(getAwsSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expiresIn: expect.any(Number) }),
    );
    expect(result).toEqual({
      downloadUrl: 'https://s3.presigned.url/download',
      expiresAt,
    });
  });

  it('rejects an expiry in the past', async () => {
    await expect(
      getPresignedDownload(
        'samples',
        'voice_results/abc123.wav',
        Date.now() - 1,
        disposition,
      ),
    ).rejects.toThrow('expiresAt must be in the future');
  });
});
