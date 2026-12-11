import { describe, expect, it } from 'vitest';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBJobStore } from './dynamodb-job-store.js';

/**
 * Claiming a web session (#115) when handing its clones to the account fails
 * part way, against a scripted DynamoDB client. The credits move in one
 * transaction first; a job that can't be given the owner afterwards makes the
 * claim report `complete: false` instead of failing it, so the web app can
 * claim again. The DynamoDB Local contract suite covers the happy paths.
 */
type Sent = { name: string; input: Record<string, unknown> };

const SID = 's'.repeat(32);
const SESSION_ACCOUNT = `session:${SID}`;
const JOB_A = 'a'.repeat(32);
const JOB_B = 'b'.repeat(32);

function jobItem(id: string) {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  return {
    id,
    webSessionId: SID,
    createdAt,
    updatedAt: createdAt,
    voiceSampleFile: 'uploads/x/sample.wav',
    transcription: 'Hello there',
    status: 'completed',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    _version: 3,
  };
}

function scriptedStore(updateJob: (jobId: string) => void) {
  const sent: Sent[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      const input = command.input;
      sent.push({ name, input });
      const key = (input['Key'] as { id?: string } | undefined)?.id;
      if (name === GetCommand.name && key === `__credits:${SESSION_ACCOUNT}`) {
        return { Item: { id: key, used: 40 } };
      }
      if (name === GetCommand.name && (key === JOB_A || key === JOB_B)) {
        return { Item: jobItem(key) };
      }
      if (name === TransactWriteCommand.name) return {};
      if (name === QueryCommand.name) {
        return { Items: [jobItem(JOB_A), jobItem(JOB_B)] };
      }
      if (name === UpdateCommand.name && key) {
        updateJob(key);
        return {};
      }
      return {};
    },
  };
  const store = new DynamoDBJobStore({
    client: client as unknown as DynamoDBDocumentClient,
    tableName: 'jobs',
  });
  return { store, sent };
}

const claimInput = {
  webSessionId: SID,
  ownerSub: 'sub-a',
  sessionAccountId: SESSION_ACCOUNT,
  sessionExpiresAt: new Date(Date.now() + 8 * 86_400_000),
  ownerAccount: {
    id: 'user:sub-a:2026-12-06',
    allowanceSeconds: 900,
    expiresAt: new Date(Date.now() + 4 * 86_400_000),
  },
};

describe('DynamoDBJobStore.claimWebSession ownership handover (scripted client)', () => {
  it('reports complete when every clone gets the owner', async () => {
    const { store, sent } = scriptedStore(() => undefined);

    await expect(store.claimWebSession(claimInput)).resolves.toEqual({
      outcome: 'claimed',
      jobs: 2,
      transferredSeconds: 40,
      complete: true,
    });
    expect(
      sent.filter((c) => c.name === TransactWriteCommand.name)
    ).toHaveLength(1);
  });

  it('keeps the credit transfer and reports incomplete when giving a clone its owner fails', async () => {
    const { store, sent } = scriptedStore((jobId) => {
      if (jobId === JOB_A) throw new Error('ProvisionedThroughputExceeded');
    });

    await expect(store.claimWebSession(claimInput)).resolves.toEqual({
      outcome: 'claimed',
      jobs: 1,
      transferredSeconds: 40,
      complete: false,
    });
    // The credits moved once, and the other clone was still handed over.
    expect(
      sent.filter((c) => c.name === TransactWriteCommand.name)
    ).toHaveLength(1);
    const owned = sent
      .filter((c) => c.name === UpdateCommand.name)
      .map((c) => (c.input['Key'] as { id: string }).id);
    expect(owned).toContain(JOB_B);
  });

  it('reports incomplete when a clone keeps changing under the claim', async () => {
    const { store } = scriptedStore((jobId) => {
      if (jobId === JOB_B) {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    });

    await expect(store.claimWebSession(claimInput)).resolves.toEqual({
      outcome: 'claimed',
      jobs: 1,
      transferredSeconds: 40,
      complete: false,
    });
  });

  it('reports incomplete instead of failing when listing the clones fails', async () => {
    const { store } = scriptedStore(() => undefined);
    const original = (
      store as unknown as { client: { send: (c: unknown) => Promise<unknown> } }
    ).client;
    const send = original.send.bind(original);
    original.send = async (command: unknown) => {
      if ((command as object).constructor.name === QueryCommand.name) {
        throw new Error('index unavailable');
      }
      return send(command);
    };

    await expect(store.claimWebSession(claimInput)).resolves.toEqual({
      outcome: 'claimed',
      jobs: 0,
      transferredSeconds: 40,
      complete: false,
    });
  });
});
