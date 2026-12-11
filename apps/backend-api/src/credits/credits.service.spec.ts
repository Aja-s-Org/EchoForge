import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConflictException,
  NotImplementedException,
  UnauthorizedException,
} from '@nestjs/common';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { CreditsUnsupportedError, JobStore } from '../jobs/job-store.js';
import { DatabaseService } from '../services/database.service.js';
import { WebSessionService } from '../auth/web-session.service.js';
import { CreditsService } from './credits.service.js';
import { creditDay } from './credit-math.js';

const SID = 'c'.repeat(32);
const NOW = new Date('2026-12-06T10:00:00.000Z');

describe('CreditsService (#115)', () => {
  let store: InMemoryJobStore;
  let verifyToken: ReturnType<typeof vi.fn>;
  let credits: CreditsService;

  const NOW_S = Math.floor(NOW.getTime() / 1000);

  beforeEach(async () => {
    store = new InMemoryJobStore();
    verifyToken = vi.fn((token: string) =>
      token === 'tab-token'
        ? { sid: SID, iat: NOW_S - 60, exp: NOW_S + 3600, maxExp: NOW_S + 86_400 }
        : token === 'old-token'
          ? { sid: SID, iat: NOW_S - 90_000, exp: NOW_S - 60, maxExp: NOW_S - 1 }
          : null
    );
    credits = new CreditsService(new DatabaseService(store), {
      verifyToken,
    } as unknown as WebSessionService);
    await store.createWebSession({
      sessionId: SID,
      clientIp: '1.2.3.4',
      createdAt: new Date(NOW.getTime() - 60_000),
      expiresAt: new Date(NOW.getTime() + 3_600_000),
      rateLimitSince: new Date(0),
      maxPerIp: 100,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function anonymousClone(seconds: number): Promise<string> {
    const result = await store.createWebSessionJob({
      voiceSampleFile: `uploads/${SID}/a.wav`,
      transcription: 'Hello',
      webSessionId: SID,
      maxActiveJobs: 5,
      maxClonesPerHour: 5,
      clonesSince: new Date(0),
      creditReservation: {
        seconds,
        accounts: [
          { id: `session:${SID}`, allowanceSeconds: 300, expiresAt: NOW },
        ],
      },
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);
    return result.job.id;
  }

  describe('summary', () => {
    it('reports an anonymous visitor’s balance', async () => {
      await anonymousClone(45);
      await expect(
        credits.summary({ webSessionId: SID, clientIp: '1.2.3.4' }, NOW)
      ).resolves.toEqual({
        scope: 'anonymous',
        unlimited: false,
        allowanceSeconds: 300,
        usedSeconds: 45,
        remainingSeconds: 255,
        resetsAt: '2026-12-07T00:00:00.000Z',
      });
    });

    it('reports a signed-in user’s balance for today', async () => {
      await expect(
        credits.summary({ webSessionId: SID, ownerSub: 'sub-a' }, NOW)
      ).resolves.toMatchObject({
        scope: 'account',
        allowanceSeconds: 900,
        remainingSeconds: 900,
      });
    });

    it('has nothing to report for an API-key client', async () => {
      await expect(credits.summary({}, NOW)).resolves.toEqual({
        scope: 'service',
        unlimited: true,
      });
    });

    it('answers 501 on a store without credit balances', async () => {
      const storeWithoutCredits = {
        getCreditBalances: async () => {
          throw new CreditsUnsupportedError('test');
        },
      } as unknown as JobStore;
      const service = new CreditsService(
        new DatabaseService(storeWithoutCredits),
        { verifyToken } as unknown as WebSessionService
      );
      await expect(
        service.summary({ webSessionId: SID }, NOW)
      ).rejects.toBeInstanceOf(NotImplementedException);
    });
  });

  describe('claim', () => {
    it('moves the session’s clones and minutes to the account', async () => {
      const jobId = await anonymousClone(60);
      await store.update(jobId, {
        status: 'completed',
        audioDurationMs: 41_000,
      });

      await expect(credits.claim('sub-a', 'tab-token', NOW)).resolves.toEqual({
        claimedJobs: 1,
        transferredSeconds: 41,
        complete: true,
      });
      expect((await store.get(jobId))?.ownerSub).toBe('sub-a');
      const [balance] = await store.getCreditBalances([
        `user:sub-a:${creditDay(NOW)}`,
      ]);
      expect(balance?.usedSeconds).toBe(41);
    });

    it('accepts a web-session token within the refresh grace period', async () => {
      vi.stubEnv('WEB_SESSION_REFRESH_GRACE_SECONDS', '600');
      await credits.claim('sub-a', 'tab-token', NOW);
      expect(verifyToken).toHaveBeenCalledWith('tab-token', expect.any(Number));
    });

    it('refuses a session that reached its maximum age, as a refresh does', async () => {
      await expect(
        credits.claim('sub-a', 'old-token', NOW)
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a revoked session whose token still verifies', async () => {
      await store.deleteWebSession(SID);
      await expect(
        credits.claim('sub-a', 'tab-token', NOW)
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a session whose record expired beyond the refresh grace', async () => {
      vi.stubEnv('WEB_SESSION_REFRESH_GRACE_SECONDS', '60');
      await expect(
        credits.claim('sub-a', 'tab-token', new Date(NOW.getTime() + 3_700_000))
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a bad web-session token with 401', async () => {
      await expect(
        credits.claim('sub-a', 'forged', NOW)
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a session another account already claimed with 409', async () => {
      await anonymousClone(30);
      await credits.claim('sub-a', 'tab-token', NOW);
      await expect(
        credits.claim('sub-b', 'tab-token', NOW)
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('answers 501 when credits are switched off', async () => {
      vi.stubEnv('VOICE_CREDITS_ENABLED', 'false');
      await expect(
        credits.claim('sub-a', 'tab-token', NOW)
      ).rejects.toBeInstanceOf(NotImplementedException);
    });
  });
});
