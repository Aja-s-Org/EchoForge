import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl as getAwsSignedUrl } from '@aws-sdk/s3-request-presigner';

export async function getUniversalPresignedUrl(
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

  const s3 = new S3Client({ region: process.env['AWS_REGION'] || 'us-east-1' });

  const command =
    operation === 'read'
      ? new GetObjectCommand({ Bucket: bucket, Key: key })
      : new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType });

  const expiresInSeconds = Math.floor((expiryDate.getTime() - now.getTime()) / 1000);

  return getAwsSignedUrl(s3, command, { expiresIn: expiresInSeconds });
}

export interface PresignedUpload {
  uploadUrl: string;
  method: 'POST';
  /** Exact form fields the client must send with a multipart S3 POST. */
  uploadFields: Record<string, string>;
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

/**
 * Signs a bounded upload. S3 uses a presigned POST because a presigned PUT
 * cannot enforce `content-length-range`.
 */
export async function getPresignedUpload(
  bucket: string,
  key: string,
  expiresAt: Date | number,
  contentType: string,
  maxBytes: number
): Promise<PresignedUpload> {
  const { expiryDate, expiresInSeconds } = expiryFrom(expiresAt);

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
  bucket: string,
  key: string,
  expiresAt: Date | number,
  responseDisposition: string
): Promise<PresignedDownload> {
  const { expiryDate, expiresInSeconds } = expiryFrom(expiresAt);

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
