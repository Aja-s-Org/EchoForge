import { z } from 'zod';
import {
  OWNER_JOBS_DEFAULT_LIMIT,
  OWNER_JOBS_MAX_LIMIT,
} from '../../jobs/job-store';

/** `GET /voice/history?cursor=&limit=` (#118). */
export const HistoryQuerySchema = z.object({
  cursor: z
    .string()
    .max(2048, 'cursor is too long')
    .regex(/^[A-Za-z0-9_-]+$/, 'cursor is not valid')
    .optional()
    // `?cursor=` with no value means the first page.
    .or(z.literal('').transform(() => undefined)),
  limit: z.coerce
    .number()
    .int('limit must be a whole number')
    .min(1, `limit must be between 1 and ${OWNER_JOBS_MAX_LIMIT}`)
    .max(OWNER_JOBS_MAX_LIMIT, `limit must be between 1 and ${OWNER_JOBS_MAX_LIMIT}`)
    .optional()
    .default(OWNER_JOBS_DEFAULT_LIMIT),
});

export type HistoryQueryDto = z.infer<typeof HistoryQuerySchema>;

export const HistoryEntryParamsSchema = z.object({
  jobId: z
    .string()
    .regex(
      /^[a-f0-9]{32}$/,
      'jobId must be a valid 32-character hexadecimal string',
    ),
});

export type HistoryEntryParamsDto = z.infer<typeof HistoryEntryParamsSchema>;
