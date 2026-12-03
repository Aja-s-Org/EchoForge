import { timingSafeEqual } from 'crypto';
import { HttpStatus, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

export const CLOUDFRONT_ORIGIN_VERIFY_HEADER = 'x-cloudfront-origin-verify';

/**
 * Rejects HTTP requests that did not pass through CloudFront. CloudFront adds a
 * secret custom origin header on /api/* requests; the Function URL is still
 * publicly reachable, so without this check a caller could hit it directly and
 * spoof X-Forwarded-For to bypass per-IP web-session limits (#79 follow-up).
 *
 * The check is skipped when CLOUDFRONT_ORIGIN_VERIFY is not configured, so
 * local development and non-CloudFront deployments keep working.
 */
@Injectable()
export class CloudFrontOriginMiddleware implements NestMiddleware {
  private readonly logger = new Logger(CloudFrontOriginMiddleware.name);

  use(req: Request, res: Response, next: NextFunction) {
    const expected = process.env['CLOUDFRONT_ORIGIN_VERIFY'];
    if (!expected) {
      next();
      return;
    }

    const value = req.headers[CLOUDFRONT_ORIGIN_VERIFY_HEADER];
    const actual = Array.isArray(value) ? value[0] : value;
    if (this.matches(expected, actual)) {
      next();
      return;
    }

    this.logger.warn(
      `Rejected direct origin request for ${req.method} ${req.path}`,
    );
    res.status(HttpStatus.FORBIDDEN).json({
      statusCode: HttpStatus.FORBIDDEN,
      message: 'Forbidden',
      error: 'Forbidden',
    });
  }

  private matches(expected: string, actual: string | undefined): boolean {
    if (typeof actual !== 'string') return false;
    const expectedBuffer = Buffer.from(expected);
    const actualBuffer = Buffer.from(actual);
    return (
      expectedBuffer.length === actualBuffer.length &&
      timingSafeEqual(expectedBuffer, actualBuffer)
    );
  }
}
