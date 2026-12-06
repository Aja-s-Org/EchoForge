import { z } from 'zod';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  CLONE_WITH_UPLOAD_MAX_BYTES,
  isAllowedAudioContentType,
} from '../../config/voice-constants';
import { UPLOAD_KEY_PATTERN } from './voice.schemas';

export const CloneVoiceSchema = z.object({
  voiceSampleFile: z
    .string({ required_error: 'voiceSampleFile is required' })
    .min(1, 'voiceSampleFile must not be empty')
    .max(500, 'voiceSampleFile must be 500 characters or fewer')
    .regex(
      UPLOAD_KEY_PATTERN,
      'voiceSampleFile must be a valid upload key (e.g. uploads/1234567890-audio.wav)',
    ),

  transcription: z
    .string({ required_error: 'transcription is required' })
    .min(1, 'transcription must not be empty')
    .max(5000, 'transcription must be 5000 characters or fewer'),

  sampleTranscript: z
    .string()
    .max(1000, 'sampleTranscript must be 1000 characters or fewer')
    .optional()
    .describe('What is said in the voice sample. If omitted, the sample is transcribed automatically.'),

  language: z
    .string()
    .optional()
    .default('en')
    .refine((lang) => !lang || /^[a-z]{2,3}$/.test(lang), {
      message: 'language must be a valid language code (2-3 letters)',
    }),

  speed: z
    .number()
    .optional()
    .default(1.0)
    .refine((speed) => !speed || (speed >= 0.5 && speed <= 2.0), {
      message: 'speed must be between 0.5 and 2.0',
    }),

  // Required for web clones by anonymous and signed-in users (#119). Any shape
  // passes here: the controller classifies it (voiceConsentProblem), so a
  // malformed one gets VoiceConsentRequired/Outdated with currentVersion, not
  // a generic 400, and admins and API-key clients can ignore it entirely.
  voiceConsent: z
    .unknown()
    .optional()
    .describe('The voice-consent attestation the user ticked: { accepted: true, version }.'),
});

export type CloneVoiceDto = z.infer<typeof CloneVoiceSchema>;

export const JobStatusSchema = z.object({
  jobId: z
    .string()
    .regex(
      /^[a-f0-9]{32}$/,
      'jobId must be a valid 32-character hexadecimal string',
    ),
});

export type JobStatusDto = z.infer<typeof JobStatusSchema>;

export const DownloadResultSchema = z.object({
  jobId: z
    .string()
    .regex(
      /^[a-f0-9]{32}$/,
      'jobId must be a valid 32-character hexadecimal string',
    ),
});

export type DownloadResultDto = z.infer<typeof DownloadResultSchema>;

// Validation for file upload
export const VoiceSampleFileSchema = z.object({
  fieldname: z.literal('voiceSample'),
  originalname: z
    .string()
    .min(1, 'originalname must not be empty')
    .max(255, 'originalname must be 255 characters or fewer'),
  mimetype: z
    .string()
    .refine(
      isAllowedAudioContentType,
      `mimetype must be one of: ${ALLOWED_AUDIO_CONTENT_TYPES.join(', ')}`,
    ),
  size: z
    .number()
    .int()
    .positive()
    .max(
      CLONE_WITH_UPLOAD_MAX_BYTES,
      `File size must be at most ${CLONE_WITH_UPLOAD_MAX_BYTES / (1024 * 1024)}MB`,
    ),
});

export type VoiceSampleFileDto = z.infer<typeof VoiceSampleFileSchema>;

// Combined schema for file upload with transcription
export const UploadAndCloneSchema = z.object({
  transcription: z
    .string({ required_error: 'transcription is required' })
    .min(1, 'transcription must not be empty')
    .max(5000, 'transcription must be 5000 characters or fewer'),

  sampleTranscript: z
    .string()
    .max(1000, 'sampleTranscript must be 1000 characters or fewer')
    .optional()
    .describe('What is said in the voice sample. If omitted, the sample is transcribed automatically.'),

  language: z
    .string()
    .optional()
    .default('en')
    .refine((lang) => !lang || /^[a-z]{2,3}$/.test(lang), {
      message: 'language must be a valid language code (2-3 letters)',
    }),

  speed: z.coerce
    .number()
    .optional()
    .default(1.0)
    .refine((speed) => !speed || (speed >= 0.5 && speed <= 2.0), {
      message: 'speed must be between 0.5 and 2.0',
    }),
});

export type UploadAndCloneDto = z.infer<typeof UploadAndCloneSchema>;