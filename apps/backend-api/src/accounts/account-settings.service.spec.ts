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
  UpdateUserAttributesCommand,
  VerifyUserAttributeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  AccountSettingsService,
  THEME_ATTRIBUTE,
} from './account-settings.service';
import { CognitoClientLike } from './accounts.service';
import { CognitoConfig } from '../config/accounts.config';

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
