import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app/app.module';
import { JobDispatcherService } from './jobs/job-dispatcher.service';
import { JobEventsService } from './jobs/job-events.service';
import { JobSweepService } from './jobs/job-sweep.service';
import { QueueEventHandler } from './jobs/queue-event-handler';

/**
 * Lambda handler for the job pipeline on AWS (#75): the SQS event source
 * mappings for clone-jobs and job-events, and the EventBridge Scheduler sweep.
 * The Nest context is created once per execution environment and reused across
 * invocations. HTTP traffic is wired separately in #78.
 */
let queueHandler: Promise<QueueEventHandler> | undefined;

async function createQueueHandler(): Promise<QueueEventHandler> {
  const app: INestApplicationContext = await NestFactory.createApplicationContext(AppModule, {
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

export async function handler(event: unknown) {
  queueHandler ??= createQueueHandler().catch((error) => {
    // Let the next invocation retry a failed start instead of caching it.
    queueHandler = undefined;
    throw error;
  });
  return (await queueHandler).handle(event);
}
