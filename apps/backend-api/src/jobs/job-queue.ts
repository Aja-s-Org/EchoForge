export interface CloneJobQueue {
  /** True only when the broker accepted the message. */
  publish(jobId: string): Promise<boolean>;
}

/** Local queues can deliver published IDs straight to the dispatcher. */
export interface SubscribableCloneJobQueue extends CloneJobQueue {
  subscribe(handler: (jobId: string) => Promise<unknown>): void;
}

export const CLONE_JOB_QUEUE = Symbol('CLONE_JOB_QUEUE');

/** Local/test queue. `failuresRemaining` simulates a dropped publish. */
export class InMemoryCloneJobQueue implements SubscribableCloneJobQueue {
  readonly published: string[] = [];
  readonly errors: unknown[] = [];
  failuresRemaining = 0;

  private readonly subscribers: Array<(jobId: string) => Promise<unknown>> = [];

  subscribe(handler: (jobId: string) => Promise<unknown>): void {
    this.subscribers.push(handler);
  }

  async publish(jobId: string): Promise<boolean> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      return false;
    }
    this.published.push(jobId);
    // Delivery is asynchronous so submission still returns immediately.
    for (const subscriber of this.subscribers) {
      void Promise.resolve()
        .then(() => subscriber(jobId))
        .catch((error) => this.errors.push(error));
    }
    return true;
  }
}
