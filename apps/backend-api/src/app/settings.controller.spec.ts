import { describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SettingsController } from './settings.controller';
import { AccountGuard } from '../auth/account.guard';
import {
  AccountAccessGuard,
  AccountAccessRequest,
} from '../auth/account-access.guard';
import { AccountSettingsService } from '../accounts/account-settings.service';
import { AccountDeletionService } from '../accounts/account-deletion.service';
import {
  ChangeEmailSchema,
  DeleteAccountSchema,
  UpdateProfileSchema,
  VerifyEmailSchema,
} from './dto/settings.schemas';

function controller() {
  const settings = {
    updateProfile: vi.fn().mockResolvedValue(undefined),
    changeEmail: vi.fn().mockResolvedValue({ destination: 'n***@e***' }),
    verifyEmail: vi.fn().mockResolvedValue(undefined),
  };
  const deletion = { deleteAccount: vi.fn().mockResolvedValue(undefined) };
  return {
    settings,
    deletion,
    controller: new SettingsController(
      settings as unknown as AccountSettingsService,
      deletion as unknown as AccountDeletionService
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
    const { settings, deletion, controller: c } = controller();

    await c.updateProfile({ name: 'Ada', theme: 'dark' }, asCaller());
    expect(settings.updateProfile).toHaveBeenCalledWith('access-ada', {
      name: 'Ada',
      theme: 'dark',
    });

    await expect(
      c.changeEmail({ email: 'new@example.com' }, asCaller())
    ).resolves.toEqual({ destination: 'n***@e***' });
    expect(settings.changeEmail).toHaveBeenCalledWith(
      'access-ada',
      'new@example.com'
    );

    await c.verifyEmail({ code: '123456' }, asCaller());
    expect(settings.verifyEmail).toHaveBeenCalledWith('access-ada', '123456');

    await c.deleteAccount({ confirmEmail: 'ada@example.com' }, asCaller());
    expect(deletion.deleteAccount).toHaveBeenCalledWith(
      ACCOUNT,
      'access-ada',
      'ada@example.com'
    );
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
    expect(ChangeEmailSchema.safeParse({ email: 'nope' }).success).toBe(false);
    expect(VerifyEmailSchema.safeParse({ code: '12345' }).success).toBe(false);
    expect(DeleteAccountSchema.safeParse({}).success).toBe(false);
  });
});
