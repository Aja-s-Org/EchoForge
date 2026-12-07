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

/**
 * `PATCH /account/profile`: any of the fields. An empty name removes it.
 * `notifyLongClones` (#120) turns the "clone finished" emails on or off.
 */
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
    notifyLongClones: z
      .boolean({ invalid_type_error: 'notifyLongClones must be true or false' })
      .optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.name !== undefined ||
      body.theme !== undefined ||
      body.notifyLongClones !== undefined,
    { message: 'Send a name, a theme or notifyLongClones' }
  );
export type UpdateProfileDto = z.infer<typeof UpdateProfileSchema>;

/**
 * The current password, checked against Cognito (#116). Not trimmed: spaces
 * are part of a password. Validation errors name the field, never the value.
 */
const currentPassword = z
  .string({ required_error: 'currentPassword is required' })
  .min(1, 'Enter your current password')
  .max(256, 'currentPassword must be 256 characters or fewer');

/** `POST /account/email`: Cognito emails a code to the new address. */
export const ChangeEmailSchema = z.object({ email, currentPassword });
export type ChangeEmailDto = z.infer<typeof ChangeEmailSchema>;

/** `POST /account/email/verify`. */
export const VerifyEmailSchema = z.object({
  code: z
    .string({ required_error: 'code is required' })
    .trim()
    .regex(/^\d{6}$/, 'code must be the 6 digits from the email'),
});
export type VerifyEmailDto = z.infer<typeof VerifyEmailSchema>;

/** `DELETE /account`: the user confirms with their current password. */
export const DeleteAccountSchema = z.object({ currentPassword });
export type DeleteAccountDto = z.infer<typeof DeleteAccountSchema>;
