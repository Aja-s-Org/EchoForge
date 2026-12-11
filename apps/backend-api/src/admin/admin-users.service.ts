import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminGetUserCommand,
  type AdminGetUserCommandOutput,
  AdminListGroupsForUserCommand,
  type AdminListGroupsForUserCommandOutput,
  AdminUserGlobalSignOutCommand,
  type AttributeType,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  type ListUsersCommandOutput,
  type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CognitoClientLike } from '../accounts/accounts.service.js';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';
import { ADMIN_GROUP } from '../auth/admin-role.js';

/** One account as the admin tools show it (#117). */
export interface AdminUserRecord {
  /** Cognito `sub`; also the user's Cognito username in this pool. */
  sub: string;
  email?: string;
  name?: string;
  /** Cognito UserStatus, e.g. `CONFIRMED` or `UNCONFIRMED`. */
  status: string;
  /** False once an admin disabled the account. */
  enabled: boolean;
  /** ISO sign-up time. */
  createdAt?: string;
}

/** Search results are capped; the admin types more of the email to narrow them. */
export const ADMIN_USER_SEARCH_LIMIT = 20;

/**
 * Cognito admin operations for the admin tools (#117). Unlike the account
 * routes, these act on any user in the pool, so they need IAM permission:
 * the API Lambda's role allows exactly these actions on this pool
 * (infrastructure/aws/cognito.tf). Callers must already have checked the
 * admin role; nothing here does.
 *
 * The pool signs users in by email and gives each a UUID username, which is
 * also their `sub`, so `sub` is passed wherever Cognito asks for a username.
 */
@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);
  private readonly config: CognitoConfig | undefined;
  private client: CognitoClientLike | undefined;

  constructor(config?: CognitoConfig | null, client?: CognitoClientLike) {
    this.config = config === null ? undefined : (config ?? getCognitoConfig());
    this.client = client;
  }

  get enabled(): boolean {
    return this.config !== undefined;
  }

  /** Accounts whose email starts with `emailPrefix` (lowercased). */
  async search(emailPrefix: string): Promise<AdminUserRecord[]> {
    const { config, client } = this.ready();
    const output = (await this.call('ListUsers', () =>
      client.send(
        new ListUsersCommand({
          UserPoolId: config.userPoolId,
          Filter: `email ^= "${escapeFilterValue(emailPrefix.trim().toLowerCase())}"`,
          Limit: ADMIN_USER_SEARCH_LIMIT,
        })
      )
    )) as ListUsersCommandOutput;
    return (output.Users ?? []).flatMap((user) => {
      const record = fromUserType(user);
      return record ? [record] : [];
    });
  }

  /** One account, or null when the pool has no such user. */
  async get(sub: string): Promise<AdminUserRecord | null> {
    const { config, client } = this.ready();
    try {
      const output = (await client.send(
        new AdminGetUserCommand({ UserPoolId: config.userPoolId, Username: sub })
      )) as AdminGetUserCommandOutput;
      return fromAttributes(
        output.UserAttributes,
        output.Username,
        output.UserStatus,
        output.Enabled,
        output.UserCreateDate
      );
    } catch (error) {
      if (errorName(error) === 'UserNotFoundException') return null;
      throw this.translate('AdminGetUser', error);
    }
  }

  /** Like `get`, but a missing user is a 404. */
  async require(sub: string): Promise<AdminUserRecord> {
    const user = await this.get(sub);
    if (!user) throw new NotFoundException('No account with that ID');
    return user;
  }

  /** Whether the account is in the `admin` group. */
  async isAdmin(sub: string): Promise<boolean> {
    const { config, client } = this.ready();
    const output = (await this.call('AdminListGroupsForUser', () =>
      client.send(
        new AdminListGroupsForUserCommand({
          UserPoolId: config.userPoolId,
          Username: sub,
        })
      )
    )) as AdminListGroupsForUserCommandOutput;
    return (output.Groups ?? []).some((group) => group.GroupName === ADMIN_GROUP);
  }

  /**
   * Disable the account, so Cognito refuses its log-ins and refreshes, then
   * sign it out everywhere to revoke its refresh tokens. An ID token the
   * user already holds stays valid until it expires (15 minutes by default).
   */
  async disable(sub: string): Promise<void> {
    const { config, client } = this.ready();
    await this.call('AdminDisableUser', () =>
      client.send(
        new AdminDisableUserCommand({ UserPoolId: config.userPoolId, Username: sub })
      )
    );
    try {
      await client.send(
        new AdminUserGlobalSignOutCommand({
          UserPoolId: config.userPoolId,
          Username: sub,
        })
      );
    } catch (error) {
      // Disabled already blocks refreshes; the sign-out is a bonus.
      this.logger.warn(
        `Global sign-out after disabling an account failed: ${errorName(error)}`
      );
    }
  }

  async enable(sub: string): Promise<void> {
    const { config, client } = this.ready();
    await this.call('AdminEnableUser', () =>
      client.send(
        new AdminEnableUserCommand({ UserPoolId: config.userPoolId, Username: sub })
      )
    );
  }

  private ready(): { config: CognitoConfig; client: CognitoClientLike } {
    if (!this.config) {
      throw new ServiceUnavailableException(
        'Accounts are not configured on this deployment'
      );
    }
    this.client ??= new CognitoIdentityProviderClient({
      region: this.config.region,
    });
    return { config: this.config, client: this.client };
  }

  private async call(
    operation: string,
    send: () => Promise<unknown>
  ): Promise<unknown> {
    try {
      return await send();
    } catch (error) {
      throw this.translate(operation, error);
    }
  }

  private translate(operation: string, error: unknown): Error {
    if (errorName(error) === 'UserNotFoundException') {
      return new NotFoundException('No account with that ID');
    }
    this.logger.error(`Cognito ${operation} failed: ${errorName(error)}`);
    return new BadGatewayException('The account service did not answer');
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

/** ListUsers filter values are double-quoted; escape quotes and backslashes. */
export function escapeFilterValue(value: string): string {
  return value.replace(/["\\]/g, (char) => `\\${char}`);
}

function fromUserType(user: UserType): AdminUserRecord | null {
  return fromAttributes(
    user.Attributes,
    user.Username,
    user.UserStatus,
    user.Enabled,
    user.UserCreateDate
  );
}

function fromAttributes(
  attributes: AttributeType[] | undefined,
  username: string | undefined,
  status: string | undefined,
  enabled: boolean | undefined,
  created: Date | undefined
): AdminUserRecord | null {
  const value = (name: string) =>
    attributes?.find((attribute) => attribute.Name === name)?.Value;
  const sub = value('sub') ?? username;
  if (!sub) return null;
  const email = value('email');
  const name = value('name');
  return {
    sub,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    status: status ?? 'UNKNOWN',
    enabled: enabled !== false,
    ...(created ? { createdAt: new Date(created).toISOString() } : {}),
  };
}
