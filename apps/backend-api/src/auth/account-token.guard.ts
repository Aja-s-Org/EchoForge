import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthenticatedRequest, headerString } from '../middleware/auth.middleware.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountTokenVerifier,
} from './cognito-token-verifier.js';

/**
 * Carries the logged-in account's Cognito ID token on the clone route (#118).
 * `Authorization` already holds the tab's web-session token there, so the ID
 * token travels in its own header as the bare JWT (no `Bearer` prefix).
 */
export const ACCOUNT_TOKEN_HEADER = 'x-account-token';

/** Error code the web app can react to when its ID token is refused. */
export const ACCOUNT_TOKEN_INVALID_CODE = 'AccountTokenInvalid';

/**
 * Optional account on top of a web session (#118). Runs after WebApiKeyGuard:
 *
 * - No `X-Account-Token` header: nothing changes (an anonymous clone).
 * - Header present on a web-session request: it must be a valid ID token
 *   from our user pool, or the request is refused with 401. A bad token is
 *   never silently ignored, so a logged-in user's clone can't quietly miss
 *   their history.
 * - API-key requests: the header is ignored and API-key behaviour is
 *   unchanged; only clones started from the web app get an owner.
 */
@Injectable()
export class AccountTokenGuard implements CanActivate {
  constructor(
    @Inject(ACCOUNT_TOKEN_VERIFIER)
    private readonly verifier: AccountTokenVerifier
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.user?.webSessionId) return true;

    const raw = headerString(request.headers[ACCOUNT_TOKEN_HEADER]);
    if (raw === undefined) return true;

    const token = raw.trim();
    const claims =
      token.split('.').length === 3 ? await this.verifier.verify(token) : null;
    if (!claims) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Your login has ended. Log in again to save clones to your history.',
        code: ACCOUNT_TOKEN_INVALID_CODE,
      });
    }
    request.user.account = claims;
    return true;
  }
}
