import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { NextFunction, Response } from 'express';
import {
  AuthMiddleware,
  AuthenticatedRequest,
  headerString,
  validateApiKey,
} from './auth.middleware.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountTokenVerifier,
} from '../auth/cognito-token-verifier.js';
import { ADMIN_ACCOUNT_PERMISSIONS, ADMIN_ROLE } from '../auth/admin-role.js';
import { AdminAccessService } from '../auth/admin-access.service.js';

/**
 * The routes AdminAuthMiddleware covers: every path under `/voice/admin/`.
 * Written as a named wildcard because path-to-regexp v8 (NestJS 11) no longer
 * accepts a bare `*`; Nest would convert one at runtime with a warning (#157).
 */
export const ADMIN_ROUTES_PATH = 'voice/admin/{*path}';

/**
 * Authentication for `/voice/admin/*` (#117). It accepts what AuthMiddleware
 * accepts (an API key in `x-api-key` or `Authorization`), and also a Cognito
 * ID token as `Authorization: Bearer <token>`, so the web app's admin page
 * can call these routes.
 *
 * A verified ID token always becomes an `account` caller. Only a member of
 * the `admin` group whose account is not disabled (AdminAccessService) also
 * gets the `admin` role and the admin permissions, so RolesGuard answers 403
 * to everyone else. Admin accounts get only `voice.monitor`, enough for the
 * System tab; `/voice/admin/jobs`, which returns raw jobs with their text,
 * stays for `sk_` service keys. Web-session tokens are JWTs too,
 * but they are not from the user pool, so they fail verification and get 401
 * exactly as before.
 */
@Injectable()
export class AdminAuthMiddleware extends AuthMiddleware {
  private readonly adminLogger = new Logger(AdminAuthMiddleware.name);

  constructor(
    @Optional()
    @Inject(ACCOUNT_TOKEN_VERIFIER)
    private readonly verifier: AccountTokenVerifier | undefined,
    private readonly access: AdminAccessService
  ) {
    super();
  }

  override use(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): void | Promise<void> {
    const token = this.accountTokenCandidate(req);
    if (!token || !this.verifier?.enabled) {
      super.use(req, res, next);
      return;
    }
    return this.verifier.verify(token).then(
      async (claims) => {
        if (!claims) {
          super.use(req, res, next);
          return;
        }
        // The group claim outlives a disable until the token expires, so a
        // disabled account's marker (#117) takes the admin role away now.
        const admin = await this.access.isActiveAdmin(claims);
        req.user = {
          id: `account_${claims.sub}`,
          email: claims.email,
          roles: admin ? ['account', ADMIN_ROLE] : ['account'],
          permissions: admin ? [...ADMIN_ACCOUNT_PERMISSIONS] : [],
          account: claims,
        };
        this.adminLogger.debug(
          `Account ${req.user.id} (${admin ? 'admin' : 'not an admin'}) on ${req.method} ${req.path}`
        );
        next();
      },
      (error: unknown) => {
        next(error);
      }
    );
  }

  /**
   * The bearer token, when no valid API key was sent and it looks like a JWT
   * (three dot-separated segments). API keys never have dots.
   */
  private accountTokenCandidate(req: AuthenticatedRequest): string | undefined {
    const xApiKey = headerString(req.headers['x-api-key']);
    if (xApiKey && validateApiKey(xApiKey)) return undefined;
    const authorization = req.headers.authorization;
    if (!authorization) return undefined;
    const [scheme, token, extra] = authorization.split(' ');
    if (!scheme || !token || extra !== undefined || !/^Bearer$/i.test(scheme)) {
      return undefined;
    }
    if (validateApiKey(token)) return undefined;
    return token.split('.').length === 3 ? token : undefined;
  }
}
