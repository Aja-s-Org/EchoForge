import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientIpFromRequest, getTrustProxyHops } from './trust-proxy.config.js';

describe('clientIpFromRequest', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('takes the address the trusted proxy saw, not a spoofed leftmost entry', () => {
    const request = {
      headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' },
      socket: { remoteAddress: '169.254.1.1' },
    };
    // One hop (CloudFront): the front end appended the real client last.
    expect(clientIpFromRequest(request, 1)).toBe('203.0.113.7');
    // Two hops (CloudFront -> load balancer): the entry before the proxy.
    expect(clientIpFromRequest(request, 2)).toBe('6.6.6.6');
  });

  it('falls back to req.ip or the socket when there are not enough entries', () => {
    expect(
      clientIpFromRequest(
        { headers: {}, ip: '10.0.0.5', socket: { remoteAddress: '10.0.0.6' } },
        1,
      ),
    ).toBe('10.0.0.5');
    expect(
      clientIpFromRequest(
        { headers: { 'x-forwarded-for': '203.0.113.7' } },
        2,
      ),
    ).toBeUndefined();
  });

  it('ignores X-Forwarded-For when no proxy is trusted', () => {
    expect(
      clientIpFromRequest(
        {
          headers: { 'x-forwarded-for': '6.6.6.6' },
          socket: { remoteAddress: '10.0.0.6' },
        },
        0,
      ),
    ).toBe('10.0.0.6');
  });

  it('reads TRUST_PROXY_HOPS and falls back to 1 on bad values', () => {
    expect(getTrustProxyHops()).toBe(1);
    vi.stubEnv('TRUST_PROXY_HOPS', '2');
    expect(getTrustProxyHops()).toBe(2);
    vi.stubEnv('TRUST_PROXY_HOPS', 'lots');
    expect(getTrustProxyHops()).toBe(1);
  });
});
