import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { CLONE_JOB_QUEUE, CloneJobQueue, SubscribableCloneJobQueue } from './job-queue';
import { JobDispatcherService } from './job-dispatcher.service';

/**
 * Local-only bridge from the in-memory queue to the same dispatcher used by
 * the GCP push route. GCP Pub/Sub pushes messages itself and has no subscribe
 * method, so it is left untouched.
 */
@Injectable()
export class LocalQueueBridge implements OnModuleInit {
  constructor(
    @Inject(CLONE_JOB_QUEUE) private readonly queue: CloneJobQueue,
    private readonly dispatcher: JobDispatcherService
  ) {}

  onModuleInit(): void {
    if (isSubscribable(this.queue)) {
      this.queue.subscribe((jobId) => this.dispatcher.dispatch(jobId));
    }
  }
}

function isSubscribable(queue: CloneJobQueue): queue is SubscribableCloneJobQueue {
  return 'subscribe' in queue && typeof queue.subscribe === 'function';
}
