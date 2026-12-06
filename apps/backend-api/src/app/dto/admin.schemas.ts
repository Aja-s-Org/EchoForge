import { z } from 'zod';

/** Cognito subs in this pool are UUIDs (they are also the usernames). */
const SUB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `GET /voice/admin/users?email=` (#117): an email or its beginning. */
export const AdminUserSearchSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'email is required')
    .max(254, 'email is too long')
    // Cognito filter values are quoted strings; refuse control characters.
    .regex(/^[^\p{Cc}]+$/u, 'email is not valid'),
});
export type AdminUserSearchDto = z.infer<typeof AdminUserSearchSchema>;

export const AdminUserParamsSchema = z.object({
  sub: z.string().regex(SUB_PATTERN, 'sub must be a Cognito user ID'),
});
export type AdminUserParamsDto = z.infer<typeof AdminUserParamsSchema>;

/** The most minutes one grant may add: a whole day of audio. */
export const ADMIN_MAX_GRANT_MINUTES = 1440;

/** `POST /voice/admin/users/:sub/credits` (#117). */
export const AdminGrantCreditsSchema = z.object({
  minutes: z
    .number({
      required_error: 'minutes is required',
      invalid_type_error: 'minutes must be a number',
    })
    .positive('minutes must be more than 0')
    .max(ADMIN_MAX_GRANT_MINUTES, `minutes must be at most ${ADMIN_MAX_GRANT_MINUTES}`)
    // Balances are whole seconds; a grant must add at least one.
    .refine((minutes) => Math.round(minutes * 60) >= 1, 'minutes must be at least 1 second'),
  note: z
    .string()
    .trim()
    .max(200, 'note must be 200 characters or fewer')
    .optional()
    .transform((note) => (note ? note : undefined)),
});
export type AdminGrantCreditsDto = z.infer<typeof AdminGrantCreditsSchema>;

/** The usage report covers at most 30 days. */
export const ADMIN_USAGE_MAX_DAYS = 30;

export const AdminUsageQuerySchema = z.object({
  days: z.coerce
    .number()
    .int('days must be a whole number')
    .min(1, `days must be between 1 and ${ADMIN_USAGE_MAX_DAYS}`)
    .max(ADMIN_USAGE_MAX_DAYS, `days must be between 1 and ${ADMIN_USAGE_MAX_DAYS}`)
    .optional()
    .default(ADMIN_USAGE_MAX_DAYS),
});
export type AdminUsageQueryDto = z.infer<typeof AdminUsageQuerySchema>;

export const ADMIN_CLONES_DEFAULT_LIMIT = 50;
export const ADMIN_CLONES_MAX_LIMIT = 100;

export const AdminClonesQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int('limit must be a whole number')
    .min(1, `limit must be between 1 and ${ADMIN_CLONES_MAX_LIMIT}`)
    .max(ADMIN_CLONES_MAX_LIMIT, `limit must be between 1 and ${ADMIN_CLONES_MAX_LIMIT}`)
    .optional()
    .default(ADMIN_CLONES_DEFAULT_LIMIT),
});
export type AdminClonesQueryDto = z.infer<typeof AdminClonesQuerySchema>;

export const AdminCloneParamsSchema = z.object({
  jobId: z
    .string()
    .regex(/^[a-f0-9]{32}$/, 'jobId must be a valid 32-character hexadecimal string'),
});
export type AdminCloneParamsDto = z.infer<typeof AdminCloneParamsSchema>;
