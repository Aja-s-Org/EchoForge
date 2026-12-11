import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
// The named export: the package is CommonJS with `export default` typings, so
// under nodenext a default import is typed as the module object, not callable,
// although Node hands an ES module the function itself.
import { configure as serverlessExpress } from '@codegenie/serverless-express';
import type { Callback, Context, Handler } from 'aws-lambda';

const noCallback: Callback = () => undefined;
import { AppModule } from './app/app.module.js';
import { getTrustProxyHops } from './config/trust-proxy.config.js';
import { JobDispatcherService } from './jobs/job-dispatcher.service.js';
import { JobEventsService } from './jobs/job-events.service.js';
import { JobFailureCleanup } from './jobs/job-failure-cleanup.js';
import {
  isDynamoDbStreamEvent,
  JobTerminalStreamHandler,
} from './jobs/job-terminal-stream.js';
import { JobSweepService } from './jobs/job-sweep.service.js';
import { CloneNotifier } from './notifications/clone-notifier.js';
import {
  isSqsEvent,
  isSweepEvent,
  QueueEventHandler,
} from './jobs/queue-event-handler.js';

/**
 * Lambda handler for AWS (#75/#78): SQS clone-jobs/job-events, EventBridge
 * sweep, the jobs table stream's finished jobs (#132 cleanup, #120 emails), and
 * HTTP requests via Function URL / API Gateway HTTP API.
 * A single Nest app is created once per execution environment and reused.
 */
interface Runtime {
  http: Handler;
  queue: QueueEventHandler;
  terminal: JobTerminalStreamHandler;
}

let runtime: Promise<Runtime> | undefined;
let secretsLoaded: Promise<void> | undefined;
let secretsClient: SecretsManagerClient | undefined;

// The Turnstile secret's value is stored by hand after a deploy, and the
// every-minute sweep keeps an instance warm indefinitely, so a value missing
// at cold start is fetched again, at most once per interval, on web requests.
const TURNSTILE_REFETCH_INTERVAL_MS = 5 * 60_000;
let turnstileCheckedAt = 0;

async function fetchSecretString(secretId: string): Promise<string> {
  secretsClient ??= new SecretsManagerClient({});
  const response = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretId })
  );
  return response.SecretString ?? '';
}

export async function refreshTurnstileSecretIfMissing(
  now = Date.now(),
  fetchSecret: (secretId: string) => Promise<string> = fetchSecretString
): Promise<void> {
  const secretId = process.env['TURNSTILE_SECRET_KEY_SECRET_ARN'];
  if (!secretId || process.env['TURNSTILE_SECRET_KEY']) return;
  if (now - turnstileCheckedAt < TURNSTILE_REFETCH_INTERVAL_MS) return;
  turnstileCheckedAt = now;
  try {
    process.env['TURNSTILE_SECRET_KEY'] = await fetchSecret(secretId);
  } catch {
    // Still unset: web sessions keep answering 503 until the next attempt.
  }
}

async function loadSecretsFromManager(): Promise<void> {
  const secretEnvVars = [
    ['WEB_SESSION_SIGNING_KEY_SECRET_ARN', 'WEB_SESSION_SIGNING_KEY', true],
    ['ECHOFORGE_API_KEYS_SECRET_ARN', 'ECHOFORGE_API_KEYS', true],
    ['TURNSTILE_SECRET_KEY_SECRET_ARN', 'TURNSTILE_SECRET_KEY', false],
  ] as const;

  const targets = secretEnvVars.filter(([arnEnv]) => process.env[arnEnv]);
  if (targets.length === 0) return;

  turnstileCheckedAt = Date.now();
  await Promise.all(
    targets.map(async ([arnEnv, valueEnv, required]) => {
      const secretId = process.env[arnEnv]!;
      try {
        process.env[valueEnv] = await fetchSecretString(secretId);
      } catch (error) {
        if (required) throw error;
        // Turnstile secret may be unset before first out-of-band version.
        process.env[valueEnv] = process.env[valueEnv] ?? '';
      }
    })
  );
}

async function createRuntime(): Promise<Runtime> {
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
    terminal: new JobTerminalStreamHandler(app.get(JobFailureCleanup), app.get(CloneNotifier)),
  };
}

function isHttpEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const e = event as Record<string, unknown>;
  const requestContext = e['requestContext'] as
    | Record<string, unknown>
    | undefined;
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
export async function handler(
  event: unknown,
  context: Context
): Promise<unknown> {
  runtime ??= createRuntime().catch((error) => {
    runtime = undefined;
    throw error;
  });
  const { http, queue, terminal } = await runtime;

  if (isDynamoDbStreamEvent(event)) {
    return terminal.handle(event);
  }

  if (isSqsEvent(event) || isSweepEvent(event)) {
    return queue.handle(event);
  }

  if (isHttpEvent(event)) {
    await refreshTurnstileSecretIfMissing();
    return http(event, context, noCallback);
  }

  throw new Error('Unsupported Lambda event');
}
