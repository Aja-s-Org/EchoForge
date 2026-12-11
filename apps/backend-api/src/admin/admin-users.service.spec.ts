import { describe, expect, it, vi } from 'vitest';
import {
  BadGatewayException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  AdminUserGlobalSignOutCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { AdminUsersService, escapeFilterValue } from './admin-users.service.js';
import type { CognitoConfig } from '../config/accounts.config.js';

const CONFIG: CognitoConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_Pool123',
  clientId: 'client',
  clientSecret: 'secret',
};
const SUB = '11111111-1111-4111-8111-111111111111';

function named(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

describe('AdminUsersService (#117)', () => {
  it('searches by email prefix, lowercased and quoted safely', async () => {
    const send = vi.fn().mockResolvedValue({
      Users: [
        {
          Username: SUB,
          UserStatus: 'CONFIRMED',
          Enabled: true,
          UserCreateDate: new Date('2026-11-01T00:00:00.000Z'),
          Attributes: [
            { Name: 'sub', Value: SUB },
            { Name: 'email', Value: 'ada@example.com' },
            { Name: 'name', Value: 'Ada' },
          ],
        },
      ],
    });
    const service = new AdminUsersService(CONFIG, { send });

    await expect(service.search('  Ada@Ex"ample ')).resolves.toEqual([
      {
        sub: SUB,
        email: 'ada@example.com',
        name: 'Ada',
        status: 'CONFIRMED',
        enabled: true,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ]);
    const command = send.mock.calls[0]?.[0] as ListUsersCommand;
    expect(command).toBeInstanceOf(ListUsersCommand);
    expect(command.input).toMatchObject({
      UserPoolId: CONFIG.userPoolId,
      Filter: 'email ^= "ada@ex\\"ample"',
    });
  });

  it('escapes quotes and backslashes in filter values', () => {
    expect(escapeFilterValue('a"b\\c')).toBe('a\\"b\\\\c');
  });

  it('reads one user by sub, and null when Cognito has none', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Username: SUB,
        UserStatus: 'CONFIRMED',
        Enabled: false,
        UserAttributes: [{ Name: 'email', Value: 'ada@example.com' }],
      })
      .mockRejectedValueOnce(named('UserNotFoundException'));
    const service = new AdminUsersService(CONFIG, { send });

    await expect(service.get(SUB)).resolves.toEqual({
      sub: SUB,
      email: 'ada@example.com',
      status: 'CONFIRMED',
      enabled: false,
    });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(AdminGetUserCommand);
    await expect(service.get(SUB)).resolves.toBeNull();
  });

  it('turns a missing user into 404 in require', async () => {
    const send = vi.fn().mockRejectedValue(named('UserNotFoundException'));
    await expect(
      new AdminUsersService(CONFIG, { send }).require(SUB)
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('tells whether a user is in the admin group', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Groups: [{ GroupName: 'beta' }, { GroupName: 'admin' }] })
      .mockResolvedValueOnce({ Groups: [] });
    const service = new AdminUsersService(CONFIG, { send });
    await expect(service.isAdmin(SUB)).resolves.toBe(true);
    await expect(service.isAdmin(SUB)).resolves.toBe(false);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(AdminListGroupsForUserCommand);
  });

  it('disables a user and signs them out everywhere, tolerating a failed sign-out', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(named('TooManyRequestsException'));
    await new AdminUsersService(CONFIG, { send }).disable(SUB);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(AdminDisableUserCommand);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(AdminUserGlobalSignOutCommand);
    expect((send.mock.calls[0]?.[0] as AdminDisableUserCommand).input).toEqual({
      UserPoolId: CONFIG.userPoolId,
      Username: SUB,
    });
  });

  it('enables a user', async () => {
    const send = vi.fn().mockResolvedValue({});
    await new AdminUsersService(CONFIG, { send }).enable(SUB);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(AdminEnableUserCommand);
  });

  it('answers 502 when Cognito fails and 503 without a pool', async () => {
    const send = vi.fn().mockRejectedValue(named('InternalErrorException'));
    await expect(
      new AdminUsersService(CONFIG, { send }).search('a')
    ).rejects.toBeInstanceOf(BadGatewayException);
    const unconfigured = new AdminUsersService(null);
    expect(unconfigured.enabled).toBe(false);
    await expect(unconfigured.search('a')).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });
});
