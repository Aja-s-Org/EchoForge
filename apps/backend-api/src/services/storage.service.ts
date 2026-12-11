import { HeadObjectCommand, S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getPresignedDownload, getPresignedUpload } from '@echoforge/storage-utils';
import { Injectable, Logger } from '@nestjs/common';
import {
  DOWNLOAD_URL_TTL_MS,
  getVoiceSampleMaxBytes,
  PLAYBACK_URL_TTL_MS,
  RESULT_PLAYBACK_DISPOSITION,
  resultContentDisposition,
  UPLOAD_URL_TTL_MS,
} from '../config/voice-constants.js';

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  
  private sanitizeFileName(fileName: string): string {
    const normalizedFileName = fileName
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[^a-zA-Z0-9._ -]/g, '-')
      .replace(/[- ]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 100);
    return normalizedFileName || 'file';
  }

  private get bucket(): string {
    return process.env['ECHOFORGE_SAMPLES_BUCKET'] ?? 'echoforge-samples';
  }

  private s3(): S3Client {
    return new S3Client({ region: process.env['AWS_REGION'] ?? 'us-east-1' });
  }

  async getUploadUrl(
    fileName: string,
    contentType: string,
    webSessionId?: string,
  ) {
    // Web tokens get their own object prefix so clone can prove the sample was
    // uploaded by the same tab. API-key uploads keep the original key shape.
    const prefix =
      webSessionId && /^[a-f0-9]{32}$/.test(webSessionId)
        ? `uploads/${webSessionId}/`
        : 'uploads/';
    const storedFileName = `${prefix}${Date.now()}-${this.sanitizeFileName(fileName)}`;
    const signed = await getPresignedUpload(
      this.bucket,
      storedFileName,
      Date.now() + UPLOAD_URL_TTL_MS,
      contentType,
      getVoiceSampleMaxBytes()
    );

    return {
      uploadUrl: signed.uploadUrl,
      fileName: storedFileName,
      uploadFields: signed.uploadFields,
      method: signed.method,
      expiresAt: signed.expiresAt.toISOString(),
    };
  }

  async getDownloadUrl(key: string, jobId: string) {
    const signed = await getPresignedDownload(
      this.bucket,
      key,
      Date.now() + DOWNLOAD_URL_TTL_MS,
      resultContentDisposition(jobId)
    );
    return {
      downloadUrl: signed.downloadUrl,
      expiresAt: signed.expiresAt.toISOString(),
    };
  }

  /** A short-lived `inline` link for listening in the page (#115). */
  async getPlaybackUrl(key: string) {
    const signed = await getPresignedDownload(
      this.bucket,
      key,
      Date.now() + PLAYBACK_URL_TTL_MS,
      RESULT_PLAYBACK_DISPOSITION
    );
    return {
      playbackUrl: signed.downloadUrl,
      expiresAt: signed.expiresAt.toISOString(),
    };
  }

  async getObjectMetadata(key: string): Promise<{ size: number; contentType?: string } | undefined> {
    try {
      const response = await this.s3().send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key })
      );
      return {
        size: response.ContentLength ?? 0,
        contentType: response.ContentType,
      };
    } catch (err: unknown) {
      const code = (err as { name?: string })?.name;
      if (code === 'NotFound' || code === 'NoSuchKey') return undefined;
      throw err;
    }
  }

  async fileExists(key: string): Promise<boolean> {
    try {
      await this.s3().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err: unknown) {
      const code = (err as { name?: string })?.name;
      if (code === 'NotFound' || code === 'NoSuchKey') {
        return false;
      }
      throw err;
    }
  }

  async uploadFile(key: string, data: Buffer, contentType?: string): Promise<void> {
    try {
      await this.s3().send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentType: contentType || 'application/octet-stream',
      }));

      this.logger.log(`Uploaded file to S3: ${key} (${data.length} bytes)`);
    } catch (error) {
      this.logger.error(`Failed to upload file ${key}`, error);
      throw error;
    }
  }

  async downloadFile(key: string): Promise<Buffer> {
    try {
      const response = await this.s3().send(new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));

      const chunks: Buffer[] = [];
      for await (const chunk of response.Body as any) {
        chunks.push(chunk);
      }

      const data = Buffer.concat(chunks);
      this.logger.log(`Downloaded file from S3: ${key} (${data.length} bytes)`);
      return data;
    } catch (error) {
      this.logger.error(`Failed to download file ${key}`, error);
      throw error;
    }
  }

  async deleteFile(key: string): Promise<void> {
    try {
      await this.s3().send(new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));

      this.logger.log(`Deleted file from S3: ${key}`);
    } catch (error) {
      this.logger.error(`Failed to delete file ${key}`, error);
      throw error;
    }
  }

  /**
   * Keys under `prefix`, e.g. a failed clone's part files and partial result
   * (`voice_results/<job>-`, #132). The API role already has ListBucket.
   */
  async listFiles(prefix: string): Promise<string[]> {
    const s3 = this.s3();
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const response = await s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const object of response.Contents ?? []) {
        if (object.Key) keys.push(object.Key);
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
    return keys;
  }

  async getFileSize(key: string): Promise<number> {
    try {
      const response = await this.s3().send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));

      return response.ContentLength || 0;
    } catch (error) {
      this.logger.error(`Failed to get file size for ${key}`, error);
      return 0;
    }
  }

  async generateVoiceResultFileName(jobId: string, format = 'wav'): Promise<string> {
    const timestamp = Date.now();
    return `voice_results/${jobId}-${timestamp}.${format}`;
  }

  async generateVoiceSampleFileName(originalName: string): Promise<string> {
    const timestamp = Date.now();
    const sanitizedName = this.sanitizeFileName(originalName);
    return `voice_samples/${timestamp}-${sanitizedName}`;
  }
}
