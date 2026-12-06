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
import { AccountGuard } from '../auth/account.guard';
import {
  AccountAccessGuard,
  AccountAccessRequest,
} from '../auth/account-access.guard';
import type { AccountClaims } from '../auth/cognito-token-verifier';
import { AccountDeletionService } from '../accounts/account-deletion.service';
import { AccountSettingsService } from '../accounts/account-settings.service';
import { CodeDelivery } from '../accounts/accounts.service';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import {
  ChangeEmailDto,
  ChangeEmailSchema,
  DeleteAccountDto,
  DeleteAccountSchema,
  UpdateProfileDto,
  UpdateProfileSchema,
  VerifyEmailDto,
  VerifyEmailSchema,
} from './dto/settings.schemas';

/**
 * The logged-in user's settings (#116). Every route needs
 * `Authorization: Bearer <ID token>` and `X-Account-Access-Token: <access
 * token>` for the same user, and only ever changes that user's account: there
 * is no account ID in the path or body to point at anyone else.
 */
@Controller('account')
@UseGuards(AccountGuard, AccountAccessGuard)
export class SettingsController {
  constructor(
    private readonly settings: AccountSettingsService,
    private readonly deletion: AccountDeletionService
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
    const { accessToken } = caller(req);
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
    await this.deletion.deleteAccount(account, accessToken, body.confirmEmail);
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
