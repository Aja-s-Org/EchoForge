import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CognitoIdentityProviderClient,
  ConfirmForgotPasswordCommand,
  ConfirmSignUpCommand,
  ForgotPasswordCommand,
  InitiateAuthCommand,
  type InitiateAuthCommandOutput,
  ResendConfirmationCodeCommand,
  RevokeTokenCommand,
  SignUpCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createHmac } from 'crypto';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';
import { RateLimitException } from '../auth/rate-limit.exception.js';
import { isAdmin } from '../auth/admin-role.js';
import {
  NOTIFY_LONG_ATTRIBUTE,
  notifyLongClonesFrom,
} from '../notifications/notify-recipients.js';

/** The subset of the SDK client the service uses; replaced in tests. */
export interface CognitoClientLike {
  send(command: unknown): Promise<unknown>;
}

export const COGNITO_CLIENT = Symbol('COGNITO_CLIENT');

export interface AccountUser {
  sub: string;
  email?: string;
  name?: string;
  /** `custom:theme` (#116): light, dark or system. */
  theme?: string;
  /** `custom:notify_long` (#120): long-clone emails, on unless turned off. */
  notifyLongClones: boolean;
  username: string;
  /** True for members of the `admin` group (#117); a UI hint only. */
  admin?: boolean;
}

export interface AccountSession {
  idToken: string;
  /** Sent only to the settings routes, which change the user in Cognito (#116). */
  accessToken?: string;
  /** Returned at login only; refreshes reuse the one the browser holds. */
  refreshToken?: string;
  /** ISO time the ID token expires. */
  expiresAt: string;
  user: AccountUser;
}

export interface CodeDelivery {
  /** Masked address the code went to, e.g. `a***@e***`. */
  destination?: string;
}

/** Error codes the web app reacts to (sent as `code` in the error body). */
export const ACCOUNT_ERROR_CODES = {
  notConfirmed: 'UserNotConfirmed',
  resetRequired: 'PasswordResetRequired',
} as const;

/**
 * Talks to the Cognito user pool for the browser (#114). The app client has a
 * secret that only this API knows, so Cognito refuses sign-up, log-in and
 * password-reset calls that don't come through these routes; that is what
 * makes the Turnstile check in AccountController impossible to skip.
 *
 * Nothing is stored here: Cognito holds the accounts, and the browser holds
 * its tokens.
 */
@Injectable()
export class AccountsService {
  private readonly logger = new Logger(AccountsService.name);
  private readonly config: CognitoConfig | undefined;
  private client: CognitoClientLike | undefined;

  constructor(config?: CognitoConfig | null, client?: CognitoClientLike) {
    this.config = config === null ? undefined : (config ?? getCognitoConfig());
    this.client = client;
  }

  get enabled(): boolean {
    return this.config !== undefined;
  }

