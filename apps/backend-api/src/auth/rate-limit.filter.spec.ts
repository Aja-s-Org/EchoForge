import { describe, expect, it, vi } from 'vitest';
import { ArgumentsHost } from '@nestjs/common';
import { RateLimitException } from './rate-limit.exception.js';
import { RateLimitHeadersFilter } from './rate-limit.filter.js';

describe('RateLimitHeadersFilter', () => {
  it('sets Retry-After and returns a 429 body', () => {
    const response = {
      setHeader: vi.fn().mockReturnThis(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;

    new RateLimitHeadersFilter().catch(
      new RateLimitException('Slow down', 60),
      host,
    );

    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '60');
    expect(response.status).toHaveBeenCalledWith(429);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 429,
      message: 'Slow down',
    });
  });
});
