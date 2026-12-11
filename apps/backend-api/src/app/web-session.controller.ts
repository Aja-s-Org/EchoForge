import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Optional,
  Post,
  Req,
  UsePipes,
} from '@nestjs/common';
import { WebSessionService } from '../auth/web-session.service.js';
import { ACCOUNT_TOKEN_HEADER } from '../auth/account-token.guard.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountTokenVerifier,
} from '../auth/cognito-token-verifier.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { headerString } from '../middleware/auth.middleware.js';
import {
  clientIpFromRequest,
  ClientRequestLike,
} from '../config/trust-proxy.config.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  RefreshWebSessionDto,
  RefreshWebSessionSchema,
  WebSessionDto,
  WebSessionSchema,
} from './dto/web-session.schemas.js';

type ClientRequest = ClientRequestLike;

@Controller('web')
export class WebSessionController {
  constructor(
    private readonly webSessions: WebSessionService,
    @Optional()
    @Inject(ACCOUNT_TOKEN_VERIFIER)
    private readonly accountTokens: AccountTokenVerifier | undefined,
    private readonly adminAccess: AdminAccessService,
  ) {}

  /**
   * A new tab session. A logged-in browser may send its ID token in
   * `X-Account-Token`: an admin's (#117) skips the per-IP creation limit.
   * Any other token, valid or not, changes nothing.
   */
  @Post('session')
  @HttpCode(200)
  @UsePipes(new ZodValidationPipe(WebSessionSchema))
  async createSession(
    @Body() body: WebSessionDto,
    @Req() req: ClientRequest,
  ) {
    const admin = await this.isAdminRequest(req);
    return admin
      ? this.webSessions.createSession(
          body.turnstileToken,
          clientIpFromRequest(req),
          { admin: true },
        )
      : this.webSessions.createSession(
          body.turnstileToken,
          clientIpFromRequest(req),
        );
  }

  @Post('session/refresh')
  @HttpCode(200)
  @UsePipes(new ZodValidationPipe(RefreshWebSessionSchema))
  async refresh(@Body() body: RefreshWebSessionDto) {
    return this.webSessions.refreshSession(body.token);
  }

  private async isAdminRequest(req: ClientRequest): Promise<boolean> {
    const token = headerString(req.headers?.[ACCOUNT_TOKEN_HEADER])?.trim();
    if (!token || token.split('.').length !== 3 || !this.accountTokens) {
      return false;
    }
    // A disabled admin (#117) is not exempt, even with a valid token.
    return this.adminAccess.isActiveAdmin(await this.accountTokens.verify(token));
  }
}
