import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CognitoIdentityProviderClient,
  DeleteUserAttributesCommand,
  DeleteUserCommand,
  InitiateAuthCommand,
  type InitiateAuthCommandOutput,
  RevokeTokenCommand,
  UpdateUserAttributesCommand,
  type UpdateUserAttributesCommandOutput,
  VerifyUserAttributeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { RateLimitException } from '../auth/rate-limit.exception.js';
import type { AccountClaims } from '../auth/cognito-token-verifier.js';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';
import type { AccountTheme } from '../app/dto/settings.schemas.js';
import {
  NOTIFY_LONG_ATTRIBUTE,
  NOTIFY_LONG_OFF,
  NOTIFY_LONG_ON,
} from '../notifications/notify-recipients.js';
import {
  ACCOUNT_ERROR_CODES,
  CodeDelivery,
  CognitoClientLike,
  normalizeEmail,
  secretHash,
} from './accounts.service.js';

/** The Cognito custom attribute that holds the theme (infrastructure/aws/cognito.tf). */
export const THEME_ATTRIBUTE = 'custom:theme';

/** Error codes of the settings routes (sent as `code` in the error body). */
export const SETTINGS_ERROR_CODES = {
  incorrectPassword: 'IncorrectPassword',
  tooManyPasswordAttempts: 'TooManyPasswordAttempts',
  tooManyEmailChanges: 'TooManyEmailChanges',
  resetRequired: ACCOUNT_ERROR_CODES.resetRequired,
  /** The display name was saved but the theme was not, or the reverse. */
  partiallySaved: 'ProfilePartiallySaved',
} as const;

/** A 429 with `Retry-After` and an error code the settings page reacts to. */
export class SettingsRateLimitException extends RateLimitException {
  constructor(
    message: string,
    retryAfterSeconds: number,
    readonly code: string
  ) {
    super(message, retryAfterSeconds);
  }

  override getResponse(): string | object {
    const body = super.getResponse();
    return typeof body === 'object' ? { ...body, code: this.code } : body;
  }
}

export interface ProfileChanges {
  /** An empty string removes the display name. */
  name?: string;
  theme?: AccountTheme;
  /** "Email me when long clones finish" (#120), stored in `custom:notify_long`. */
  notifyLongClones?: boolean;
}

/**
 * Self-service account changes (#116). Every call uses the user's own access
 * token, so Cognito applies it to that user only and the API Lambda needs no
 * `cognito-idp:Admin*` IAM permission. AccountAccessGuard has already checked
 * that the access token belongs to the same user as the ID token.
 */
@Injectable()
export class AccountSettingsService {
  private readonly logger = new Logger(AccountSettingsService.name);
  private readonly config: CognitoConfig | undefined;
  private client: CognitoClientLike | undefined;

  constructor(config?: CognitoConfig | null, client?: CognitoClientLike) {
    this.config = config === null ? undefined : (config ?? getCognitoConfig());
    this.client = client;
  }

  /**
   * Display name, theme and the long-clone email setting (#120). The ID
   * token shows them after the next refresh.
   *
   * A name, a theme and the email setting are saved in one
   * UpdateUserAttributes call, so they succeed or fail together. Removing
   * the name is a separate DeleteUserAttributes call: it runs first, and if
   * the rest then fails, the error says so (`ProfilePartiallySaved`).
   * Sending the same request again is harmless.
   */
  async updateProfile(
    accessToken: string,
    changes: ProfileChanges
  ): Promise<void> {
    const client = this.ready();
    const removeName = changes.name === '';
    const attributes: { Name: string; Value: string }[] = [];
    if (changes.name) attributes.push({ Name: 'name', Value: changes.name });
    if (changes.theme) {
      attributes.push({ Name: THEME_ATTRIBUTE, Value: changes.theme });
    }
    if (changes.notifyLongClones !== undefined) {
      attributes.push({
        Name: NOTIFY_LONG_ATTRIBUTE,
        Value: changes.notifyLongClones ? NOTIFY_LONG_ON : NOTIFY_LONG_OFF,
      });
    }
    if (removeName) {
      await this.call('updateProfile', () =>
        client.send(
          new DeleteUserAttributesCommand({
            AccessToken: accessToken,
            UserAttributeNames: ['name'],
          })
        )
      );
    }
    if (attributes.length === 0) return;
    try {
      await this.call('updateProfile', () =>
        client.send(
          new UpdateUserAttributesCommand({
            AccessToken: accessToken,
            UserAttributes: attributes,
          })
        )
      );
    } catch (error) {
      if (!removeName || error instanceof RateLimitException) throw error;
      const status =
        error instanceof HttpException
          ? error.getStatus()
          : HttpStatus.BAD_GATEWAY;
      throw new HttpException(
        {
          statusCode: status,
          message:
            'Your display name was removed, but your other changes were not saved. Try again.',
          code: SETTINGS_ERROR_CODES.partiallySaved,
        },
        status
      );
    }
  }

