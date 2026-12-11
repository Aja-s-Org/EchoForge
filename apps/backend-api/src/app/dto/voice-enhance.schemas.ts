import { z } from 'zod';
import {
  DEFAULT_ENHANCE_MODE,
  DEFAULT_ENHANCE_SAMPLE_RATE,
  ENHANCE_MODES,
  ENHANCE_OUTPUT_FORMATS,
  ENHANCE_SAMPLE_RATES,
} from '../../config/voice-constants.js';
import { UPLOAD_KEY_PATTERN } from './voice.schemas.js';

/** Longer than any limit a deployment can set; the service applies the real one. */
const MAX_DECLARED_SECONDS = 24 * 60 * 60;

const mode = z
  .enum(ENHANCE_MODES, {
    errorMap: () => ({ message: `mode must be one of: ${ENHANCE_MODES.join(', ')}` }),
  })
  .optional()
  .default(DEFAULT_ENHANCE_MODE)
  .describe(
    'Enhancement mode: "denoise" (DeepFilterNet3), "strong_denoise" (#168, MossFormer2_SE_48K), "remove_music" (#169, Mel-Band RoFormer vocals), or "restore" (#170, Resemble Enhance generative restoration).',
  );

const durationSeconds = (coerce: boolean) =>
  (coerce ? z.coerce.number() : z.number())
    .refine((value) => Number.isFinite(value) && value > 0, {
      message: 'durationSeconds must be a positive number',
    })
    .refine((value) => value <= MAX_DECLARED_SECONDS, {
      message: `durationSeconds must be at most ${MAX_DECLARED_SECONDS}`,
    })
    .describe(
      'Length of the recording in seconds, as measured by the client. Credits are reserved from it; the worker refuses a recording much longer than this.',
    );

/** POST /voice/enhance (#162). */
export const EnhanceVoiceSchema = z.object({
  audioFile: z
    .string({ required_error: 'audioFile is required' })
    .min(1, 'audioFile must not be empty')
    .max(500, 'audioFile must be 500 characters or fewer')
    .regex(
      UPLOAD_KEY_PATTERN,
      'audioFile must be a valid upload key (e.g. uploads/1234567890-audio.wav)',
    ),
  mode,
  durationSeconds: durationSeconds(false),
  sampleRate: z
    .number()
    .optional()
    .default(DEFAULT_ENHANCE_SAMPLE_RATE)
    .refine((rate) => (ENHANCE_SAMPLE_RATES as readonly number[]).includes(rate), {
      message: `sampleRate must be one of: ${ENHANCE_SAMPLE_RATES.join(', ')}`,
    })
    .describe(
      'Sample rate of the result (default 48000). The worker resamples from the model rate: 48000 for denoise and strong_denoise, 44100 for remove_music and restore.',
    ),
  outputFormat: z
    .enum(ENHANCE_OUTPUT_FORMATS, {
      errorMap: () => ({
        message: `outputFormat must be one of: ${ENHANCE_OUTPUT_FORMATS.join(', ')}`,
      }),
    })
    .optional()
    .default('wav')
    .describe('Format of the result: 16-bit WAV.'),
});

export type EnhanceVoiceDto = z.infer<typeof EnhanceVoiceSchema>;

/** GET /voice/enhance/estimate?mode=denoise&durationSeconds=93.4 (#162). */
export const EnhanceEstimateSchema = z.object({
  mode,
  durationSeconds: durationSeconds(true),
});

export type EnhanceEstimateDto = z.infer<typeof EnhanceEstimateSchema>;
