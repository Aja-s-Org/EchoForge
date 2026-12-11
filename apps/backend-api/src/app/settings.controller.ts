import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AccountGuard } from '../auth/account.guard.js';
import {
  AccountAccessGuard,
  AccountAccessRequest,
} from '../auth/account-access.guard.js';
import type { AccountClaims } from '../auth/cognito-token-verifier.js';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AccountSecurityService } from '../accounts/account-security.service.js';
import { AccountSettingsService } from '../accounts/account-settings.service.js';
import { CodeDelivery } from '../accounts/accounts.service.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  ChangeEmailDto,
  ChangeEmailSchema,
  DeleteAccountDto,
  DeleteAccountSchema,
  UpdateProfileDto,
  UpdateProfileSchema,
  VerifyEmailDto,
  VerifyEmailSchema,
} from './dto/settings.schemas.js';

/**
 * The logged-in user's settings (#116). Every route needs
 * `Authorization: Bearer <ID token>` and `X-Account-Access-Token: <access
 * token>` for the same user, and only ever changes that user's account: there
 * is no account ID in the path or body to point at anyone else.
 *
 * Changing the email and deleting the account also need the current
 * password (`currentPassword`), checked against Cognito and limited per
 * account by AccountSecurityService; email changes are limited per hour too.
 */
@Controller('account')
@UseGuards(AccountGuard, AccountAccessGuard)
export class SettingsController {
  constructor(
    private readonly settings: AccountSettingsService,
    private readonly deletion: AccountDeletionService,
    private readonly security: AccountSecurityService
  ) {}

  @Patch('profile')
  @HttpCode(204)
  async updateProfile(
    @Body(new ZodValidationPipe(UpdateProfileSchema)) body: UpdateProfileDto,
    @Req() req: AccountAccessRequest
  ): Promise<void> {
    const { accessToken } = caller(req);
    await this.settings.updateProfile(accessToken, body);
  }

  @Post('email')
  @HttpCode(200)
  async changeEmail(
    @Body(new ZodValidationPipe(ChangeEmailSchema)) body: ChangeEmailDto,
    @Req() req: AccountAccessRequest
  ): Promise<CodeDelivery> {
    const { account, accessToken } = caller(req);
    // Password first, so a wrong guess never uses up an email-change slot.
    await this.security.verifyPassword(account, body.currentPassword);
    await this.security.takeEmailChange(account);
    return this.settings.changeEmail(accessToken, body.email);
  }

  @Post('email/verify')
  @HttpCode(204)
  async verifyEmail(
    @Body(new ZodValidationPipe(VerifyEmailSchema)) body: VerifyEmailDto,
    @Req() req: AccountAccessRequest
  ): Promise<void> {
    const { accessToken } = caller(req);
    await this.settings.verifyEmail(accessToken, body.code);
  }

  @Delete()
  @HttpCode(204)
  async deleteAccount(
    @Body(new ZodValidationPipe(DeleteAccountSchema)) body: DeleteAccountDto,
    @Req() req: AccountAccessRequest
  ): Promise<void> {
    const { account, accessToken } = caller(req);
    await this.security.verifyPassword(account, body.currentPassword);
    await this.deletion.deleteAccount(account, accessToken);
  }
}

function caller(req: AccountAccessRequest): {
  account: AccountClaims;
  accessToken: string;
} {
  const account = req.user?.account;
  const accessToken = req.accountAccessToken;
  // The guards always set both; refuse rather than act on a missing user.
  if (!account || !accessToken) {
    throw new UnauthorizedException('Log in to continue');
  }
  return { account, accessToken };
}
