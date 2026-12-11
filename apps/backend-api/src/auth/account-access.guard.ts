import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthenticatedRequest,
  headerString,
} from '../middleware/auth.middleware.js';
import {
  ACCOUNT_ACCESS_TOKEN_VERIFIER,
  AccountAccessTokenVerifier,
} from './cognito-access-token-verifier.js';

/**
 * The account's Cognito access token on the settings routes (#116), as the
 * bare JWT. `Authorization` carries the ID token as on every account route.
 */
export const ACCOUNT_ACCESS_TOKEN_HEADER = 'x-account-access-token';

export interface AccountAccessRequest extends AuthenticatedRequest {
  /** Set by AccountAccessGuard: an access token for `user.account.sub`. */
  accountAccessToken?: string;
}

/**
 * Runs after AccountGuard. Requires an access token for the same user as the
 * verified ID token, so a settings call can only ever change the caller's
 * own account: Cognito applies UpdateUserAttributes, VerifyUserAttribute and
 * DeleteUser to whoever the access token belongs to.
 */
@Injectable()
export class AccountAccessGuard implements CanActivate {
  constructor(
    @Inject(ACCOUNT_ACCESS_TOKEN_VERIFIER)
    private readonly verifier: AccountAccessTokenVerifier
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AccountAccessRequest>();
    const sub = request.user?.account?.sub;
    const token = headerString(
      request.headers[ACCOUNT_ACCESS_TOKEN_HEADER]
    )?.trim();
    const tokenSub =
      sub && token && token.split('.').length === 3
        ? await this.verifier.verify(token)
        : null;
    if (!sub || !tokenSub || tokenSub !== sub) {
      throw new UnauthorizedException('Log in again to change your account');
    }
    request.accountAccessToken = token;
    return true;
  }
}
