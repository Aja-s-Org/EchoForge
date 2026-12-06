import { z } from 'zod';

const email = z
  .string({ required_error: 'email is required' })
  .trim()
  .min(3, 'email must be an email address')
  .max(254, 'email must be 254 characters or fewer')
  .email('email must be an email address');

// Cognito enforces the real policy and explains a weak password; this only
// bounds the input. Cognito's own maximum is 256.
const password = z
  .string({ required_error: 'password is required' })
  .min(1, 'password must not be empty')
  .max(256, 'password must be 256 characters or fewer');

const code = z
  .string({ required_error: 'code is required' })
  .trim()
  .regex(/^\d{6}$/, 'code must be the 6 digits from the email');

const turnstileToken = z
  .string()
  .min(1, 'turnstileToken must not be empty')
  .max(4096, 'turnstileToken must be 4096 characters or fewer')
  .optional();

const refreshToken = z
  .string({ required_error: 'refreshToken is required' })
  .min(1, 'refreshToken must not be empty')
  .max(8192, 'refreshToken must be 8192 characters or fewer');

export const SignUpSchema = z.object({
  email,
  password,
  displayName: z
    .string()
    .trim()
    .max(64, 'displayName must be 64 characters or fewer')
    .optional()
    .transform((value) => (value ? value : undefined)),
  turnstileToken,
});
export type SignUpDto = z.infer<typeof SignUpSchema>;

export const ConfirmSignUpSchema = z.object({ email, code });
export type ConfirmSignUpDto = z.infer<typeof ConfirmSignUpSchema>;

export const ResendCodeSchema = z.object({ email, turnstileToken });
export type ResendCodeDto = z.infer<typeof ResendCodeSchema>;

export const LogInSchema = z.object({ email, password, turnstileToken });
export type LogInDto = z.infer<typeof LogInSchema>;

export const RefreshSchema = z.object({
  refreshToken,
  username: z
    .string({ required_error: 'username is required' })
    .min(1, 'username must not be empty')
    .max(128, 'username must be 128 characters or fewer'),
});
export type RefreshDto = z.infer<typeof RefreshSchema>;

export const ForgotPasswordSchema = z.object({ email, turnstileToken });
export type ForgotPasswordDto = z.infer<typeof ForgotPasswordSchema>;

export const ResetPasswordSchema = z.object({ email, code, password });
export type ResetPasswordDto = z.infer<typeof ResetPasswordSchema>;

export const LogOutSchema = z.object({ refreshToken });
export type LogOutDto = z.infer<typeof LogOutSchema>;
