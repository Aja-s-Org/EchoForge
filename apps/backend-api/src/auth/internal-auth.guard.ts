import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { OidcTokenVerifier, OIDC_TOKEN_VERIFIER } from './oidc-token-verifier';

interface InternalRequest {
  protocol?: string;
  originalUrl?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  get?(name: string): string | undefined;
}

/**
 * Internal routes are reachable through the public API service, so they are
 * gated in the app: Google-signed OIDC token, exact route audience, expected
 * service-account email, and `email_verified: true`.
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  constructor(
    @Inject(OIDC_TOKEN_VERIFIER) private readonly verifier: OidcTokenVerifier
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // On AWS, SQS and EventBridge Scheduler invoke the Lambda directly
    // (lambda.ts), so the HTTP routes have no caller and must not exist (#75).
    if (process.env['CLOUD_PROVIDER'] === 'aws') {
      throw new NotFoundException();
    }

    const request = context.switchToHttp().getRequest<InternalRequest>();
    const token = bearerToken(request);
    const expected = expectedServiceAccounts();
    if (!token || expected.length === 0) {
      throw new UnauthorizedException('Missing internal OIDC credentials');
    }

    let payload;
    try {
      payload = await this.verifier.verify(token, audienceFor(request));
    } catch {
      throw new UnauthorizedException('Invalid internal OIDC token');
    }

    if (
      !payload.email_verified ||
      typeof payload.email !== 'string' ||
      !expected.includes(payload.email)
    ) {
      throw new UnauthorizedException('Internal OIDC token has an unexpected identity');
    }
    return true;
  }
}

function bearerToken(request: InternalRequest): string | undefined {
  const header = headerValue(request, 'authorization');
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return match?.[1]?.trim();
}

function headerValue(request: InternalRequest, name: string): string | undefined {
  const fromGetter = request.get?.(name);
  if (fromGetter) return fromGetter;
  const value = request.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function audienceFor(request: InternalRequest): string {
  const forwarded = headerValue(request, 'x-forwarded-proto');
  const protocol = (forwarded?.split(',')[0] || request.protocol || 'https').trim();
  const host = headerValue(request, 'host') ?? 'localhost';
  const path = request.originalUrl ?? request.url ?? '';
  return `${protocol}://${host}${path}`;
}

function expectedServiceAccounts(): string[] {
  const raw =
    process.env['INTERNAL_SERVICE_ACCOUNTS'] ??
    [
      process.env['PUSH_SERVICE_ACCOUNT_EMAIL'],
      process.env['SCHEDULER_SERVICE_ACCOUNT_EMAIL'],
    ]
      .filter((value): value is string => !!value?.trim())
      .join(',');

  return raw
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean);
}
