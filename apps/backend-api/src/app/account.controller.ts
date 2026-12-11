import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AccountGuard } from '../auth/account.guard.js';
import { isAdmin } from '../auth/admin-role.js';
import { TurnstileService } from '../auth/turnstile.service.js';
import {
  AccountSession,
  AccountsService,
  CodeDelivery,
} from '../accounts/accounts.service.js';
import { isAccountsTurnstileRequired } from '../config/accounts.config.js';
import {
  clientIpFromRequest,
  ClientRequestLike,
} from '../config/trust-proxy.config.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  ConfirmSignUpDto,
  ConfirmSignUpSchema,
  ForgotPasswordDto,
  ForgotPasswordSchema,
  LogInDto,
  LogInSchema,
  LogOutDto,
  LogOutSchema,
  RefreshDto,
  RefreshSchema,
  ResendCodeDto,
  ResendCodeSchema,
  ResetPasswordDto,
  ResetPasswordSchema,
  SignUpDto,
  SignUpSchema,
} from './dto/account.schemas.js';

/** Turnstile widget actions; a token minted for one is refused by the others. */
export const ACCOUNT_TURNSTILE_ACTIONS = {
  signUp: 'sign-up',
  logIn: 'log-in',
  forgotPassword: 'forgot-password',
  resendCode: 'resend-code',
} as const;

/**
 * Email-and-password accounts (#114). The browser never talks to Cognito
 * directly: every call that can create an account, try a password or send an
 * email passes a Turnstile check here first, and only this API holds the app
 * client secret Cognito requires for those calls.
 */
@Controller('auth')
export class AccountController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly turnstile: TurnstileService
  ) {}

  @Post('sign-up')
  @HttpCode(200)
  async signUp(
    @Body(new ZodValidationPipe(SignUpSchema)) body: SignUpDto,
    @Req() req: ClientRequestLike
  ): Promise<CodeDelivery> {
    await this.checkHuman(
      body.turnstileToken,
      req,
      ACCOUNT_TURNSTILE_ACTIONS.signUp
    );
    return this.accounts.signUp(body.email, body.password, body.displayName);
  }

  @Post('confirm')
  @HttpCode(204)
  async confirm(
    @Body(new ZodValidationPipe(ConfirmSignUpSchema)) body: ConfirmSignUpDto
  ): Promise<void> {
    await this.accounts.confirmSignUp(body.email, body.code);
  }

  @Post('resend-code')
  @HttpCode(200)
  async resendCode(
    @Body(new ZodValidationPipe(ResendCodeSchema)) body: ResendCodeDto,
    @Req() req: ClientRequestLike
  ): Promise<CodeDelivery> {
    // Each resend is an email from Cognito's small daily allowance.
    await this.checkHuman(
      body.turnstileToken,
      req,
      ACCOUNT_TURNSTILE_ACTIONS.resendCode
    );
    return this.accounts.resendCode(body.email);
  }

  @Post('log-in')
  @HttpCode(200)
  async logIn(
    @Body(new ZodValidationPipe(LogInSchema)) body: LogInDto,
    @Req() req: ClientRequestLike
  ): Promise<AccountSession> {
    await this.checkHuman(
      body.turnstileToken,
      req,
      ACCOUNT_TURNSTILE_ACTIONS.logIn
    );
    return this.accounts.logIn(body.email, body.password);
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Body(new ZodValidationPipe(RefreshSchema)) body: RefreshDto
  ): Promise<AccountSession> {
    return this.accounts.refresh(body.refreshToken, body.username);
  }

  @Post('forgot-password')
  @HttpCode(200)
  async forgotPassword(
    @Body(new ZodValidationPipe(ForgotPasswordSchema)) body: ForgotPasswordDto,
    @Req() req: ClientRequestLike
  ): Promise<CodeDelivery> {
    await this.checkHuman(
      body.turnstileToken,
      req,
      ACCOUNT_TURNSTILE_ACTIONS.forgotPassword
    );
    return this.accounts.forgotPassword(body.email);
  }

  @Post('reset-password')
  @HttpCode(204)
  async resetPassword(
    @Body(new ZodValidationPipe(ResetPasswordSchema)) body: ResetPasswordDto
  ): Promise<void> {
    await this.accounts.resetPassword(body.email, body.code, body.password);
  }

  @Post('log-out')
  @HttpCode(204)
  async logOut(
    @Body(new ZodValidationPipe(LogOutSchema)) body: LogOutDto
  ): Promise<void> {
    await this.accounts.logOut(body.refreshToken);
  }

  /** The logged-in user, from their verified ID token. */
  @Get('me')
  @UseGuards(AccountGuard)
  me(@Req() req: AuthenticatedRequest) {
    const account = req.user?.account;
    return {
      sub: account?.sub,
      email: account?.email,
      name: account?.name,
      theme: account?.theme,
      // "Email me when long clones finish" (#120); on unless turned off.
      notifyLongClones: account?.notifyLongClones !== false,
      // Member of the Cognito `admin` group (#117).
      admin: isAdmin(account),
    };
  }

  private async checkHuman(
    token: string | undefined,
    req: ClientRequestLike,
    action: string
  ): Promise<void> {
    // Fail before spending the single-use Turnstile token.
    if (!this.accounts.enabled) {
      throw new ServiceUnavailableException(
        'Accounts are not configured on this deployment'
      );
    }
    // Fail closed: not WEB_SESSION_REQUIRE_TURNSTILE, see the config helper.
    await this.turnstile.assertHuman(token, {
      clientIp: clientIpFromRequest(req),
      expectedAction: action,
      required: isAccountsTurnstileRequired(),
    });
  }
}
