import { describe, expect, it, vi } from 'vitest';
import { BadGatewayException, HttpException } from '@nestjs/common';
import { AccountSecurityService } from './account-security.service';
import {
  AccountSettingsService,
  incorrectPassword,
  SETTINGS_ERROR_CODES,
  SettingsRateLimitException,
} from './account-settings.service';
import type { AccountClaims } from '../auth/cognito-token-verifier';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';
import { FirestoreJobStore } from '../jobs/firestore-job-store';
import { DatabaseService } from '../services/database.service';

const ADA: AccountClaims = {
  sub: 'sub-ada',
  username: 'sub-ada',
  email: 'ada@example.com',
  groups: [],
};
const EVE: AccountClaims = { ...ADA, sub: 'sub-eve', username: 'sub-eve' };

function setup(store = new InMemoryJobStore()) {
  const settings = { verifyPassword: vi.fn().mockResolvedValue(undefined) };
  const service = new AccountSecurityService(
    new DatabaseService(store),
    settings as unknown as AccountSettingsService,
    { emailChangesPerHour: 3, passwordFailuresPerHour: 5 }
  );
  return { service, settings };
}

async function rejection(promise: Promise<unknown>): Promise<HttpException> {
  return (await promise.catch((error: unknown) => error)) as HttpException;
}

describe('AccountSecurityService (#116)', () => {
  it('allows three email changes per account and hour, then 429 with Retry-After', async () => {
    const { service } = setup();
    for (let i = 0; i < 3; i++) await service.takeEmailChange(ADA);

    const error = await rejection(service.takeEmailChange(ADA));
    expect(error).toBeInstanceOf(SettingsRateLimitException);
    expect(error.getStatus()).toBe(429);
    expect(
      (error as SettingsRateLimitException).retryAfterSeconds
    ).toBeGreaterThan(0);
    expect(
      (error as SettingsRateLimitException).retryAfterSeconds
    ).toBeLessThanOrEqual(3600);
    expect(error.getResponse()).toMatchObject({
      code: SETTINGS_ERROR_CODES.tooManyEmailChanges,
    });
    // Another account has its own allowance.
    await expect(service.takeEmailChange(EVE)).resolves.toBeUndefined();
  });

  it('stops checking passwords after five wrong ones in an hour', async () => {
    const { service, settings } = setup();
    settings.verifyPassword.mockRejectedValue(incorrectPassword());

    for (let i = 0; i < 5; i++) {
      expect(
        (await rejection(service.verifyPassword(ADA, 'guess'))).getStatus()
      ).toBe(403);
    }
    const error = await rejection(service.verifyPassword(ADA, 'guess'));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({
      code: SETTINGS_ERROR_CODES.tooManyPasswordAttempts,
    });
    // Cognito is not asked again once the limit is reached.
    expect(settings.verifyPassword).toHaveBeenCalledTimes(5);
  });

  it('does not count correct passwords or Cognito failures', async () => {
    const { service, settings } = setup();
    for (let i = 0; i < 10; i++) await service.verifyPassword(ADA, 'right');
    settings.verifyPassword.mockRejectedValue(
      new BadGatewayException('Cognito is down')
    );
    for (let i = 0; i < 10; i++) {
      expect(
        (await rejection(service.verifyPassword(ADA, 'right'))).getStatus()
      ).toBe(502);
    }
    settings.verifyPassword.mockRejectedValue(incorrectPassword());
    expect(
      (await rejection(service.verifyPassword(ADA, 'guess'))).getStatus()
    ).toBe(403);
  });

  it('cannot be beaten by parallel guesses', async () => {
    const { service, settings } = setup();
    settings.verifyPassword.mockRejectedValue(incorrectPassword());
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        rejection(service.verifyPassword(ADA, 'guess'))
      )
    );
    expect(results.filter((error) => error.getStatus() === 403)).toHaveLength(
      5
    );
    expect(results.filter((error) => error.getStatus() === 429)).toHaveLength(
      7
    );
  });

  it('does not limit where the store has no allowance counters', async () => {
    const { service } = setup(new FirestoreJobStore({} as never) as never);
    for (let i = 0; i < 10; i++) await service.takeEmailChange(ADA);
  });
});
