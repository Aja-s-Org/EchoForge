import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleApiClient } from './google-api-client';
import { PubSubCloneJobQueue } from './job-queue';

describe('PubSubCloneJobQueue', () => {
  const originalProject = process.env['GCP_PROJECT_ID'];
  const originalTopic = process.env['CLONE_JOBS_TOPIC'];

  beforeEach(() => {
    process.env['GCP_PROJECT_ID'] = 'test-project';
    process.env['CLONE_JOBS_TOPIC'] = 'test-clone-jobs';
  });

  afterEach(() => {
    if (originalProject === undefined) delete process.env['GCP_PROJECT_ID'];
    else process.env['GCP_PROJECT_ID'] = originalProject;
    if (originalTopic === undefined) delete process.env['CLONE_JOBS_TOPIC'];
    else process.env['CLONE_JOBS_TOPIC'] = originalTopic;
  });

  it('publishes {jobId} to the topic', async () => {
    const request = vi.fn().mockResolvedValue({ messageIds: ['1'] });
    const queue = new PubSubCloneJobQueue({ request } as unknown as GoogleApiClient);
    queue.sleep = vi.fn().mockResolvedValue(undefined);

    expect(await queue.publish('a'.repeat(32))).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    const options = request.mock.calls[0]![0] as {
      url: string;
      data: { messages: Array<{ data: string }> };
    };
    expect(options.url).toBe(
      'https://pubsub.googleapis.com/v1/projects/test-project/topics/test-clone-jobs:publish'
    );
    expect(JSON.parse(Buffer.from(options.data.messages[0]!.data, 'base64').toString('utf8'))).toEqual({
      jobId: 'a'.repeat(32),
    });
  });

  it('retries a couple of times and reports failure without throwing', async () => {
    const request = vi.fn().mockRejectedValue(new Error('unavailable'));
    const queue = new PubSubCloneJobQueue({ request } as unknown as GoogleApiClient);
    queue.sleep = vi.fn().mockResolvedValue(undefined);

    expect(await queue.publish('a'.repeat(32))).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
    expect(queue.sleep).toHaveBeenCalledTimes(2);
  });
});