  /**
   * Checks the caller's current password before an email change or account
   * deletion (#116), with the same USER_PASSWORD_AUTH flow and SECRET_HASH
   * as log-in, so the app client needs no new auth flow and the API role no
   * IAM permission. The username comes from the verified ID token, and the
   * user Cognito authenticated must be the caller. The tokens Cognito issues
   * are revoked and never returned.
   *
   * Wrong password: 403 `IncorrectPassword`. Cognito's lockout after repeated
   * failures: 429 `TooManyPasswordAttempts`. The password is never logged.
   */
  async verifyPassword(
    account: AccountClaims,
    password: string
  ): Promise<void> {
    const { config, client } = this.readyWithConfig();
    const username = account.username || account.sub;
    let output: InitiateAuthCommandOutput;
    try {
      output = (await client.send(
        new InitiateAuthCommand({
          ClientId: config.clientId,
          AuthFlow: 'USER_PASSWORD_AUTH',
          AuthParameters: {
            USERNAME: username,
            PASSWORD: password,
            SECRET_HASH: secretHash(config, username),
          },
        })
      )) as InitiateAuthCommandOutput;
    } catch (error) {
      throw this.translatePassword(error);
    }
    if (output.ChallengeName) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Reset your password to continue.',
        code: SETTINGS_ERROR_CODES.resetRequired,
      });
    }
    const result = output.AuthenticationResult;
    const sub = result?.IdToken ? jwtSub(result.IdToken) : undefined;
    if (result?.RefreshToken) {
      await this.revoke(config, client, result.RefreshToken);
    }
    if (!sub) {
      this.logger.error('Cognito returned no ID token for a password check');
      throw new BadGatewayException(
        'The account service had a problem. Try again in a moment.'
      );
    }
    if (sub !== account.sub) {
      // Cannot happen with a username from a verified token; refuse anyway.
      this.logger.warn('Password check authenticated a different user');
      throw incorrectPassword();
    }
  }

  /**
   * Starts an email change: Cognito emails a code to the new address. The
   * pool requires verification before an email update
   * (`attributes_require_verification_before_update`), so the old email stays
   * the account's email, and keeps logging in, until verifyEmail succeeds.
   */
  async changeEmail(accessToken: string, email: string): Promise<CodeDelivery> {
    const client = this.ready();
    const output = (await this.call('changeEmail', () =>
      client.send(
        new UpdateUserAttributesCommand({
          AccessToken: accessToken,
          UserAttributes: [{ Name: 'email', Value: normalizeEmail(email) }],
        })
      )
    )) as UpdateUserAttributesCommandOutput;
    return {
      destination: output.CodeDeliveryDetailsList?.find(
        (detail) => detail.AttributeName === 'email'
      )?.Destination,
    };
  }

  /** Confirms the code; from now on only the new email logs in. */
  async verifyEmail(accessToken: string, code: string): Promise<void> {
    const client = this.ready();
    await this.call('verifyEmail', () =>
      client.send(
        new VerifyUserAttributeCommand({
          AccessToken: accessToken,
          AttributeName: 'email',
          Code: code,
        })
      )
    );
  }

  /**
   * Deletes the Cognito user, which frees the email for a new sign-up and
   * invalidates the user's refresh tokens. A user that is already gone counts
   * as deleted, so a retried account deletion still succeeds.
   */
  async deleteUser(accessToken: string): Promise<void> {
    const client = this.ready();
    try {
      await client.send(new DeleteUserCommand({ AccessToken: accessToken }));
    } catch (error) {
      if (errorName(error) === 'UserNotFoundException') return;
      throw this.translate('deleteUser', error);
    }
  }

  private ready(): CognitoClientLike {
    return this.readyWithConfig().client;
  }

  private readyWithConfig(): {
    config: CognitoConfig;
    client: CognitoClientLike;
  } {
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

  /** Ends the extra login a password check created. Best effort. */
  private async revoke(
    config: CognitoConfig,
    client: CognitoClientLike,
    refreshToken: string
  ): Promise<void> {
    try {
      await client.send(
        new RevokeTokenCommand({
          ClientId: config.clientId,
          ClientSecret: config.clientSecret,
          Token: refreshToken,
        })
      );
    } catch (error) {
      this.logger.warn(
        `Revoking a password-check token failed: ${errorName(error)}`
      );
    }
  }

  /** Cognito errors from a password check. Never echoes the password. */
  private translatePassword(error: unknown): HttpException {
    const name = errorName(error);
    switch (name) {
      case 'NotAuthorizedException':
        // Cognito answers "Password attempts exceeded" with the same name
        // once it locks the user out for a while.
        if (/attempts exceeded/i.test(errorMessage(error))) {
          return new SettingsRateLimitException(
            'Too many password attempts. Wait a few minutes and try again.',
            900,
            SETTINGS_ERROR_CODES.tooManyPasswordAttempts
          );
        }
        return incorrectPassword();
      case 'PasswordResetRequiredException':
        return new ForbiddenException({
          statusCode: 403,
          message: 'Reset your password to continue.',
          code: SETTINGS_ERROR_CODES.resetRequired,
        });
      case 'LimitExceededException':
      case 'TooManyRequestsException':
      case 'TooManyFailedAttemptsException':
        return new SettingsRateLimitException(
          'Too many password attempts. Wait a few minutes and try again.',
          900,
          SETTINGS_ERROR_CODES.tooManyPasswordAttempts
        );
      default:
        return this.translate('verifyPassword', error);
    }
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

  /** Maps Cognito errors to messages the settings page shows as they are. */
  private translate(operation: string, error: unknown): HttpException {
    const name = errorName(error);
    switch (name) {
      case 'AliasExistsException':
        return new ConflictException(
          'Another account already uses this email.'
        );
      case 'CodeMismatchException':
        return new BadRequestException(
          'That code is not right. Check the email and try again.'
        );
      case 'ExpiredCodeException':
        return new BadRequestException(
          'That code has expired. Ask for a new one.'
        );
      case 'NotAuthorizedException':
      case 'UserNotFoundException':
        // A revoked or expired access token, or a user deleted meanwhile.
        return new UnauthorizedException('Your login has ended. Log in again.');
      case 'InvalidParameterException':
        return new BadRequestException('Check the details and try again.');
      case 'LimitExceededException':
      case 'TooManyRequestsException':
      case 'TooManyFailedAttemptsException':
        return new RateLimitException(
          'Too many attempts. Wait a few minutes and try again.',
          900
        );
      case 'CodeDeliveryFailureException':
        return new ServiceUnavailableException(
          'We could not send the email. Try again later.'
        );
      default:
        this.logger.error(`Cognito ${operation} failed: ${name}`);
        return new BadGatewayException(
          'The account service had a problem. Try again in a moment.'
        );
    }
  }
}

function errorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error) {
    return String((error as { name: unknown }).name);
  }
  return 'UnknownError';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

export function incorrectPassword(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    message: 'That password is not right.',
    code: SETTINGS_ERROR_CODES.incorrectPassword,
  });
}

/** `sub` of a token that came straight from Cognito over TLS; read only. */
function jwtSub(token: string): string | undefined {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')
    ) as { sub?: unknown };
    return typeof payload.sub === 'string' ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}
