import { describe, expect, it } from 'vitest';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  CLONE_LANGUAGES,
  CLONE_WITH_UPLOAD_MAX_BYTES,
} from '../../config/voice-constants.js';
import {
  CloneVoiceSchema,
  JobStatusSchema,
  UploadAndCloneSchema,
  VoiceSampleFileSchema,
} from './voice-cloning.schemas.js';

const clone = { voiceSampleFile: 'uploads/1234567890-audio.wav', transcription: 'Hello' };

describe('CloneVoiceSchema', () => {
  it('defaults cleanup off and accepts a denoise request with measured sample duration (#163)', () => {
    expect(CloneVoiceSchema.parse(clone).sampleCleanup).toBe('off');
    expect(
      CloneVoiceSchema.parse({
        ...clone,
        sampleCleanup: 'denoise',
        sampleDurationSeconds: 8.5,
      }),
    ).toMatchObject({ sampleCleanup: 'denoise', sampleDurationSeconds: 8.5 });
    expect(
      CloneVoiceSchema.safeParse({
        ...clone,
        sampleCleanup: 'denoise+music',
        sampleDurationSeconds: 8,
      }).success,
    ).toBe(false);
  });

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
  it('coerces cleanup duration from a multipart field (#163)', () => {
    expect(
      UploadAndCloneSchema.parse({
        transcription: 'Hello',
        sampleCleanup: 'denoise',
        sampleDurationSeconds: '8.5',
      }),
    ).toMatchObject({ sampleCleanup: 'denoise', sampleDurationSeconds: 8.5 });
  });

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

describe('clone settings (#121)', () => {
  const message = (result: { error?: { issues: { message: string }[] } }) =>
    result.error?.issues.map((issue) => issue.message).join('; ');

  it('defaults expressiveness and pacing to 0.5 when they are left out', () => {
    expect(CloneVoiceSchema.parse(clone)).toMatchObject({ expressiveness: 0.5, pacing: 0.5 });
    expect(UploadAndCloneSchema.parse({ transcription: 'Hello' })).toMatchObject({
      expressiveness: 0.5,
      pacing: 0.5,
    });
  });

  it('accepts the ends of each range, including a pacing of 0', () => {
    for (const [expressiveness, pacing] of [
      [0.25, 0],
      [2, 1],
    ]) {
      expect(CloneVoiceSchema.parse({ ...clone, expressiveness, pacing })).toMatchObject({
        expressiveness,
        pacing,
      });
    }
  });

  it('rejects values outside the ranges with a message naming the range', () => {
    for (const expressiveness of [0.2, 2.01]) {
      expect(message(CloneVoiceSchema.safeParse({ ...clone, expressiveness }))).toBe(
        'expressiveness must be between 0.25 and 2.0',
      );
    }
    for (const pacing of [-0.1, 1.5]) {
      expect(message(CloneVoiceSchema.safeParse({ ...clone, pacing }))).toBe(
        'pacing must be between 0 and 1.0',
      );
    }
  });

  it('rejects strings in JSON bodies', () => {
    expect(CloneVoiceSchema.safeParse({ ...clone, pacing: '0.5' }).success).toBe(false);
  });

  it('coerces multipart strings and treats an empty field as not sent', () => {
    expect(
      UploadAndCloneSchema.parse({ transcription: 'Hello', expressiveness: '1.25', pacing: '0' }),
    ).toMatchObject({ expressiveness: 1.25, pacing: 0 });
    expect(
      UploadAndCloneSchema.parse({ transcription: 'Hello', expressiveness: '', pacing: '' }),
    ).toMatchObject({ expressiveness: 0.5, pacing: 0.5 });
    expect(UploadAndCloneSchema.safeParse({ transcription: 'Hello', pacing: 'fast' }).success).toBe(
      false,
    );
    expect(message(UploadAndCloneSchema.safeParse({ transcription: 'Hello', expressiveness: '3' }))).toBe(
      'expressiveness must be between 0.25 and 2.0',
    );
  });

  it('accepts the Chatterbox languages and rejects the rest, Japanese included', () => {
    for (const language of CLONE_LANGUAGES) {
      expect(CloneVoiceSchema.safeParse({ ...clone, language }).success).toBe(true);
    }
    expect(CloneVoiceSchema.parse(clone).language).toBe('en');
    for (const language of ['ja', 'xx', 'EN']) {
      expect(message(CloneVoiceSchema.safeParse({ ...clone, language }))).toMatch(
        /^language must be one of: ar, da/,
      );
    }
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
