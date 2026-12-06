import { isIPv4, isIPv6 } from 'node:net';

/**
 * The key per-IP limits count a client under: the web-session creation cap
 * and the anonymous daily credit cap (#115).
 *
 * An IPv4 address is its own key. An IPv6 address is keyed by its /64
 * prefix: one subscriber usually holds a whole /64 and can pick any address
 * in it, so counting full addresses would give them 2^64 fresh caps. An
 * IPv4-mapped IPv6 address (`::ffff:1.2.3.4`, as dual-stack sockets report
 * IPv4 clients) is the IPv4 address it maps. Anything else (an unknown or
 * malformed value) is returned trimmed and lowercased, unchanged otherwise.
 */
export function ipLimitKey(ip: string): string {
  const value = ip.trim().toLowerCase();
  if (isIPv4(value)) return value;
  // Zone IDs (fe80::1%eth0) name a local interface, not a different client.
  const address = value.split('%')[0] ?? value;
  if (!isIPv6(address)) return value;
  const groups = expandIPv6(address);
  if (!groups) return value;
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address, or null. */
function expandIPv6(address: string): number[] | null {
  let text = address;
  // A trailing dotted IPv4 part (::ffff:1.2.3.4) is two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1]) {
    const bytes = dotted[1].split('.').map(Number);
    const hex = [
      (((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0)).toString(16),
      (((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)).toString(16),
    ].join(':');
    text = text.slice(0, -dotted[1].length) + hex;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string | undefined): number[] =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : [];
  const head = parse(halves[0]);
  const tail = parse(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array<number>(missing).fill(0), ...tail];
  return groups.every(
    (group) => Number.isInteger(group) && group >= 0 && group <= 0xffff
  )
    ? groups
    : null;
}
