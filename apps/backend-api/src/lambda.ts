import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import serverlessExpress from '@codegenie/serverless-express';
import type { Callback, Context, Handler } from 'aws-lambda';

const noCallback: Callback = () => undefined;
import { AppModule } from './app/app.module';
import { getTrustProxyHops } from './config/trust-proxy.config';
import { JobDispatcherService } from './jobs/job-dispatcher.service';
import { JobEventsService } from './jobs/job-events.service';
import { JobSweepService } from './jobs/job-sweep.service';
import { isSqsEvent, isSweepEvent, QueueEventHandler } from './jobs/queue-event-handler';

/**
 * Lambda handler for AWS (#75/#78): SQS clone-jobs/job-events, EventBridge
 * sweep, and HTTP requests via Function URL / API Gateway HTTP API.
 * A single Nest app is created once per execution environment and reused.
 */
let runtime: Promise<{ http: Handler; queue: QueueEventHandler }> | undefined;
let secretsLoaded: Promise<void> | undefined;

async function loadSecretsFromManager(): Promise<void> {
  const secretEnvVars = [
    ['WEB_SESSION_SIGNING_KEY_SECRET_ARN', 'WEB_SESSION_SIGNING_KEY', true],
    ['ECHOFORGE_API_KEYS_SECRET_ARN', 'ECHOFORGE_API_KEYS', true],
    ['TURNSTILE_SECRET_KEY_SECRET_ARN', 'TURNSTILE_SECRET_KEY', false],
  ] as const;

  const targets = secretEnvVars.filter(([arnEnv]) => process.env[arnEnv]);
  if (targets.length === 0) return;

  const client = new SecretsManagerClient({});
  await Promise.all(
    targets.map(async ([arnEnv, valueEnv, required]) => {
      const secretId = process.env[arnEnv]!;
      try {
        const response = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
        process.env[valueEnv] = response.SecretString ?? '';
      } catch (error) {
        if (required) throw error;
        // Turnstile secret may be unset before first out-of-band version.
        process.env[valueEnv] = process.env[valueEnv] ?? '';
      }
    }),
  );
}

async function createRuntime(): Promise<{ http: Handler; queue: QueueEventHandler }> {
  secretsLoaded ??= loadSecretsFromManager().catch((error) => {
    secretsLoaded = undefined;
    throw error;
  });
  await secretsLoaded;

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.set('trust proxy', getTrustProxyHops());
  app.setGlobalPrefix('api');
  await app.init();

  const dispatcher = app.get(JobDispatcherService);
  const events = app.get(JobEventsService);
  const sweep = app.get(JobSweepService);

  return {
    http: serverlessExpress({ app: app.getHttpAdapter().getInstance() }),
    queue: new QueueEventHandler({
      dispatch: (jobId) => dispatcher.dispatch(jobId),
      handleEvent: (event) => events.handle(event),
      sweep: () => sweep.run(),
    }),
  };
}

function isHttpEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const e = event as Record<string, unknown>;
  const requestContext = e['requestContext'] as Record<string, unknown> | undefined;
  const http = requestContext?.['http'] as Record<string, unknown> | undefined;
  return (
    typeof http?.['method'] === 'string' ||
    typeof e['httpMethod'] === 'string' ||
    typeof e['rawPath'] === 'string' ||
    typeof e['path'] === 'string'
  );
}

// Two parameters only: the Node.js 24 Lambda runtime refuses to load a handler
// declared with a third (callback) parameter. serverless-express resolves its
// promise in its default PROMISE mode and never calls the callback.
export async function handler(event: unknown, context: Context): Promise<unknown> {
  runtime ??= createRuntime().catch((error) => {
    runtime = undefined;
    throw error;
  });
  const { http, queue } = await runtime;

  if (isSqsEvent(event) || isSweepEvent(event)) {
    return queue.handle(event);
  }

  if (isHttpEvent(event)) {
    return http(event, context, noCallback);
  }

  throw new Error('Unsupported Lambda event');
}
