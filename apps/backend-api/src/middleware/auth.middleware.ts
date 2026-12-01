import { ExecutionContext, Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    roles?: string[];
    permissions?: string[];
    /** Browser tab identity when the caller used a web-session JWT (#58). */
    webSessionId?: string;
  };
}

/** API keys are still accepted with the legacy Authorization header forms. */
export function validateApiKey(apiKey: string): boolean {
  return (
    apiKey.length > 10 &&
    (apiKey.startsWith('sk_') || apiKey.startsWith('ek_') || apiKey.startsWith('vc_'))
  );
}

export function extractApiKeyUserInfo(apiKey: string): NonNullable<AuthenticatedRequest['user']> {
  if (apiKey.startsWith('sk_')) {
    return {
      id: `service_${apiKey.substring(3, 13)}`,
      roles: ['service'],
      permissions: ['voice.clone', 'voice.read', 'voice.list'],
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
    // x-api-key is accepted as well as the legacy Authorization forms. Web
    // session JWTs only have the dedicated guard on the four browser routes.
    const xApiKey = headerString(req.headers['x-api-key']);
    const authHeader = req.headers.authorization;
    let apiKey: string | undefined;

    if (xApiKey) {
      apiKey = xApiKey;
    } else if (authHeader) {
      const [scheme, token] = authHeader.split(' ');
      if (scheme && token && /^(Bearer|ApiKey)$/i.test(scheme)) {
        apiKey = token;
      }
    }

    if (!apiKey) {
      this.logger.warn(`Unauthorized access attempt to ${req.method} ${req.path} from IP: ${req.ip}`);
      // Keep the original message for a malformed Authorization header so API
      // clients that parse it still see the same response as before (#58).
      const malformedAuthorization =
        !xApiKey &&
        authHeader !== undefined &&
        !/^(Bearer|ApiKey)\s+\S+/.test(authHeader);
      res.status(401).json({
        status: 'error',
        message: malformedAuthorization
          ? 'Invalid authorization header format. Expected: "Bearer <api-key>" or "ApiKey <api-key>"'
          : 'Authentication required. Please provide an API key.',
      });
      return;
    }

    if (!validateApiKey(apiKey)) {
      // A signed web token reaches this middleware on admin and convenience
      // routes. It is deliberately not a credential there.
      this.logger.warn(`Invalid API key attempt for ${req.method} ${req.path}`);
      res.status(401).json({
        status: 'error',
        message: 'Invalid API key',
      });
      return;
    }

    const userInfo = extractApiKeyUserInfo(apiKey);
    req.user = userInfo;

    this.logger.debug(`Authenticated request from user ${userInfo.id} to ${req.method} ${req.path}`);
    next();
  }
}

// Decorator for requiring specific roles
export function RequireRoles(...roles: string[]) {
  return function (target: any, propertyKey: string, descriptor: PropertyDescriptor) {
    const originalMethod = descriptor.value;
    
    descriptor.value = async function (...args: any[]) {
      const req = args[0] as AuthenticatedRequest;
      
      if (!req.user) {
        throw new Error('User not authenticated');
      }
      
      const userRoles = req.user.roles || [];
      const hasRequiredRole = roles.some(role => userRoles.includes(role));
      
      if (!hasRequiredRole) {
        const logger = new Logger(target.constructor.name);
        logger.warn(`User ${req.user.id} attempted to access ${propertyKey} without required roles: ${roles.join(', ')}`);
        
        throw new Error(`Insufficient permissions. Required roles: ${roles.join(', ')}`);
      }
      
      return originalMethod.apply(this, args);
    };
    
    return descriptor;
  };
}

// Decorator for requiring specific permissions
export function RequirePermissions(...permissions: string[]) {
  return function (target: any, propertyKey: string, descriptor: PropertyDescriptor) {
    const originalMethod = descriptor.value;
    
    descriptor.value = async function (...args: any[]) {
      const req = args[0] as AuthenticatedRequest;
      
      if (!req.user) {
        throw new Error('User not authenticated');
      }
      
      const userPermissions = req.user.permissions || [];
      const hasRequiredPermission = permissions.every(permission => userPermissions.includes(permission));
      
      if (!hasRequiredPermission) {
        const logger = new Logger(target.constructor.name);
        logger.warn(`User ${req.user.id} attempted to access ${propertyKey} without required permissions: ${permissions.join(', ')}`);
        
        throw new Error(`Insufficient permissions. Required: ${permissions.join(', ')}`);
      }
      
      return originalMethod.apply(this, args);
    };
    
    return descriptor;
  };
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
