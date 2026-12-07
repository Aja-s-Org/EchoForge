/** Direct ECS/Lambda has one proxy in front of the container. */
export const DEFAULT_TRUST_PROXY_HOPS = 1;
const MAX_TRUST_PROXY_HOPS = 10;

export interface ClientRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  connection?: { remoteAddress?: string };
  socket?: { remoteAddress?: string };
}

/**
 * Number of trusted proxy hops to skip from the right of X-Forwarded-For.
 * CloudFront's front end adds one hop; an API Gateway/Lambda proxy adds another.
 */
export function getTrustProxyHops(): number {
  const raw = process.env['TRUST_PROXY_HOPS'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_TRUST_PROXY_HOPS;
  const value = Number(raw);
  return Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_TRUST_PROXY_HOPS
    ? value
    : DEFAULT_TRUST_PROXY_HOPS;
}

/**
 * Client address used for web-session limits. The right-hand end of
 * X-Forwarded-For is written by proxies, so only addresses left of the trusted
 * hops can be the visitor. Express applies the same rule to `req.ip` once
 * `trust proxy` is set in main.ts; this helper makes the four rate-limited
 * routes independent of middleware ordering in unit tests.
 */
export function clientIpFromRequest(
  request: ClientRequestLike,
  hops = getTrustProxyHops(),
): string | undefined {
  const socketIp = request.socket?.remoteAddress ?? request.connection?.remoteAddress;
  const forwarded = request.headers?.['x-forwarded-for'];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;

  if (hops > 0 && rawForwarded) {
    const addresses = rawForwarded
      .split(',')
      .map((address) => address.trim())
      .filter((address) => address.length > 0);
    if (socketIp) addresses.push(socketIp);
    if (addresses.length > hops) {
      return addresses[addresses.length - hops - 1];
    }
  }

  return request.ip ?? socketIp;
}
