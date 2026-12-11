import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { RateLimitException } from './rate-limit.exception.js';

@Catch(RateLimitException)
export class RateLimitHeadersFilter implements ExceptionFilter {
  catch(exception: RateLimitException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    response
      .status(HttpStatus.TOO_MANY_REQUESTS)
      .json(exception.getResponse());
  }
}
