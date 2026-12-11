import { describe, expect, it, vi } from 'vitest';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  DeleteUserAttributesCommand,
  DeleteUserCommand,
  InitiateAuthCommand,
  RevokeTokenCommand,
  UpdateUserAttributesCommand,
  VerifyUserAttributeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  AccountSettingsService,
  SETTINGS_ERROR_CODES,
  THEME_ATTRIBUTE,
} from './account-settings.service.js';
import { CognitoClientLike, secretHash } from './accounts.service.js';
import { CognitoConfig } from '../config/accounts.config.js';
import type { AccountClaims } from '../auth/cognito-token-verifier.js';

const CONFIG: CognitoConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool1',
  clientId: 'client-id',
  clientSecret: 'client-secret',
};

function cognitoError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function setup(respond: (command: unknown) => unknown = () => ({})) {
  const send = vi.fn(async (command: unknown) => respond(command));
  const client: CognitoClientLike = { send };
  return { service: new AccountSettingsService(CONFIG, client), send };
}

describe('AccountSettingsService (#116)', () => {
  it('saves the display name and theme with the caller’s access token', async () => {
    const { service, send } = setup();

    await service.updateProfile('access-1', { name: 'Ada', theme: 'dark' });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as UpdateUserAttributesCommand;
    expect(command).toBeInstanceOf(UpdateUserAttributesCommand);
    expect(command.input).toEqual({
      AccessToken: 'access-1',
      UserAttributes: [
        { Name: 'name', Value: 'Ada' },
        { Name: THEME_ATTRIBUTE, Value: 'dark' },
      ],
    });
  });

  it('saves the long-clone email setting as custom:notify_long (#120)', async () => {
    const { service, send } = setup();

    await service.updateProfile('access-1', { notifyLongClones: false });
    await service.updateProfile('access-1', { theme: 'light', notifyLongClones: true });

    expect(send).toHaveBeenCalledTimes(2);
    expect((send.mock.calls[0]?.[0] as UpdateUserAttributesCommand).input).toEqual({
      AccessToken: 'access-1',
      UserAttributes: [{ Name: 'custom:notify_long', Value: 'off' }],
    });
    expect((send.mock.calls[1]?.[0] as UpdateUserAttributesCommand).input).toEqual({
      AccessToken: 'access-1',
      UserAttributes: [
        { Name: THEME_ATTRIBUTE, Value: 'light' },
        { Name: 'custom:notify_long', Value: 'on' },
      ],
    });
  });

  it('removes the display name when it is empty', async () => {
    const { service, send } = setup();

    await service.updateProfile('access-1', { name: '' });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as DeleteUserAttributesCommand;
    expect(command).toBeInstanceOf(DeleteUserAttributesCommand);
    expect(command.input).toEqual({
      AccessToken: 'access-1',
      UserAttributeNames: ['name'],
    });
  });

  it('removes the name before saving the theme, and reports a partial save', async () => {
    const { service, send } = setup((command) => {
      if (command instanceof UpdateUserAttributesCommand) {
        throw cognitoError('InternalErrorException');
      }
      return {};
    });

    const error = await service
      .updateProfile('access-1', { name: '', theme: 'dark' })
      .catch((caught: unknown) => caught);

    expect(send.mock.calls.map(([command]) => command?.constructor)).toEqual([
      DeleteUserAttributesCommand,
      UpdateUserAttributesCommand,
    ]);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(502);
    expect((error as HttpException).getResponse()).toMatchObject({
      code: SETTINGS_ERROR_CODES.partiallySaved,
    });
  });

  it('saves nothing else when removing the name fails', async () => {
    const { service, send } = setup(() => {
      throw cognitoError('InternalErrorException');
    });
    await expect(
      service.updateProfile('access-1', { name: '', theme: 'dark' })
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(send).toHaveBeenCalledTimes(1);
  });

  describe('verifyPassword', () => {
    const ADA: AccountClaims = {
      sub: 'sub-ada',
      username: 'sub-ada',
      email: 'ada@example.com',
      groups: [],
    };
    const idToken = (sub: string) =>
      `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`;

    it('checks the password with log-in’s flow and revokes the tokens it gets', async () => {
      const { service, send } = setup((command) =>
        command instanceof InitiateAuthCommand
          ? {
              AuthenticationResult: {
                IdToken: idToken('sub-ada'),
                AccessToken: 'a',
                RefreshToken: 'refresh-extra',
              },
            }
          : {}
      );

      await expect(
        service.verifyPassword(ADA, 'pw-ada')
      ).resolves.toBeUndefined();

      const auth = send.mock.calls[0]?.[0] as InitiateAuthCommand;
      expect(auth).toBeInstanceOf(InitiateAuthCommand);
      expect(auth.input).toEqual({
        ClientId: 'client-id',
        AuthFlow: 'USER_PASSWORD_AUTH',
        AuthParameters: {
          USERNAME: 'sub-ada',
          PASSWORD: 'pw-ada',
          SECRET_HASH: secretHash(CONFIG, 'sub-ada'),
        },
      });
      const revoke = send.mock.calls[1]?.[0] as RevokeTokenCommand;
      expect(revoke).toBeInstanceOf(RevokeTokenCommand);
      expect(revoke.input.Token).toBe('refresh-extra');
    });

    it('refuses when Cognito authenticated someone else', async () => {
      const { service } = setup(() => ({
        AuthenticationResult: { IdToken: idToken('sub-eve') },
      }));
      await expect(service.verifyPassword(ADA, 'pw')).rejects.toMatchObject({
        status: 403,
      });
    });

    it.each([
      [
        'NotAuthorizedException',
        'Incorrect username or password.',
        403,
        'IncorrectPassword',
      ],
      [
        'NotAuthorizedException',
        'Password attempts exceeded',
        429,
        'TooManyPasswordAttempts',
      ],
      [
        'TooManyRequestsException',
        'Rate exceeded',
        429,
        'TooManyPasswordAttempts',
      ],
      ['LimitExceededException', 'Limit', 429, 'TooManyPasswordAttempts'],
      ['PasswordResetRequiredException', 'Reset', 403, 'PasswordResetRequired'],
    ])('maps %s (%s) to %i %s', async (name, message, status, code) => {
      const { service } = setup(() => {
        const error = new Error(message);
        error.name = name;
        throw error;
      });
      const error = (await service
        .verifyPassword(ADA, 'secret-pw')
        .catch((caught: unknown) => caught)) as HttpException;
      expect(error.getStatus()).toBe(status);
      expect(error.getResponse()).toMatchObject({ code });
      expect(JSON.stringify(error.getResponse())).not.toContain('secret-pw');
    });

    it('treats a challenge as a password that must be reset', async () => {
      const { service } = setup(() => ({
        ChallengeName: 'NEW_PASSWORD_REQUIRED',
      }));
      await expect(service.verifyPassword(ADA, 'pw')).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  it('starts an email change and returns where the code went', async () => {
    const { service, send } = setup(() => ({
      CodeDeliveryDetailsList: [
        { AttributeName: 'email', Destination: 'n***@e***' },
      ],
    }));

    await expect(
      service.changeEmail('access-1', ' New@Example.com ')
    ).resolves.toEqual({ destination: 'n***@e***' });
    const command = send.mock.calls[0]?.[0] as UpdateUserAttributesCommand;
    expect(command).toBeInstanceOf(UpdateUserAttributesCommand);
    expect(command.input).toEqual({
      AccessToken: 'access-1',
      UserAttributes: [{ Name: 'email', Value: 'new@example.com' }],
    });
  });

  it('verifies the new email with the code', async () => {
    const { service, send } = setup();

    await service.verifyEmail('access-1', '123456');

    const command = send.mock.calls[0]?.[0] as VerifyUserAttributeCommand;
    expect(command).toBeInstanceOf(VerifyUserAttributeCommand);
    expect(command.input).toEqual({
      AccessToken: 'access-1',
      AttributeName: 'email',
      Code: '123456',
    });
  });

  it('deletes the user, and treats an already deleted user as done', async () => {
    const { service, send } = setup();
    await service.deleteUser('access-1');
    const command = send.mock.calls[0]?.[0] as DeleteUserCommand;
    expect(command).toBeInstanceOf(DeleteUserCommand);
    expect(command.input).toEqual({ AccessToken: 'access-1' });

    const gone = setup(() => {
      throw cognitoError('UserNotFoundException');
    });
    await expect(gone.service.deleteUser('access-1')).resolves.toBeUndefined();
  });

  it.each([
    ['AliasExistsException', ConflictException, 409],
    ['CodeMismatchException', BadRequestException, 400],
    ['ExpiredCodeException', BadRequestException, 400],
    ['NotAuthorizedException', UnauthorizedException, 401],
    ['UserNotFoundException', UnauthorizedException, 401],
    ['InvalidParameterException', BadRequestException, 400],
    ['LimitExceededException', HttpException, 429],
    ['CodeDeliveryFailureException', ServiceUnavailableException, 503],
    ['InternalErrorException', BadGatewayException, 502],
  ])('maps %s to a clear API error', async (name, type, status) => {
    const { service } = setup(() => {
      throw cognitoError(name);
    });
    const error = await service
      .verifyEmail('access-1', '123456')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(type);
    expect((error as HttpException).getStatus()).toBe(status);
  });

  it('maps a revoked access token on delete to 401', async () => {
    const { service } = setup(() => {
      throw cognitoError('NotAuthorizedException');
    });
    await expect(service.deleteUser('access-1')).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('answers 503 when accounts are not configured', async () => {
    const service = new AccountSettingsService(null);
    await expect(
      service.updateProfile('a', { theme: 'light' })
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
