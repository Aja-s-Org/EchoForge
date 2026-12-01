import { z } from 'zod';

export const WebSessionSchema = z.object({
  turnstileToken: z
    .string()
    .min(1, 'turnstileToken must not be empty')
    .max(4096, 'turnstileToken must be 4096 characters or fewer')
    .optional(),
});

export type WebSessionDto = z.infer<typeof WebSessionSchema>;

export const RefreshWebSessionSchema = z.object({
  token: z
    .string({ required_error: 'token is required' })
    .min(1, 'token must not be empty')
    .max(4096, 'token must be 4096 characters or fewer'),
});

export type RefreshWebSessionDto = z.infer<typeof RefreshWebSessionSchema>;
