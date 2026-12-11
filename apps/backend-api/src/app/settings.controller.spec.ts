import { describe, expect, it, vi } from 'vitest';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SettingsController } from './settings.controller.js';
import { AccountGuard } from '../auth/account.guard.js';
import {
  AccountAccessGuard,
  AccountAccessRequest,
} from '../auth/account-access.guard.js';
import {
  AccountSettingsService,
  incorrectPassword,
} from '../accounts/account-settings.service.js';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AccountSecurityService } from '../accounts/account-security.service.js';
import {
  ChangeEmailSchema,
  DeleteAccountSchema,
  UpdateProfileSchema,
  VerifyEmailSchema,
} from './dto/settings.schemas.js';

function controller() {
  const settings = {
    updateProfile: vi.fn().mockResolvedValue(undefined),
    changeEmail: vi.fn().mockResolvedValue({ destination: 'n***@e***' }),
    verifyEmail: vi.fn().mockResolvedValue(undefined),
  };
  const deletion = { deleteAccount: vi.fn().mockResolvedValue(undefined) };
  const security = {
    verifyPassword: vi.fn().mockResolvedValue(undefined),
    takeEmailChange: vi.fn().mockResolvedValue(undefined),
  };
  return {
    settings,
    deletion,
    security,
    controller: new SettingsController(
      settings as unknown as AccountSettingsService,
      deletion as unknown as AccountDeletionService,
      security as unknown as AccountSecurityService
    ),
  };
}

const ACCOUNT = {
  sub: 'sub-ada',
  username: 'sub-ada',
  email: 'ada@example.com',
  groups: [],
};

const asCaller = (withToken = true) =>
  ({
    user: { id: 'account_sub-ada', account: ACCOUNT },
    ...(withToken ? { accountAccessToken: 'access-ada' } : {}),
  }) as unknown as AccountAccessRequest;

describe('SettingsController (#116)', () => {
  it('requires an ID token and a matching access token on every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SettingsController)).toEqual([
      AccountGuard,
      AccountAccessGuard,
    ]);
  });

  it('acts only with the caller’s own access token and claims', async () => {
    const { settings, deletion, security, controller: c } = controller();

    await c.updateProfile({ name: 'Ada', theme: 'dark' }, asCaller());
    expect(settings.updateProfile).toHaveBeenCalledWith('access-ada', {
      name: 'Ada',
      theme: 'dark',
    });
    await c.updateProfile({ notifyLongClones: false }, asCaller());
    expect(settings.updateProfile).toHaveBeenLastCalledWith('access-ada', {
      notifyLongClones: false,
    });

    await expect(
      c.changeEmail(
        { email: 'new@example.com', currentPassword: 'pw-ada' },
        asCaller()
      )
    ).resolves.toEqual({ destination: 'n***@e***' });
    expect(security.verifyPassword).toHaveBeenCalledWith(ACCOUNT, 'pw-ada');
    expect(security.takeEmailChange).toHaveBeenCalledWith(ACCOUNT);
    expect(settings.changeEmail).toHaveBeenCalledWith(
      'access-ada',
      'new@example.com'
    );

    await c.verifyEmail({ code: '123456' }, asCaller());
    expect(settings.verifyEmail).toHaveBeenCalledWith('access-ada', '123456');
    // Verifying the code needs no password again.
    expect(security.verifyPassword).toHaveBeenCalledTimes(1);

    await c.deleteAccount({ currentPassword: 'pw-ada' }, asCaller());
    expect(security.verifyPassword).toHaveBeenLastCalledWith(ACCOUNT, 'pw-ada');
    expect(deletion.deleteAccount).toHaveBeenCalledWith(ACCOUNT, 'access-ada');
  });

  it('changes nothing after a wrong password', async () => {
    const { settings, deletion, security, controller: c } = controller();
    security.verifyPassword.mockRejectedValue(incorrectPassword());

    await expect(
      c.changeEmail(
        { email: 'new@example.com', currentPassword: 'wrong' },
        asCaller()
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      c.deleteAccount({ currentPassword: 'wrong' }, asCaller())
    ).rejects.toMatchObject({ status: 403 });

    // A wrong guess never uses up an email-change slot.
    expect(security.takeEmailChange).not.toHaveBeenCalled();
    expect(settings.changeEmail).not.toHaveBeenCalled();
    expect(deletion.deleteAccount).not.toHaveBeenCalled();
  });

  it('passes on the 409 for a running clone from account deletion', async () => {
    const { deletion, controller: c } = controller();
    deletion.deleteAccount.mockRejectedValue(
      new ConflictException('A clone is still running.')
    );

    await expect(
      c.deleteAccount({ currentPassword: 'pw-ada' }, asCaller())
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses when the guards attached no access token', async () => {
    const { settings, controller: c } = controller();
    await expect(
      c.updateProfile({ theme: 'dark' }, asCaller(false))
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(settings.updateProfile).not.toHaveBeenCalled();
  });

  it('validates the request bodies', () => {
    expect(UpdateProfileSchema.parse({ name: '  Ada  ' })).toEqual({
      name: 'Ada',
    });
    expect(UpdateProfileSchema.parse({ theme: 'system' })).toEqual({
      theme: 'system',
    });
    expect(UpdateProfileSchema.safeParse({}).success).toBe(false);
    // The long-clone email setting (#120), alone or with the others.
    expect(UpdateProfileSchema.parse({ notifyLongClones: false })).toEqual({
      notifyLongClones: false,
    });
    expect(
      UpdateProfileSchema.parse({ theme: 'dark', notifyLongClones: true })
    ).toEqual({ theme: 'dark', notifyLongClones: true });
    expect(
      UpdateProfileSchema.safeParse({ notifyLongClones: 'false' }).success
    ).toBe(false);
    expect(UpdateProfileSchema.safeParse({ notifyLongClones: null }).success).toBe(
      false
    );
    expect(UpdateProfileSchema.safeParse({ theme: 'blue' }).success).toBe(
      false
    );
    expect(
      UpdateProfileSchema.safeParse({ name: 'x'.repeat(65) }).success
    ).toBe(false);
    // No way to name another account.
    expect(
      UpdateProfileSchema.safeParse({ theme: 'dark', sub: 'sub-eve' }).success
    ).toBe(false);
    expect(
      ChangeEmailSchema.safeParse({ email: 'nope', currentPassword: 'pw' })
        .success
    ).toBe(false);
    expect(
      ChangeEmailSchema.safeParse({ email: 'new@example.com' }).success
    ).toBe(false);
    expect(VerifyEmailSchema.safeParse({ code: '12345' }).success).toBe(false);
    expect(DeleteAccountSchema.safeParse({}).success).toBe(false);
    expect(
      DeleteAccountSchema.safeParse({ confirmEmail: 'ada@example.com' }).success
    ).toBe(false);
    // Passwords are not trimmed: spaces are part of them.
    expect(DeleteAccountSchema.parse({ currentPassword: ' pw ' })).toEqual({
      currentPassword: ' pw ',
    });
  });

  it('never echoes the password in validation errors', () => {
    const secret = 'S3cret-'.padEnd(300, 'x');
    const result = DeleteAccountSchema.safeParse({ currentPassword: secret });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.errors)).not.toContain('S3cret');
  });
});
