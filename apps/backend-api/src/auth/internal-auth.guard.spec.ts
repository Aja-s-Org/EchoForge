import { ExecutionContext, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalAuthGuard } from './internal-auth.guard';
import { OidcTokenVerifier } from './oidc-token-verifier';

const pushEmail = 'push@example.iam.gserviceaccount.com';
const otherEmail = 'other@example.iam.gserviceaccount.com';
const audience = 'https://api.example.com/api/internal/job-events';

function context(token?: string): ExecutionContext {
  const request = {
    protocol: 'https',
    originalUrl: '/api/internal/job-events',
    headers: {
      host: 'api.example.com',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('InternalAuthGuard', () => {
  const original = process.env['INTERNAL_SERVICE_ACCOUNTS'];

  beforeEach(() => {
    process.env['INTERNAL_SERVICE_ACCOUNTS'] = pushEmail;
  });

  afterEach(() => {
    if (original === undefined) delete process.env['INTERNAL_SERVICE_ACCOUNTS'];
    else process.env['INTERNAL_SERVICE_ACCOUNTS'] = original;
  });

  it('accepts a verified token from the expected service account for the exact route', async () => {
    const verify = vi.fn().mockResolvedValue({
      email: pushEmail,
      email_verified: true,
    });
    const guard = new InternalAuthGuard({ verify });

    expect(await guard.canActivate(context('signed'))).toBe(true);
    expect(verify).toHaveBeenCalledWith('signed', audience);
  });

  it('hides the routes on AWS, where SQS and the scheduler invoke the Lambda directly', async () => {
    const original = process.env['CLOUD_PROVIDER'];
    process.env['CLOUD_PROVIDER'] = 'aws';
    try {
      const verify = vi.fn().mockResolvedValue({ email: pushEmail, email_verified: true });
      await expect(new InternalAuthGuard({ verify }).canActivate(context('signed'))).rejects.toThrow(
        NotFoundException
      );
      expect(verify).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env['CLOUD_PROVIDER'];
      else process.env['CLOUD_PROVIDER'] = original;
    }
  });

  it('rejects the wrong audience', async () => {
    const verify = vi.fn().mockImplementation(async (_token, aud: string) => {
      if (aud !== audience) throw new Error('wrong audience');
      return { email: pushEmail, email_verified: true };
    });

    const wrongAudienceContext = {
      switchToHttp: () => ({
        getRequest: () => ({
          protocol: 'https',
          originalUrl: '/api/internal/sweep',
          headers: { host: 'api.example.com', authorization: 'Bearer signed' },
        }),
      }),
    } as unknown as ExecutionContext;

    await expect(new InternalAuthGuard({ verify }).canActivate(wrongAudienceContext)).rejects.toThrow(
      UnauthorizedException
    );
  });

  it('rejects the wrong email and unverified addresses', async () => {
    const wrongEmail = { verify: vi.fn().mockResolvedValue({ email: otherEmail, email_verified: true }) };
    const unverified = { verify: vi.fn().mockResolvedValue({ email: pushEmail, email_verified: false }) };

    await expect(new InternalAuthGuard(wrongEmail).canActivate(context('signed'))).rejects.toThrow(
      UnauthorizedException
    );
    await expect(new InternalAuthGuard(unverified).canActivate(context('signed'))).rejects.toThrow(
      UnauthorizedException
    );
  });

  it('rejects an unsigned or missing token', async () => {
    const verifier: OidcTokenVerifier = {
      verify: vi.fn().mockRejectedValue(new Error('invalid signature')),
    };
    const guard = new InternalAuthGuard(verifier);

    await expect(guard.canActivate(context('unsigned'))).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(context())).rejects.toThrow(UnauthorizedException);
  });
});
