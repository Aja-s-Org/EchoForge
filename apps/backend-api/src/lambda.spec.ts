import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler, refreshTurnstileSecretIfMissing } from './lambda.js';

const ARN =
  'arn:aws:secretsmanager:us-west-2:000000000000:secret:echoforge/turnstile-secret-key';
const MINUTE = 60_000;

// Each test starts an hour after the last, so the five-minute throttle state
// the module keeps between calls never carries over.
let base = 0;

describe('Lambda handler', () => {
  it('declares no callback parameter, which the Node.js 24 runtime rejects', () => {
    expect(handler.length).toBeLessThan(3);
  });
});

describe('refreshTurnstileSecretIfMissing', () => {
  beforeEach(() => {
    base += 60 * MINUTE;
    vi.stubEnv('TURNSTILE_SECRET_KEY_SECRET_ARN', ARN);
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('picks up a value stored after the instance started', async () => {
    const fetchSecret = vi.fn().mockResolvedValue('turnstile-secret');

    await refreshTurnstileSecretIfMissing(base + 10 * MINUTE, fetchSecret);

    expect(fetchSecret).toHaveBeenCalledWith(ARN);
    expect(process.env['TURNSTILE_SECRET_KEY']).toBe('turnstile-secret');
  });

  it('asks Secrets Manager at most once per five minutes while the value is missing', async () => {
    const fetchSecret = vi.fn().mockResolvedValue('');

    await refreshTurnstileSecretIfMissing(base + 10 * MINUTE, fetchSecret);
    await refreshTurnstileSecretIfMissing(base + 14 * MINUTE, fetchSecret);
    expect(fetchSecret).toHaveBeenCalledTimes(1);

    await refreshTurnstileSecretIfMissing(base + 15 * MINUTE, fetchSecret);
    expect(fetchSecret).toHaveBeenCalledTimes(2);
  });

  it('keeps going when the fetch fails', async () => {
    const fetchSecret = vi
      .fn()
      .mockRejectedValue(new Error('ResourceNotFoundException'));

    await expect(
      refreshTurnstileSecretIfMissing(base + 10 * MINUTE, fetchSecret)
    ).resolves.toBeUndefined();
    expect(process.env['TURNSTILE_SECRET_KEY']).toBe('');
  });

  it('does nothing once the value is set', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'already-set');
    const fetchSecret = vi.fn();

    await refreshTurnstileSecretIfMissing(base + 10 * MINUTE, fetchSecret);

    expect(fetchSecret).not.toHaveBeenCalled();
  });

  it('does nothing outside AWS, where no secret ARN is set', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY_SECRET_ARN', '');
    const fetchSecret = vi.fn();

    await refreshTurnstileSecretIfMissing(base + 10 * MINUTE, fetchSecret);

    expect(fetchSecret).not.toHaveBeenCalled();
  });
});
