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
import { WebSessionService } from '../auth/web-session.service';
import { ACCOUNT_TOKEN_HEADER } from '../auth/account-token.guard';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountTokenVerifier,
} from '../auth/cognito-token-verifier';
import { isAdmin } from '../auth/admin-role';
import { headerString } from '../middleware/auth.middleware';
import {
  clientIpFromRequest,
  ClientRequestLike,
} from '../config/trust-proxy.config';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import {
  RefreshWebSessionDto,
  RefreshWebSessionSchema,
  WebSessionDto,
  WebSessionSchema,
} from './dto/web-session.schemas';

type ClientRequest = ClientRequestLike;

@Controller('web')
export class WebSessionController {
  constructor(
    private readonly webSessions: WebSessionService,
    @Optional()
    @Inject(ACCOUNT_TOKEN_VERIFIER)
    private readonly accountTokens?: AccountTokenVerifier,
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
    return isAdmin(await this.accountTokens.verify(token));
  }
}
