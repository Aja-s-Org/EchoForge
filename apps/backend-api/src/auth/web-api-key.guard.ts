import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthenticatedRequest,
  extractApiKeyUserInfo,
  headerString,
  validateApiKey,
} from '../middleware/auth.middleware.js';
import { WebSessionService } from './web-session.service.js';

/**
 * Accepts either a normal API key or a signed per-tab web token, but only on
 * the four routes the browser page actually calls (#58). Other routes keep the
 * original API-key middleware and reject web tokens.
 */
@Injectable()
export class WebApiKeyGuard implements CanActivate {
  constructor(private readonly webSessions: WebSessionService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<AuthenticatedRequest>();

    const apiKeyCandidates = [
      headerString(request.headers['x-api-key']),
      this.apiKeyFromAuthorization(request.headers.authorization),
    ];
    const apiKey = apiKeyCandidates.find(
      (candidate): candidate is string => !!candidate && validateApiKey(candidate),
    );
    if (apiKey) {
      request.user = extractApiKeyUserInfo(apiKey);
      return true;
    }

    const webToken = this.webTokenFromAuthorization(
      request.headers.authorization,
    );
    if (webToken) {
      const claims = this.webSessions.verifyToken(webToken);
      if (claims) {
        request.user = {
          id: `web_${claims.sid}`,
          roles: ['web'],
          permissions: ['voice.clone', 'voice.read'],
          webSessionId: claims.sid,
        };
        return true;
      }
    }

    throw new UnauthorizedException('A valid API key or web session is required');
  }

  private apiKeyFromAuthorization(
    authorization: string | undefined,
  ): string | undefined {
    if (!authorization) return undefined;
    const [scheme, token] = authorization.split(' ');
    if (!scheme || !token) return undefined;
    if (!/^(Bearer|ApiKey)$/i.test(scheme)) return undefined;
    // A JWT has three segments; an API key never does.
    return token.split('.').length === 3 ? undefined : token;
  }

  private webTokenFromAuthorization(
    authorization: string | undefined,
  ): string | undefined {
    if (!authorization) return undefined;
    const [scheme, token] = authorization.split(' ');
    if (!scheme || !token || !/^Bearer$/i.test(scheme)) return undefined;
    return token;
  }
}
