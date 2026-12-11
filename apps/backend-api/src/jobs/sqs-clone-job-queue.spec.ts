import { describe, expect, it, vi } from 'vitest';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { SqsCloneJobQueue } from './sqs-clone-job-queue.js';

const queueUrl = 'https://sqs.us-west-2.amazonaws.com/123456789012/echoforge-clone-jobs';

describe('SqsCloneJobQueue', () => {
  it('sends the job id as JSON to the clone-jobs queue', async () => {
    const send = vi.fn().mockResolvedValue({ MessageId: 'm1' });
    const queue = new SqsCloneJobQueue({ send }, queueUrl);

    expect(await queue.publish('a'.repeat(32))).toBe(true);
    const command = send.mock.calls[0][0] as SendMessageCommand;
    expect(command).toBeInstanceOf(SendMessageCommand);
    expect(command.input).toEqual({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify({ jobId: 'a'.repeat(32) }),
    });
  });

  it('returns false when SQS rejects the message, leaving it to the sweep', async () => {
    const send = vi.fn().mockRejectedValue(new Error('throttled'));

    expect(await new SqsCloneJobQueue({ send }, queueUrl).publish('a'.repeat(32))).toBe(false);
  });

  it('returns false without a queue URL', async () => {
    const send = vi.fn();

    expect(await new SqsCloneJobQueue({ send }, undefined).publish('a'.repeat(32))).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
