import { z } from 'zod';

/** Theme preferences (#116); `system` follows the device and is the default. */
export const ACCOUNT_THEMES = ['light', 'dark', 'system'] as const;
export type AccountTheme = (typeof ACCOUNT_THEMES)[number];

const email = z
  .string({ required_error: 'email is required' })
  .trim()
  .min(3, 'email must be an email address')
  .max(254, 'email must be 254 characters or fewer')
  .email('email must be an email address');

/** `PATCH /account/profile`: either or both fields. An empty name removes it. */
export const UpdateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .max(64, 'name must be 64 characters or fewer')
      .optional(),
    theme: z
      .enum(ACCOUNT_THEMES, {
        errorMap: () => ({ message: 'theme must be light, dark or system' }),
      })
      .optional(),
  })
  .strict()
  .refine((body) => body.name !== undefined || body.theme !== undefined, {
    message: 'Send a name, a theme or both',
  });
export type UpdateProfileDto = z.infer<typeof UpdateProfileSchema>;

/** `POST /account/email`: Cognito emails a code to the new address. */
export const ChangeEmailSchema = z.object({ email });
export type ChangeEmailDto = z.infer<typeof ChangeEmailSchema>;

/** `POST /account/email/verify`. */
export const VerifyEmailSchema = z.object({
  code: z
    .string({ required_error: 'code is required' })
    .trim()
    .regex(/^\d{6}$/, 'code must be the 6 digits from the email'),
});
export type VerifyEmailDto = z.infer<typeof VerifyEmailSchema>;

/** `DELETE /account`: the user types their current email to confirm. */
export const DeleteAccountSchema = z.object({
  confirmEmail: z
    .string({ required_error: 'confirmEmail is required' })
    .trim()
    .min(1, 'Type your email address to confirm')
    .max(254, 'confirmEmail must be 254 characters or fewer'),
});
export type DeleteAccountDto = z.infer<typeof DeleteAccountSchema>;
