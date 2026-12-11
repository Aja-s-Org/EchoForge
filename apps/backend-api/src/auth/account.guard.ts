import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountTokenVerifier,
} from './cognito-token-verifier.js';

/**
 * Requires a logged-in user: `Authorization: Bearer <Cognito ID token>` (#114).
 * Stateless: the token is checked against the pool's JWKS on every request.
 * API keys and anonymous web-session tokens are not accounts and are refused
 * here; the routes that accept those keep their own guard and middleware.
 */
@Injectable()
export class AccountGuard implements CanActivate {
  constructor(
    @Inject(ACCOUNT_TOKEN_VERIFIER)
    private readonly verifier: AccountTokenVerifier
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(request.headers.authorization);
    const claims = token ? await this.verifier.verify(token) : null;
    if (!claims) {
      throw new UnauthorizedException('Log in to continue');
    }
    request.user = {
      id: `account_${claims.sub}`,
      email: claims.email,
      roles: ['account'],
      permissions: [],
      account: claims,
    };
    return true;
  }
}

function bearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const [scheme, token, extra] = authorization.split(' ');
  if (!scheme || !token || extra !== undefined || !/^Bearer$/i.test(scheme)) {
    return undefined;
  }
  // Cognito ID tokens are JWS compact tokens; anything else (an API key) is
  // refused without a JWKS lookup.
  return token.split('.').length === 3 ? token : undefined;
}
