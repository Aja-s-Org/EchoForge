import { describe, expect, it } from 'vitest';
import { ipLimitKey } from './ip-limit-key.js';

describe('ipLimitKey', () => {
  it('keys an IPv4 address by itself', () => {
    expect(ipLimitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipLimitKey(' 203.0.113.7 ')).toBe('203.0.113.7');
  });

  it('keys an IPv6 address by its /64 prefix', () => {
    expect(ipLimitKey('2001:0db8:0001:0002:0003:0004:0005:0006')).toBe(
      '2001:db8:1:2::/64'
    );
    // Any address in the same /64 shares the key.
    expect(ipLimitKey('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(
      '2001:db8:1:2::/64'
    );
    expect(ipLimitKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
  });

  it('expands compressed IPv6 and ignores case and zone IDs', () => {
    expect(ipLimitKey('2001:DB8::1')).toBe('2001:db8:0:0::/64');
    expect(ipLimitKey('2001:db8:0:0:1::')).toBe('2001:db8:0:0::/64');
    expect(ipLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(ipLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('keys an IPv4-mapped IPv6 address by the IPv4 address', () => {
    expect(ipLimitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipLimitKey('::FFFF:cb00:7107')).toBe('203.0.113.7');
    expect(ipLimitKey('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('leaves values that are not IP addresses alone', () => {
    expect(ipLimitKey('unknown')).toBe('unknown');
    expect(ipLimitKey('2001:db8::1::2')).toBe('2001:db8::1::2');
  });
});