  async signUp(
    email: string,
    password: string,
    displayName?: string
  ): Promise<CodeDelivery> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    const attributes = [{ Name: 'email', Value: username }];
    if (displayName) attributes.push({ Name: 'name', Value: displayName });
    const output = (await this.call('signUp', () =>
      client.send(
        new SignUpCommand({
          ClientId: config.clientId,
          SecretHash: secretHash(config, username),
          Username: username,
          Password: password,
          UserAttributes: attributes,
        })
      )
    )) as { CodeDeliveryDetails?: { Destination?: string } };
    return { destination: output.CodeDeliveryDetails?.Destination };
  }

  async confirmSignUp(email: string, code: string): Promise<void> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    await this.call('confirmSignUp', () =>
      client.send(
        new ConfirmSignUpCommand({
          ClientId: config.clientId,
          SecretHash: secretHash(config, username),
          Username: username,
          ConfirmationCode: code,
        })
      )
    );
  }

  async resendCode(email: string): Promise<CodeDelivery> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    const output = (await this.call('resendCode', () =>
      client.send(
        new ResendConfirmationCodeCommand({
          ClientId: config.clientId,
          SecretHash: secretHash(config, username),
          Username: username,
        })
      )
    )) as { CodeDeliveryDetails?: { Destination?: string } };
    return { destination: output.CodeDeliveryDetails?.Destination };
  }

  async logIn(email: string, password: string): Promise<AccountSession> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    const output = (await this.call('logIn', () =>
      client.send(
        new InitiateAuthCommand({
          ClientId: config.clientId,
          AuthFlow: 'USER_PASSWORD_AUTH',
          AuthParameters: {
            USERNAME: username,
            PASSWORD: password,
            SECRET_HASH: secretHash(config, username),
          },
        })
      )
    )) as InitiateAuthCommandOutput;
    return this.session(output, true);
  }

  /**
   * `username` is the `cognito:username` claim (the account's sub), which
   * Cognito needs for the secret hash on refresh. The browser gets it from the
   * login response.
   */
  async refresh(
    refreshToken: string,
    username: string
  ): Promise<AccountSession> {
    const { config, client } = this.ready();
    const output = (await this.call(
      'refresh',
      () =>
        client.send(
          new InitiateAuthCommand({
            ClientId: config.clientId,
            AuthFlow: 'REFRESH_TOKEN_AUTH',
            AuthParameters: {
              REFRESH_TOKEN: refreshToken,
              SECRET_HASH: secretHash(config, username),
            },
          })
        ),
      'Your session has ended. Log in again.'
    )) as InitiateAuthCommandOutput;
    return this.session(output, false);
  }

  async forgotPassword(email: string): Promise<CodeDelivery> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    const output = (await this.call('forgotPassword', () =>
      client.send(
        new ForgotPasswordCommand({
          ClientId: config.clientId,
          SecretHash: secretHash(config, username),
          Username: username,
        })
      )
    )) as { CodeDeliveryDetails?: { Destination?: string } };
    return { destination: output.CodeDeliveryDetails?.Destination };
  }

  async resetPassword(
    email: string,
    code: string,
    newPassword: string
  ): Promise<void> {
    const { config, client } = this.ready();
    const username = normalizeEmail(email);
    await this.call('resetPassword', () =>
      client.send(
        new ConfirmForgotPasswordCommand({
          ClientId: config.clientId,
          SecretHash: secretHash(config, username),
          Username: username,
          ConfirmationCode: code,
          Password: newPassword,
        })
      )
    );
  }

  /**
   * Revokes the refresh token and the access tokens issued with it. ID tokens
   * already handed out stay valid until they expire (the guard is stateless).
   */
  async logOut(refreshToken: string): Promise<void> {
    const { config, client } = this.ready();
    try {
      await client.send(
        new RevokeTokenCommand({
          ClientId: config.clientId,
          ClientSecret: config.clientSecret,
          Token: refreshToken,
        })
      );
    } catch (error) {
      // Logging out must always succeed for the browser, which forgets its
      // tokens either way. An unknown or already revoked token is not news.
      this.logger.warn(`Token revocation failed: ${errorName(error)}`);
    }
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

  private session(
    output: InitiateAuthCommandOutput,
    includeRefreshToken: boolean
  ): AccountSession {
    if (output.ChallengeName) {
      // Pools created by #114 only issue challenges for users an operator
      // created by hand; they set a password through "Forgot password".
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Reset your password to finish setting up this account.',
        code: ACCOUNT_ERROR_CODES.resetRequired,
      });
    }
    const result = output.AuthenticationResult;
    const idToken = result?.IdToken;
    if (!idToken) {
      this.logger.error('Cognito returned no ID token');
      throw new BadGatewayException('The account service did not answer');
    }
    const claims = decodeJwtPayload(idToken);
    const expiresAt =
      typeof claims['exp'] === 'number'
        ? new Date(claims['exp'] * 1000).toISOString()
        : // The default cognito_id_token_validity_minutes (15).
          new Date(Date.now() + (result.ExpiresIn ?? 900) * 1000).toISOString();
    return {
      idToken,
      ...(result.AccessToken ? { accessToken: result.AccessToken } : {}),
      ...(includeRefreshToken && result.RefreshToken
        ? { refreshToken: result.RefreshToken }
        : {}),
      expiresAt,
      user: {
        sub: String(claims['sub'] ?? ''),
        username: String(claims['cognito:username'] ?? claims['sub'] ?? ''),
        email:
          typeof claims['email'] === 'string' ? claims['email'] : undefined,
        name: typeof claims['name'] === 'string' ? claims['name'] : undefined,
        ...(typeof claims['custom:theme'] === 'string'
          ? { theme: claims['custom:theme'] }
          : {}),
        notifyLongClones: notifyLongClonesFrom(claims[NOTIFY_LONG_ATTRIBUTE]),
        // Only tells the web app to show the admin page (#117); every admin
        // route checks the verified token's groups on the server.
        ...(isAdmin({ groups: tokenGroups(claims) }) ? { admin: true } : {}),
      },
    };
  }

  private async call(
    operation: string,
    send: () => Promise<unknown>,
    notAuthorizedMessage = 'Incorrect email or password.'
  ): Promise<unknown> {
    try {
      return await send();
    } catch (error) {
      throw this.translate(operation, error, notAuthorizedMessage);
    }
  }

  /** Maps Cognito errors to responses the web forms can show as they are. */
  private translate(
    operation: string,
    error: unknown,
    notAuthorizedMessage: string
  ): HttpException {
    const name = errorName(error);
    switch (name) {
      case 'UsernameExistsException':
        return new ConflictException(
          'An account with this email already exists. Log in instead.'
        );
      case 'InvalidPasswordException':
        return new BadRequestException(passwordMessage(error));
      case 'CodeMismatchException':
        return new BadRequestException(
          'That code is not right. Check the email and try again.'
        );
      case 'ExpiredCodeException':
        return new BadRequestException(
          'That code has expired. Ask for a new one.'
        );
      case 'UserNotConfirmedException':
        return new ForbiddenException({
          statusCode: 403,
          message: 'Confirm your email address first. We can send a new code.',
          code: ACCOUNT_ERROR_CODES.notConfirmed,
        });
      case 'PasswordResetRequiredException':
        return new ForbiddenException({
          statusCode: 403,
          message: 'Reset your password to continue.',
          code: ACCOUNT_ERROR_CODES.resetRequired,
        });
      case 'NotAuthorizedException':
      case 'UserNotFoundException':
        if (operation === 'confirmSignUp' || operation === 'resendCode') {
          // Typically "already confirmed".
          return new BadRequestException(
            'This account cannot be confirmed. Try logging in.'
          );
        }
        return new UnauthorizedException(notAuthorizedMessage);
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

/** `cognito:groups` from a decoded (not verified) token payload. */
function tokenGroups(claims: Record<string, unknown>): string[] {
  const groups = claims['cognito:groups'];
  return Array.isArray(groups)
    ? groups.filter((group): group is string => typeof group === 'string')
    : [];
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** SECRET_HASH = Base64(HMAC-SHA256(client secret, username + client ID)). */
export function secretHash(config: CognitoConfig, username: string): string {
  return createHmac('sha256', config.clientSecret)
    .update(username + config.clientId)
    .digest('base64');
}

function errorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error) {
    return String((error as { name: unknown }).name);
  }
  return 'UnknownError';
}

function passwordMessage(error: unknown): string {
  // Cognito's text names the unmet rule, e.g. "Password must have uppercase
  // characters"; it never echoes the password.
  const raw =
    error instanceof Error
      ? error.message.replace(/^Password did not conform with policy: /, '')
      : '';
  return raw ? `${raw.replace(/\.?$/, '.')}` : 'Choose a stronger password.';
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  // Read only: the token comes straight from Cognito over TLS. Requests that
  // present it later are verified by AccountGuard.
  try {
    const payload = token.split('.')[1] ?? '';
    return JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    ) as Record<string, unknown>;
  } catch {
    return {};
  }
}
