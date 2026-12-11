import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';

export const REQUIRED_ROLES_KEY = 'echoforge:required-roles';
export const REQUIRED_PERMISSIONS_KEY = 'echoforge:required-permissions';

/** The caller needs at least one of these roles. */
export const RequireRoles = (...roles: string[]) =>
  SetMetadata(REQUIRED_ROLES_KEY, roles);

/** The caller needs every one of these permissions. */
export const RequirePermissions = (...permissions: string[]) =>
  SetMetadata(REQUIRED_PERMISSIONS_KEY, permissions);

/**
 * Enforces `@RequireRoles` and `@RequirePermissions`. It reads the caller from
 * the request in the ExecutionContext (set by AuthMiddleware or
 * WebApiKeyGuard), so handlers do not need a `@Req()` parameter. Failed checks
 * are 401/403 responses, never a 500.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  private readonly logger = new Logger(RolesGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const roles = this.reflector.getAllAndOverride<string[] | undefined>(
      REQUIRED_ROLES_KEY,
      targets,
    );
    const permissions = this.reflector.getAllAndOverride<string[] | undefined>(
      REQUIRED_PERMISSIONS_KEY,
      targets,
    );
    if (!roles?.length && !permissions?.length) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.user;
    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const route = `${request.method} ${request.path}`;
    if (roles?.length && !roles.some((role) => user.roles?.includes(role))) {
      this.logger.warn(`User ${user.id} lacks a required role for ${route}`);
      throw new ForbiddenException(
        `Insufficient permissions. Required roles: ${roles.join(', ')}`,
      );
    }

    if (
      permissions?.length &&
      !permissions.every((permission) => user.permissions?.includes(permission))
    ) {
      this.logger.warn(`User ${user.id} lacks a required permission for ${route}`);
      throw new ForbiddenException(
        `Insufficient permissions. Required: ${permissions.join(', ')}`,
      );
    }

    return true;
  }
}
