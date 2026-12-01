import { describe, expect, it } from 'vitest';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  CLONE_WITH_UPLOAD_MAX_BYTES,
} from '../../config/voice-constants';
import {
  CloneVoiceSchema,
  JobStatusSchema,
  UploadAndCloneSchema,
  VoiceSampleFileSchema,
} from './voice-cloning.schemas';

const clone = { voiceSampleFile: 'uploads/1234567890-audio.wav', transcription: 'Hello' };

describe('CloneVoiceSchema', () => {
  it('accepts an optional sample transcript', () => {
    expect(CloneVoiceSchema.parse(clone).sampleTranscript).toBeUndefined();
    expect(CloneVoiceSchema.parse({ ...clone, sampleTranscript: 'My voice.' }).sampleTranscript).toBe('My voice.');
  });

  it('rejects a sample transcript over 1000 characters', () => {
    const result = CloneVoiceSchema.safeParse({ ...clone, sampleTranscript: 'a'.repeat(1001) });
    expect(result.success).toBe(false);
  });

  it('accepts the per-session upload key prefix and rejects arbitrary nesting', () => {
    const sid = 'a'.repeat(32);
    expect(
      CloneVoiceSchema.safeParse({
        ...clone,
        voiceSampleFile: `uploads/${sid}/1234567890-audio.wav`,
      }).success,
    ).toBe(true);
    expect(
      CloneVoiceSchema.safeParse({
        ...clone,
        voiceSampleFile: 'uploads/other/1234567890-audio.wav',
      }).success,
    ).toBe(false);
  });
});

describe('UploadAndCloneSchema', () => {
  it('coerces speed from a multipart string', () => {
    expect(UploadAndCloneSchema.parse({ transcription: 'Hello', speed: '1.5' }).speed).toBe(1.5);
  });

  it('rejects a speed outside 0.5 to 2.0', () => {
    expect(UploadAndCloneSchema.safeParse({ transcription: 'Hello', speed: '3' }).success).toBe(false);
  });

  it('accepts an optional sample transcript', () => {
    const body = UploadAndCloneSchema.parse({ transcription: 'Hello', sampleTranscript: 'My voice.' });
    expect(body.sampleTranscript).toBe('My voice.');
    expect(body.speed).toBe(1);
  });
});

describe('VoiceSampleFileSchema', () => {
  const file = {
    fieldname: 'voiceSample',
    originalname: 'sample.wav',
    mimetype: 'audio/wav',
    size: 1024,
  };

  it('accepts every type in the shared audio allowlist', () => {
    for (const mimetype of ALLOWED_AUDIO_CONTENT_TYPES) {
      expect(VoiceSampleFileSchema.safeParse({ ...file, mimetype }).success).toBe(true);
    }
  });

  it('rejects unsupported types and files over the convenience limit', () => {
    expect(VoiceSampleFileSchema.safeParse({ ...file, mimetype: 'video/mp4' }).success).toBe(false);
    expect(
      VoiceSampleFileSchema.safeParse({
        ...file,
        size: CLONE_WITH_UPLOAD_MAX_BYTES + 1,
      }).success,
    ).toBe(false);
  });
});

describe('JobStatusSchema', () => {
  it('accepts the 32-character hex IDs the database generates', () => {
    expect(JobStatusSchema.safeParse({ jobId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' }).success).toBe(true);
    expect(JobStatusSchema.safeParse({ jobId: 'mwyqf7sifwaad3b7i0m' }).success).toBe(false);
  });
});
