import { describe, expect, it, vi } from 'vitest';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import {
  ConfirmForgotPasswordCommand,
  ConfirmSignUpCommand,
  ForgotPasswordCommand,
  InitiateAuthCommand,
  ResendConfirmationCodeCommand,
  RevokeTokenCommand,
  SignUpCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  AccountsService,
  CognitoClientLike,
  secretHash,
} from './accounts.service.js';
import { CognitoConfig } from '../config/accounts.config.js';

const CONFIG: CognitoConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool1',
  clientId: 'client-id',
  clientSecret: 'client-secret',
};

function cognitoError(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function fakeIdToken(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b64({ alg: 'RS256', kid: 'k' })}.${b64(claims)}.sig`;
}

function setup(respond: (command: unknown) => unknown = () => ({})) {
  const send = vi.fn(async (command: unknown) => respond(command));
  const client: CognitoClientLike = { send };
  return { service: new AccountsService(CONFIG, client), send };
}

function sent<T>(send: ReturnType<typeof vi.fn>, index = 0): T {
  return send.mock.calls[index]?.[0] as T;
}

describe('AccountsService', () => {
  it('computes the Cognito SECRET_HASH from username + client ID', () => {
    const expected = createHmac('sha256', 'client-secret')
      .update('ada@example.com' + 'client-id')
      .digest('base64');
    expect(secretHash(CONFIG, 'ada@example.com')).toBe(expected);
  });

  it('signs up with a normalised email, display name and secret hash', async () => {
    const { service, send } = setup(() => ({
      CodeDeliveryDetails: { Destination: 'a***@e***' },
    }));

    await expect(
      service.signUp('  Ada@Example.com ', 'Passw0rd!', 'Ada')
    ).resolves.toEqual({ destination: 'a***@e***' });

    const command = sent<SignUpCommand>(send);
    expect(command).toBeInstanceOf(SignUpCommand);
    expect(command.input).toEqual({
      ClientId: 'client-id',
      SecretHash: secretHash(CONFIG, 'ada@example.com'),
      Username: 'ada@example.com',
      Password: 'Passw0rd!',
      UserAttributes: [
        { Name: 'email', Value: 'ada@example.com' },
        { Name: 'name', Value: 'Ada' },
      ],
    });
  });

  it('omits the name attribute when no display name is given', async () => {
    const { service, send } = setup();
    await service.signUp('ada@example.com', 'Passw0rd!');
    expect(sent<SignUpCommand>(send).input.UserAttributes).toEqual([
      { Name: 'email', Value: 'ada@example.com' },
    ]);
  });

  it('confirms, resends, starts and finishes a password reset', async () => {
    const { service, send } = setup();
    await service.confirmSignUp('ada@example.com', '123456');
    await service.resendCode('ada@example.com');
    await service.forgotPassword('ada@example.com');
    await service.resetPassword('ada@example.com', '654321', 'N3wPassword');

    expect(sent<ConfirmSignUpCommand>(send, 0)).toBeInstanceOf(
      ConfirmSignUpCommand
    );
    expect(sent<ConfirmSignUpCommand>(send, 0).input).toMatchObject({
      ConfirmationCode: '123456',
      SecretHash: secretHash(CONFIG, 'ada@example.com'),
    });
    expect(sent(send, 1)).toBeInstanceOf(ResendConfirmationCodeCommand);
    expect(sent(send, 2)).toBeInstanceOf(ForgotPasswordCommand);
    expect(sent<ConfirmForgotPasswordCommand>(send, 3)).toBeInstanceOf(
      ConfirmForgotPasswordCommand
    );
    expect(sent<ConfirmForgotPasswordCommand>(send, 3).input).toMatchObject({
      ConfirmationCode: '654321',
      Password: 'N3wPassword',
    });
  });

  it('logs in with USER_PASSWORD_AUTH and returns the tokens and user', async () => {
    // Default token lifetime: 15 minutes.
    const exp = Math.floor(Date.now() / 1000) + 900;
    const idToken = fakeIdToken({
      sub: 'sub-1',
      'cognito:username': 'sub-1',
      email: 'ada@example.com',
      name: 'Ada',
      'custom:theme': 'dark',
      // #120: the user turned long-clone emails off.
      'custom:notify_long': 'off',
      exp,
    });
    const { service, send } = setup(() => ({
      AuthenticationResult: {
        IdToken: idToken,
        AccessToken: 'access',
        RefreshToken: 'refresh',
        ExpiresIn: 900,
      },
    }));

    const session = await service.logIn('Ada@example.com', 'Passw0rd!');

    expect(session).toEqual({
      idToken,
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: new Date(exp * 1000).toISOString(),
      user: {
        sub: 'sub-1',
        username: 'sub-1',
        email: 'ada@example.com',
        name: 'Ada',
        theme: 'dark',
        notifyLongClones: false,
      },
    });
    const command = sent<InitiateAuthCommand>(send);
    expect(command.input).toEqual({
      ClientId: 'client-id',
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: {
        USERNAME: 'ada@example.com',
        PASSWORD: 'Passw0rd!',
        SECRET_HASH: secretHash(CONFIG, 'ada@example.com'),
      },
    });
  });

  it('refreshes with the cognito:username in the secret hash and no new refresh token', async () => {
    const idToken = fakeIdToken({
      sub: 'sub-1',
      'cognito:username': 'sub-1',
      exp: 2_000_000_000,
    });
    const { service, send } = setup(() => ({
      AuthenticationResult: { IdToken: idToken, ExpiresIn: 900 },
    }));

    const session = await service.refresh('refresh', 'sub-1');

    expect(session.refreshToken).toBeUndefined();
    expect(sent<InitiateAuthCommand>(send).input).toEqual({
      ClientId: 'client-id',
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: {
        REFRESH_TOKEN: 'refresh',
        SECRET_HASH: secretHash(CONFIG, 'sub-1'),
      },
    });
  });

  it('falls back to ExpiresIn when the ID token has no exp claim', async () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const idToken = fakeIdToken({
        sub: 'sub-1',
        'cognito:username': 'sub-1',
      });
      const { service } = setup(() => ({
        AuthenticationResult: {
          IdToken: idToken,
          RefreshToken: 'r',
          ExpiresIn: 900,
        },
      }));
      const session = await service.logIn('ada@example.com', 'x');
      expect(session.expiresAt).toBe(new Date(now + 15 * 60_000).toISOString());
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses a login that ends in a challenge', async () => {
    const { service } = setup(() => ({
      ChallengeName: 'NEW_PASSWORD_REQUIRED',
    }));
    await expect(service.logIn('ada@example.com', 'x')).rejects.toBeInstanceOf(
      ForbiddenException
    );
  });

  it('revokes the refresh token on logout and never fails the browser', async () => {
    const { service, send } = setup(() => {
      throw cognitoError('UnsupportedTokenTypeException');
    });
    await expect(service.logOut('refresh')).resolves.toBeUndefined();
    const command = sent<RevokeTokenCommand>(send);
    expect(command).toBeInstanceOf(RevokeTokenCommand);
    expect(command.input).toEqual({
      ClientId: 'client-id',
      ClientSecret: 'client-secret',
      Token: 'refresh',
    });
  });

  it.each([
    ['UsernameExistsException', ConflictException, 409],
    ['InvalidPasswordException', BadRequestException, 400],
    ['CodeMismatchException', BadRequestException, 400],
    ['ExpiredCodeException', BadRequestException, 400],
    ['NotAuthorizedException', UnauthorizedException, 401],
    ['UserNotFoundException', UnauthorizedException, 401],
    ['UserNotConfirmedException', ForbiddenException, 403],
    ['TooManyRequestsException', HttpException, 429],
    ['LimitExceededException', HttpException, 429],
    ['CodeDeliveryFailureException', ServiceUnavailableException, 503],
    ['InternalErrorException', BadGatewayException, 502],
  ])('maps %s to HTTP %s', async (name, type, status) => {
    const { service } = setup(() => {
      throw cognitoError(name);
    });
    const error = await service
      .logIn('ada@example.com', 'x')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(type);
    expect((error as HttpException).getStatus()).toBe(status);
  });

  it('tells the web app when the email is not confirmed yet', async () => {
    const { service } = setup(() => {
      throw cognitoError('UserNotConfirmedException');
    });
    const error = (await service
      .logIn('ada@example.com', 'x')
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getResponse()).toMatchObject({ code: 'UserNotConfirmed' });
  });

  it('explains which password rule failed without echoing the password', async () => {
    const { service } = setup(() => {
      throw cognitoError(
        'InvalidPasswordException',
        'Password did not conform with policy: Password must have uppercase characters'
      );
    });
    const error = (await service
      .signUp('ada@example.com', 'weakpassword1')
      .catch((e: unknown) => e)) as HttpException;
    expect(error.message).toBe('Password must have uppercase characters.');
    expect(error.message).not.toContain('weakpassword1');
  });

  it('answers 503 when the pool is not configured', async () => {
    const service = new AccountsService(null);
    expect(service.enabled).toBe(false);
    await expect(service.logIn('ada@example.com', 'x')).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });
});
