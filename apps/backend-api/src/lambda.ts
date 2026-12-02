import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import serverlessExpress from '@codegenie/serverless-express';
import type { Callback, Context, Handler } from 'aws-lambda';
import { AppModule } from './app/app.module';
import { getTrustProxyHops } from './config/trust-proxy.config';
import { JobDispatcherService } from './jobs/job-dispatcher.service';
import { JobEventsService } from './jobs/job-events.service';
import { JobSweepService } from './jobs/job-sweep.service';
import { isSqsEvent, isSweepEvent, QueueEventHandler } from './jobs/queue-event-handler';

/**
 * Lambda handler for AWS (#75/#78): SQS clone-jobs/job-events, EventBridge
 * sweep, and HTTP requests via Function URL / API Gateway HTTP API.
 * The Nest app is created once per execution environment and reused.
 */
let httpServer: Promise<Handler> | undefined;
let queueHandler: Promise<QueueEventHandler> | undefined;

async function createHttpServer(): Promise<Handler> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.set('trust proxy', getTrustProxyHops());
  app.setGlobalPrefix('api');
  await app.init();
  return serverlessExpress({ app: app.getHttpAdapter().getInstance() });
}

async function createQueueHandler(): Promise<QueueEventHandler> {
  // Reuse the HTTP app's container when it exists; otherwise boot a standalone
  // context for queue-only invocations.
  if (httpServer) {
    const server = (await httpServer) as unknown as { app?: NestExpressApplication };
    // serverless-express does not expose the Nest app; boot a dedicated context.
  }
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const dispatcher = app.get(JobDispatcherService);
  const events = app.get(JobEventsService);
  const sweep = app.get(JobSweepService);
  return new QueueEventHandler({
    dispatch: (jobId) => dispatcher.dispatch(jobId),
    handleEvent: (event) => events.handle(event),
    sweep: () => sweep.run(),
  });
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

export async function handler(
  event: unknown,
  context: Context,
  callback: Callback,
): Promise<unknown> {
  if (isSqsEvent(event) || isSweepEvent(event)) {
    queueHandler ??= createQueueHandler().catch((error) => {
      queueHandler = undefined;
      throw error;
    });
    return (await queueHandler).handle(event);
  }

  if (isHttpEvent(event)) {
    httpServer ??= createHttpServer().catch((error) => {
      httpServer = undefined;
      throw error;
    });
    return (await httpServer)(event, context, callback);
  }

  throw new Error('Unsupported Lambda event');
}
