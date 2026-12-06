import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CognitoIdentityProviderClient,
  DeleteUserAttributesCommand,
  DeleteUserCommand,
  UpdateUserAttributesCommand,
  type UpdateUserAttributesCommandOutput,
  VerifyUserAttributeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { RateLimitException } from '../auth/rate-limit.exception';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config';
import type { AccountTheme } from '../app/dto/settings.schemas';
import {
  CodeDelivery,
  CognitoClientLike,
  normalizeEmail,
} from './accounts.service';

/** The Cognito custom attribute that holds the theme (infrastructure/aws/cognito.tf). */
export const THEME_ATTRIBUTE = 'custom:theme';

export interface ProfileChanges {
  /** An empty string removes the display name. */
  name?: string;
  theme?: AccountTheme;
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

  /** Display name and theme. The ID token shows them after the next refresh. */
  async updateProfile(
    accessToken: string,
    changes: ProfileChanges
  ): Promise<void> {
    const client = this.ready();
    const attributes: { Name: string; Value: string }[] = [];
    if (changes.name) attributes.push({ Name: 'name', Value: changes.name });
    if (changes.theme) {
      attributes.push({ Name: THEME_ATTRIBUTE, Value: changes.theme });
    }
    if (attributes.length > 0) {
      await this.call('updateProfile', () =>
        client.send(
          new UpdateUserAttributesCommand({
            AccessToken: accessToken,
            UserAttributes: attributes,
          })
        )
      );
    }
    if (changes.name === '') {
      await this.call('updateProfile', () =>
        client.send(
          new DeleteUserAttributesCommand({
            AccessToken: accessToken,
            UserAttributeNames: ['name'],
          })
        )
      );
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
    if (!this.config) {
      throw new ServiceUnavailableException(
        'Accounts are not configured on this deployment'
      );
    }
    this.client ??= new CognitoIdentityProviderClient({
      region: this.config.region,
    });
    return this.client;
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
