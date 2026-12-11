import { describe, expect, it, vi } from 'vitest';
import { AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  CognitoNotifyRecipients,
  NOTIFY_LONG_ATTRIBUTE,
  notifyLongClonesFrom,
} from './notify-recipients.js';

const config = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_AbC123xyZ',
  clientId: 'client',
  clientSecret: 'secret',
};

function user(attributes: Record<string, string>, enabled = true) {
  return {
    Username: 'sub-1',
    Enabled: enabled,
    UserAttributes: Object.entries(attributes).map(([Name, Value]) => ({ Name, Value })),
  };
}

describe('CognitoNotifyRecipients (#120)', () => {
  it('reads the email, name and setting with one AdminGetUser call', async () => {
    const send = vi.fn().mockResolvedValue(
      user({ email: 'owner@example.test', email_verified: 'true', name: 'Ada' })
    );
    const lookup = new CognitoNotifyRecipients(config, { send });

    expect(await lookup.find('sub-1')).toEqual({
      email: 'owner@example.test',
      name: 'Ada',
      notifyLongClones: true,
    });
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as AdminGetUserCommand;
    expect(command).toBeInstanceOf(AdminGetUserCommand);
    expect(command.input).toEqual({ UserPoolId: config.userPoolId, Username: 'sub-1' });
  });

  it('reports the opt-out', async () => {
    const send = vi.fn().mockResolvedValue(
      user({ email: 'owner@example.test', email_verified: 'true', [NOTIFY_LONG_ATTRIBUTE]: 'off' })
    );
    expect((await new CognitoNotifyRecipients(config, { send }).find('sub-1'))?.notifyLongClones).toBe(
      false
    );
  });

  it('finds nobody for a missing, disabled or unverified user', async () => {
    const missing = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('gone'), { name: 'UserNotFoundException' }));
    expect(await new CognitoNotifyRecipients(config, { send: missing }).find('sub-1')).toBeNull();

    const disabled = vi
      .fn()
      .mockResolvedValue(user({ email: 'owner@example.test', email_verified: 'true' }, false));
    expect(await new CognitoNotifyRecipients(config, { send: disabled }).find('sub-1')).toBeNull();

    const unverified = vi
      .fn()
      .mockResolvedValue(user({ email: 'owner@example.test', email_verified: 'false' }));
    expect(await new CognitoNotifyRecipients(config, { send: unverified }).find('sub-1')).toBeNull();
  });

  it('fails closed when email_verified is absent or not exactly true', async () => {
    for (const attributes of [
      { email: 'owner@example.test' },
      { email: 'owner@example.test', email_verified: '' },
      { email: 'owner@example.test', email_verified: 'TRUE' },
    ]) {
      const send = vi.fn().mockResolvedValue(user(attributes));
      expect(await new CognitoNotifyRecipients(config, { send }).find('sub-1')).toBeNull();
    }
  });

  it('lets other errors through, so the stream can retry', async () => {
    const send = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('slow down'), { name: 'TooManyRequestsException' }));
    await expect(new CognitoNotifyRecipients(config, { send }).find('sub-1')).rejects.toThrow(
      'slow down'
    );
  });

  it('is off without a user pool', async () => {
    const lookup = new CognitoNotifyRecipients(null);
    expect(lookup.enabled).toBe(false);
    expect(await lookup.find('sub-1')).toBeNull();
  });
});

describe('notifyLongClonesFrom', () => {
  it('is on unless the attribute says off', () => {
    expect(notifyLongClonesFrom(undefined)).toBe(true);
    expect(notifyLongClonesFrom('on')).toBe(true);
    expect(notifyLongClonesFrom('off')).toBe(false);
  });
});
