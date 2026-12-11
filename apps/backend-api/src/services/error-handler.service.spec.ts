import { describe, it, expect, vi } from 'vitest';
import { HttpStatus } from '@nestjs/common';
import { ErrorHandlerService } from './error-handler.service.js';
import { DatabaseService } from './database.service.js';
import { MetricsService } from './metrics.service.js';

function makeHandler(): ErrorHandlerService {
  const database = {
    recordOperation: vi.fn().mockResolvedValue(undefined),
  } as unknown as DatabaseService;
  return new ErrorHandlerService(database, {} as MetricsService);
}

/** The shape AWS SDK v3 gives a service error. */
function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400, requestId: 'req-1' },
  });
}

const accessDenied =
  'arn:aws:sts::111122223333:assumed-role/echoforge-api-lambda/echoforge-api is not authorized ' +
  'to perform: dynamodb:ConditionCheckItem on resource: ' +
  'arn:aws:dynamodb:us-west-2:111122223333:table/echoforge-voice-jobs';

describe('ErrorHandlerService (#155)', () => {
  it('turns an AWS SDK error into a generic 500 with no ARN, account or action', () => {
    const exception = makeHandler().createHttpException(
      awsError('AccessDeniedException', accessDenied),
      { endpoint: 'clone', clientIp: '203.0.113.7' }
    );

    expect(exception.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    const body = exception.getResponse() as Record<string, unknown>;
    expect(body.message).toBe('An internal error occurred while processing your request.');
    expect(body.errorCode).toBe('INTERNAL_ERROR');
    const text = JSON.stringify(body);
    for (const leak of ['arn:aws', '111122223333', 'ConditionCheckItem', 'AccessDenied']) {
      expect(text).not.toContain(leak);
    }
  });

  it('treats any message naming an ARN as internal, even without SDK metadata', () => {
    const exception = makeHandler().createHttpException(new Error(accessDenied));

    expect(exception.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(JSON.stringify(exception.getResponse())).not.toContain('arn:aws');
  });

  it('never echoes the request context back to the caller', () => {
    const exception = makeHandler().createHttpException(
      new Error('Voice sample file is required'),
      { endpoint: 'cloneWithUpload', clientIp: '203.0.113.7', requestBody: { language: 'en' } }
    );

    const body = exception.getResponse() as Record<string, unknown>;
    expect(body).not.toHaveProperty('details');
    expect(JSON.stringify(body)).not.toContain('203.0.113.7');
  });

  it('still passes deliberate client errors through', () => {
    const handler = makeHandler();

    const validation = handler.createHttpException(new Error('Voice sample file is required'));
    expect(validation.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((validation.getResponse() as Record<string, unknown>).message).toBe(
      'Voice sample file is required'
    );

    const notFound = handler.createHttpException(new Error('Job abc not found'));
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect((notFound.getResponse() as Record<string, unknown>).message).toBe('Job abc not found');
  });

  it('logs the full internal message on the server', () => {
    const handler = makeHandler();
    const logger = (handler as unknown as { logger: Record<string, (...args: unknown[]) => void> })
      .logger;
    const calls: unknown[][] = [];
    for (const level of ['error', 'warn', 'log'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        calls.push(args);
      });
    }

    handler.createHttpException(awsError('AccessDeniedException', accessDenied));

    expect(JSON.stringify(calls)).toContain('dynamodb:ConditionCheckItem');
  });
});
