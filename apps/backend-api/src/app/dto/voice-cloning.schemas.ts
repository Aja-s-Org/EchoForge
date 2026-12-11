import { z } from 'zod';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  CLONE_LANGUAGES,
  CLONE_WITH_UPLOAD_MAX_BYTES,
  EXPRESSIVENESS,
  PACING,
  isAllowedAudioContentType,
  isCloneLanguage,
} from '../../config/voice-constants.js';
import { UPLOAD_KEY_PATTERN } from './voice.schemas.js';

/** Formats a slider bound the way the API docs write it: 2.0, 0.25, 0. */
function bound(value: number): string {
  return Number.isInteger(value) && value !== 0 ? value.toFixed(1) : String(value);
}

const sampleTranscript = z
  .string()
  .max(1000, 'sampleTranscript must be 1000 characters or fewer')
  .optional()
  .describe(
    'Ignored. Chatterbox needs no transcript of the sample (#121); still accepted so older clients keep working.',
  );

const language = z
  .string()
  .optional()
  .default('en')
  .refine((lang) => !lang || isCloneLanguage(lang), {
    message: `language must be one of: ${CLONE_LANGUAGES.join(', ')}`,
  });

const speedDescription =
  'Ignored. Chatterbox has no speed setting (#121): use pacing. Still accepted so older clients keep working.';

/** A slider (#121): a number in [min, max], or the default when omitted. */
function slider(
  name: string,
  range: { min: number; max: number; default: number },
  description: string,
  coerce = false,
) {
  const checked = (coerce ? z.coerce.number() : z.number())
    .optional()
    .default(range.default)
    .refine((value) => value >= range.min && value <= range.max, {
      message: `${name} must be between ${bound(range.min)} and ${bound(range.max)}`,
    });
  // Multipart fields arrive as strings; an empty one counts as not sent.
  return (
    coerce ? z.preprocess((value) => (value === '' ? undefined : value), checked) : checked
  ).describe(description);
}

const EXPRESSIVENESS_DESCRIPTION =
  'Chatterbox exaggeration, 0.25 to 2.0 (default 0.5). Higher is more emotional and dramatic.';
const PACING_DESCRIPTION =
  'Chatterbox cfg_weight, 0 to 1.0 (default 0.5). Lower is slower and more deliberate; 0 carries the least accent over from the sample.';

const sampleCleanup = z
  .enum(['off', 'denoise'])
  .optional()
  .default('off')
  .describe(
    'Optional DeepFilterNet denoising of the first ten seconds of the reference sample (#163).',
  );

const sampleDurationSeconds = (coerce = false) =>
  (coerce ? z.coerce.number() : z.number())
    .optional()
    .refine(
      (value) =>
        value === undefined ||
        (Number.isFinite(value) && value > 0 && value <= 24 * 60 * 60),
      'sampleDurationSeconds must be positive and at most 86400',
    )
    .describe(
      'Reference sample duration measured by the client; required when sampleCleanup is denoise.',
    );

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

  sampleTranscript,

  sampleCleanup,
  sampleDurationSeconds: sampleDurationSeconds(),

  language,

  speed: z
    .number()
    .optional()
    .default(1.0)
    .refine((speed) => !speed || (speed >= 0.5 && speed <= 2.0), {
      message: 'speed must be between 0.5 and 2.0',
    })
    .describe(speedDescription),

  expressiveness: slider('expressiveness', EXPRESSIVENESS, EXPRESSIVENESS_DESCRIPTION),

  pacing: slider('pacing', PACING, PACING_DESCRIPTION),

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

  sampleTranscript,

  sampleCleanup,
  sampleDurationSeconds: sampleDurationSeconds(true),

  language,

  speed: z.coerce
    .number()
    .optional()
    .default(1.0)
    .refine((speed) => !speed || (speed >= 0.5 && speed <= 2.0), {
      message: 'speed must be between 0.5 and 2.0',
    })
    .describe(speedDescription),

  expressiveness: slider('expressiveness', EXPRESSIVENESS, EXPRESSIVENESS_DESCRIPTION, true),

  pacing: slider('pacing', PACING, PACING_DESCRIPTION, true),
});

export type UploadAndCloneDto = z.infer<typeof UploadAndCloneSchema>;
