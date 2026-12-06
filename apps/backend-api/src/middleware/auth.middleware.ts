import { ExecutionContext, Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { validateApiKey } from '../config/api-key.config';
import type { AccountClaims } from '../auth/cognito-token-verifier';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    roles?: string[];
    permissions?: string[];
    /** Browser tab identity when the caller used a web-session JWT (#58). */
    webSessionId?: string;
    /** Logged-in user, when the caller sent a Cognito ID token (#114). */
    account?: AccountClaims;
  };
}

/** API keys are still accepted with the legacy Authorization header forms. */
export { validateApiKey };

/**
 * Permissions the `/voice/admin/*` routes check. Only `sk_` service keys hold
 * them: those keys are operator credentials listed in Secret Manager. `ek_`,
 * `vc_` and web-session callers never get them.
 */
export const ADMIN_PERMISSIONS = [
  'voice.monitor',
  'voice.cleanup',
  'voice.configure',
] as const;

export function extractApiKeyUserInfo(apiKey: string): NonNullable<AuthenticatedRequest['user']> {
  if (apiKey.startsWith('sk_')) {
    return {
      id: `service_${apiKey.substring(3, 13)}`,
      roles: ['service'],
      permissions: ['voice.clone', 'voice.read', 'voice.list', ...ADMIN_PERMISSIONS],
    };
  }
  if (apiKey.startsWith('ek_')) {
    return {
      id: `external_${apiKey.substring(3, 13)}`,
      roles: ['external'],
      permissions: ['voice.clone', 'voice.read'],
    };
  }
  return {
    id: `voice_${apiKey.substring(3, 13)}`,
    roles: ['voice_user'],
    permissions: ['voice.clone'],
  };
}

export function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AuthMiddleware.name);
  
  use(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    // Try every supported header: a stale or forged x-api-key must not hide a
    // valid key sent in Authorization. Web-only JWTs are handled by the
    // dedicated guard on the four browser routes.
    const xApiKey = headerString(req.headers['x-api-key']);
    const authHeader = req.headers.authorization;
    let authorizationKey: string | undefined;
    if (authHeader) {
      const [scheme, token] = authHeader.split(' ');
      if (scheme && token && /^(Bearer|ApiKey)$/i.test(scheme)) {
        authorizationKey = token;
      }
    }
    const apiKey = [xApiKey, authorizationKey].find(
      (candidate): candidate is string => !!candidate && validateApiKey(candidate),
    );

    if (!apiKey) {
      // A signed web token reaches this middleware on admin and convenience
      // routes. It is deliberately not a credential there.
      this.logger.warn(`Invalid API key attempt for ${req.method} ${req.path}`);
      // Keep the original message for a malformed Authorization header so API
      // clients that parse it still see the same response as before (#58).
      const hasCredential = !!xApiKey || !!authorizationKey;
      const malformedAuthorization =
        !hasCredential &&
        authHeader !== undefined &&
        !/^(Bearer|ApiKey)\s+\S+/.test(authHeader);
      res.status(401).json({
        status: 'error',
        message: hasCredential
          ? 'Invalid API key'
          : malformedAuthorization
            ? 'Invalid authorization header format. Expected: "Bearer <api-key>" or "ApiKey <api-key>"'
            : 'Authentication required. Please provide an API key.',
      });
      return;
    }

    const userInfo = extractApiKeyUserInfo(apiKey);
    req.user = userInfo;

    this.logger.debug(`Authenticated request from user ${userInfo.id} to ${req.method} ${req.path}`);
    next();
  }
}

// Simple guard for use in controllers
export class AuthGuard {
  private readonly logger = new Logger(AuthGuard.name);
  
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    
    if (!request.user) {
      this.logger.warn(`Unauthorized access attempt to ${request.method} ${request.path}`);
      return false;
    }
    
    return true;
  }
}
