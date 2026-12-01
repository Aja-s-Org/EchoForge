import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * 429 response that carries a Retry-After value. Nest's built-in HTTP
 * exceptions do not set response headers, so a small filter applies it.
 */
export class RateLimitException extends HttpException {
  constructor(message: string, readonly retryAfterSeconds: number) {
    super(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, message },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
