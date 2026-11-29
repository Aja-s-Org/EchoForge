import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl as getAwsSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Storage } from '@google-cloud/storage';

export async function getUniversalPresignedUrl(
  provider: 'aws' | 'gcp',
  bucket: string,
  key: string,
  operation: 'read' | 'write',
  expiresAt: Date | number,
  contentType?: string
) {
  const expiryDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  const now = new Date();

  if (expiryDate <= now) {
    throw new Error('EchoForge Error: expiresAt must be in the future.');
  }

  if (provider === 'aws') {
    const s3 = new S3Client({ region: process.env['AWS_REGION'] || 'us-east-1' });
    
    const command = operation === 'read' 
      ? new GetObjectCommand({ Bucket: bucket, Key: key })
      : new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType });

    const expiresInSeconds = Math.floor((expiryDate.getTime() - now.getTime()) / 1000);

    return getAwsSignedUrl(s3, command, { expiresIn: expiresInSeconds });
  }

  if (provider === 'gcp') {
    const storage = new Storage();
    
    const [url] = await storage
      .bucket(bucket)
      .file(key)
      .getSignedUrl({
        version: 'v4',
        action: operation,
        expires: expiryDate,
        contentType: contentType
      });
      
    return url;
  }

  throw new Error(`Cloud provider ${provider} not supported by EchoForge.`);
}

export interface PresignedUpload {
  uploadUrl: string;
  method: 'PUT' | 'POST';
  /** Exact headers the client must send with a PUT upload. */
  uploadHeaders?: Record<string, string>;
  /** Form fields the client must send with a multipart POST upload (S3). */
  uploadFields?: Record<string, string>;
  expiresAt: Date;
}

export interface PresignedDownload {
  downloadUrl: string;
  expiresAt: Date;
}

function expiryFrom(expiresAt: Date | number): { expiryDate: Date; expiresInSeconds: number } {
  const expiryDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  const now = new Date();
  if (expiryDate <= now) {
    throw new Error('EchoForge Error: expiresAt must be in the future.');
  }
  return {
    expiryDate,
    expiresInSeconds: Math.max(1, Math.floor((expiryDate.getTime() - now.getTime()) / 1000)),
  };
}

function awsRegion(): string {
  return process.env['AWS_REGION'] || 'us-east-1';
}

function assertProvider(provider: 'aws' | 'gcp'): void {
  if (provider !== 'aws' && provider !== 'gcp') {
    throw new Error(`Cloud provider ${provider} not supported by EchoForge.`);
  }
}

/**
 * Signs a bounded upload. GCS uses a V4 PUT with the content type and size range
 * signed as extension headers; S3 uses a presigned POST because a presigned PUT
 * cannot enforce `content-length-range`.
 */
export async function getPresignedUpload(
  provider: 'aws' | 'gcp',
  bucket: string,
  key: string,
  expiresAt: Date | number,
  contentType: string,
  maxBytes: number
): Promise<PresignedUpload> {
  assertProvider(provider);
  const { expiryDate, expiresInSeconds } = expiryFrom(expiresAt);

  if (provider === 'gcp') {
    // Reject empty objects at the storage boundary; the API also rejects them
    // before queuing so a zero-byte upload cannot waste a worker cold start.
    const lengthRange = `1,${maxBytes}`;
    const storage = new Storage();
    const [uploadUrl] = await storage.bucket(bucket).file(key).getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: expiryDate,
      contentType,
      extensionHeaders: { 'x-goog-content-length-range': lengthRange },
    });
    return {
      uploadUrl,
      method: 'PUT',
      uploadHeaders: {
        'Content-Type': contentType,
        'x-goog-content-length-range': lengthRange,
      },
      expiresAt: expiryDate,
    };
  }

  const s3 = new S3Client({ region: awsRegion() });
  const post = await createPresignedPost(s3, {
    Bucket: bucket,
    Key: key,
    Expires: expiresInSeconds,
    Fields: { 'Content-Type': contentType },
    Conditions: [
      ['content-length-range', 1, maxBytes],
      ['eq', '$Content-Type', contentType],
    ],
  });
  return {
    uploadUrl: post.url,
    method: 'POST',
    uploadFields: post.fields,
    expiresAt: expiryDate,
  };
}

/** Signs a short-lived GET whose download filename is fixed by the job id. */
export async function getPresignedDownload(
  provider: 'aws' | 'gcp',
  bucket: string,
  key: string,
  expiresAt: Date | number,
  responseDisposition: string
): Promise<PresignedDownload> {
  assertProvider(provider);
  const { expiryDate, expiresInSeconds } = expiryFrom(expiresAt);

  if (provider === 'gcp') {
    const storage = new Storage();
    const [downloadUrl] = await storage.bucket(bucket).file(key).getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: expiryDate,
      responseDisposition,
    });
    return { downloadUrl, expiresAt: expiryDate };
  }

  const s3 = new S3Client({ region: awsRegion() });
  const downloadUrl = await getAwsSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: responseDisposition,
    }),
    { expiresIn: expiresInSeconds }
  );
  return { downloadUrl, expiresAt: expiryDate };
}
