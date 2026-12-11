import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  NotImplementedException,
} from '@nestjs/common';
import { AdminService, DISABLED_CANCEL_ERROR } from './admin.service.js';
import type { AdminUserRecord, AdminUsersService } from './admin-users.service.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { creditDay } from '../credits/credit-math.js';
import {
  CreditsUnsupportedError,
  MAX_GRANTS_PER_BALANCE,
} from '../jobs/job-store.js';

const NOW = new Date();
const TODAY = creditDay(NOW);
const ADA = '11111111-1111-4111-8111-111111111111';
const ROOT = '22222222-2222-4222-8222-222222222222';
const SID = 'a'.repeat(32);

function record(sub: string, email: string, enabled = true): AdminUserRecord {
  return {
    sub,
    email,
    status: 'CONFIRMED',
    enabled,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
}

function fakeUsers() {
  const users = new Map<string, AdminUserRecord>([
    [ADA, record(ADA, 'ada@example.com')],
    [ROOT, record(ROOT, 'root@example.com')],
  ]);
  const admins = new Set([ROOT]);
  const fake = {
    users,
    admins,
    search: vi.fn(async (prefix: string) =>
      [...users.values()].filter((user) => user.email?.startsWith(prefix))
    ),
    get: vi.fn(async (sub: string) => users.get(sub) ?? null),
    require: vi.fn(async (sub: string) => {
      const user = users.get(sub);
      if (!user) throw new NotFoundException('No account with that ID');
      return user;
    }),
    isAdmin: vi.fn(async (sub: string) => admins.has(sub)),
    disable: vi.fn(async (sub: string) => {
      users.set(sub, { ...users.get(sub)!, enabled: false });
    }),
    enable: vi.fn(async (sub: string) => {
      users.set(sub, { ...users.get(sub)!, enabled: true });
    }),
  };
  return fake;
}

describe('AdminService (#117)', () => {
  let store: InMemoryJobStore;
  let users: ReturnType<typeof fakeUsers>;
  let service: AdminService;

  beforeEach(() => {
    store = new InMemoryJobStore();
    users = fakeUsers();
    service = new AdminService(
      new DatabaseService(store),
      users as unknown as AdminUsersService
    );
    service.cancelRecheckMs = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function ownedClone(sub: string, seconds = 60) {
    const result = await store.createWebSessionJob({
      voiceSampleFile: `uploads/${SID}/a.wav`,
      transcription: 'Hello there, admin.',
      webSessionId: SID,
      ownerSub: sub,
      maxActiveJobs: 50,
      maxClonesPerHour: 50,
      clonesSince: new Date(0),
      creditReservation: {
        seconds,
        accounts: [
          {
            id: `user:${sub}:${TODAY}`,
            allowanceSeconds: 900,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        ],
      },
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);
    return result.job;
  }

  it('finds users by the start of their email', async () => {
    await expect(service.searchUsers('ada@')).resolves.toEqual([
      record(ADA, 'ada@example.com'),
    ]);
  });

  it('shows a user with today’s minutes and their recent clones', async () => {
    const job = await ownedClone(ADA, 120);
    const detail = await service.getUser(ADA, NOW);

    expect(detail.user).toMatchObject({ sub: ADA, admin: false, enabled: true });
    expect(detail.credits).toMatchObject({
      day: TODAY,
      unlimited: false,
      usedSeconds: 120,
      allowanceSeconds: 900,
      grantedSeconds: 0,
      remainingSeconds: 780,
      grants: [],
    });
    expect(detail.recentClones).toEqual([
      expect.objectContaining({
        jobId: job.id,
        status: 'queued',
        backend: 'cpu',
        scope: 'account',
        ownerSub: ADA,
        textLength: 'Hello there, admin.'.length,
        reservedSeconds: 120,
      }),
    ]);
    // The text itself never leaves the store through the admin tools.
    expect(JSON.stringify(detail)).not.toContain('Hello there');
  });

  it('shows an admin as unlimited', async () => {
    const detail = await service.getUser(ROOT, NOW);
    expect(detail.user.admin).toBe(true);
    expect(detail.credits).toMatchObject({ unlimited: true, usedSeconds: 0 });
    expect(detail.credits?.remainingSeconds).toBeUndefined();
  });

  it('answers 404 for an unknown user', async () => {
    await expect(
      service.getUser('33333333-3333-4333-8333-333333333333')
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('disables a user and cancels only their queued clones, refunding them', async () => {
    const queued = await ownedClone(ADA, 60);
    const running = await ownedClone(ADA, 60);
    await store.claim(running.id, 'exec-1');
    const other = await ownedClone(ROOT, 60);

    const result = await service.disableUser(ADA, ROOT);

    expect(users.disable).toHaveBeenCalledWith(ADA);
    expect(result).toEqual({
      user: expect.objectContaining({ sub: ADA, enabled: false }),
      cancelledClones: 1,
    });
    expect(await store.get(queued.id)).toMatchObject({
      status: 'failed',
      error: DISABLED_CANCEL_ERROR,
      credits: { reservedSeconds: 60, chargedSeconds: 0 },
    });
    expect((await store.get(running.id))?.status).toBe('running');
    expect((await store.get(other.id))?.status).toBe('queued');
    // The cancelled clone's minute went back; the running one still holds its.
    const [balance] = await store.getCreditBalances([`user:${ADA}:${TODAY}`]);
    expect(balance?.usedSeconds).toBe(60);
  });

  it('leaves a clone dispatched while the stale history page was read', async () => {
    const job = await ownedClone(ADA, 60);
    // The owner index answers with the job still queued, but the dispatcher
    // reserves a slot for it before the cancel writes.
    const listOwnerJobs = store.listOwnerJobs.bind(store);
    vi.spyOn(store, 'listOwnerJobs').mockImplementation(async (...args) => {
      const page = await listOwnerJobs(...args);
      await store.reserveDispatch({
        jobId: job.id,
        maxConcurrent: 5,
        leaseUntil: new Date(Date.now() + 60_000),
      });
      return page;
    });

    const result = await service.disableUser(ADA, ROOT);

    expect(result.cancelledClones).toBe(0);
    const after = await store.get(job.id);
    expect(after?.status).toBe('dispatched');
    expect(after?.error).toBeUndefined();
    // Still reserved, not refunded: the worker is spending it.
    const [balance] = await store.getCreditBalances([`user:${ADA}:${TODAY}`]);
    expect(balance?.usedSeconds).toBe(60);
  });

  it('refuses new clones from a disabled user until they are enabled', async () => {
    await service.disableUser(ADA, ROOT);
    await expect(store.isOwnerDisabled(ADA)).resolves.toBe(true);
    await expect(ownedClone(ADA)).rejects.toThrow('owner-disabled');
    // Other accounts and anonymous tabs are unaffected.
    await expect(ownedClone(ROOT)).resolves.toBeDefined();

    await service.enableUser(ADA, ROOT);
    await expect(store.isOwnerDisabled(ADA)).resolves.toBe(false);
    await expect(ownedClone(ADA)).resolves.toBeDefined();
  });

  it('runs a second cancel pass for clones the index showed late', async () => {
    const job = await ownedClone(ADA, 60);
    const listOwnerJobs = store.listOwnerJobs.bind(store);
    let calls = 0;
    vi.spyOn(store, 'listOwnerJobs').mockImplementation(async (...args) => {
      calls += 1;
      // The first pass does not see the clone yet.
      return calls === 1 ? { jobs: [] } : listOwnerJobs(...args);
    });

    const result = await service.disableUser(ADA, ROOT);

    expect(result.cancelledClones).toBe(1);
    expect((await store.get(job.id))?.status).toBe('failed');
  });

  it('removes the disabled marker again when Cognito refuses the disable', async () => {
    users.disable.mockRejectedValueOnce(new Error('Cognito down'));
    await expect(service.disableUser(ADA, ROOT)).rejects.toThrow('Cognito down');
    await expect(store.isOwnerDisabled(ADA)).resolves.toBe(false);
  });

  it('refuses a grant past the daily limit on grants with 409', async () => {
    for (let index = 0; index < MAX_GRANTS_PER_BALANCE; index += 1) {
      await service.grantCredits(ADA, 60, undefined, `account_${ROOT}`, NOW);
    }
    await expect(
      service.grantCredits(ADA, 60, undefined, `account_${ROOT}`, NOW)
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('shows a top user without an email when their lookup fails', async () => {
    const job = await ownedClone(ADA);
    await store.claim(job.id, 'exec-1');
    await store.applyEvent({
      jobId: job.id,
      executionName: 'exec-1',
      seq: 1,
      type: 'completed',
      at: new Date().toISOString(),
      outputFile: `voice_results/${job.id}.wav`,
      durationMs: 30_000,
    });
    users.get.mockRejectedValueOnce(new Error('throttled'));
    const report = await service.usage(1, NOW);
    expect(report.topUsers).toEqual([{ sub: ADA, seconds: 30 }]);
  });

  it('refuses to let an admin disable their own account', async () => {
    await expect(service.disableUser(ROOT, ROOT)).rejects.toBeInstanceOf(
      BadRequestException
    );
    expect(users.disable).not.toHaveBeenCalled();
  });

  it('enables a disabled user again', async () => {
    await service.disableUser(ADA, ROOT);
    const result = await service.enableUser(ADA, ROOT);
    expect(users.enable).toHaveBeenCalledWith(ADA);
    expect(result.user.enabled).toBe(true);
  });

  it('grants minutes for today, which raise the balance, with the note', async () => {
    await ownedClone(ADA, 900);
    const credits = await service.grantCredits(
      ADA,
      300,
      'Conference demo',
      `account_${ROOT}`,
      NOW
    );
    expect(credits).toMatchObject({
      usedSeconds: 900,
      allowanceSeconds: 900,
      grantedSeconds: 300,
      remainingSeconds: 300,
      grants: [
        expect.objectContaining({
          seconds: 300,
          note: 'Conference demo',
          grantedBy: `account_${ROOT}`,
        }),
      ],
    });
    // The granted minutes can really be spent.
    await expect(ownedClone(ADA, 300)).resolves.toBeDefined();
  });

  it('refuses grants for an unknown user and where credits are off', async () => {
    await expect(
      service.grantCredits('33333333-3333-4333-8333-333333333333', 60, undefined, 'x')
    ).rejects.toBeInstanceOf(NotFoundException);
    vi.stubEnv('VOICE_CREDITS_ENABLED', 'false');
    await expect(service.grantCredits(ADA, 60, undefined, 'x')).rejects.toBeInstanceOf(
      BadRequestException
    );
  });

  it('reports usage per day, oldest first, and the top users with their emails', async () => {
    for (const [sub, durationMs] of [
      [ADA, 30_000],
      [ROOT, 90_000],
    ] as const) {
      const job = await ownedClone(sub);
      await store.claim(job.id, 'exec-1');
      await store.applyEvent({
        jobId: job.id,
        executionName: 'exec-1',
        seq: 1,
        type: 'completed',
        at: new Date().toISOString(),
        outputFile: `voice_results/${job.id}.wav`,
        durationMs,
      });
    }

    const report = await service.usage(3, NOW);

    expect(report.days.map((day) => day.day)).toEqual([
      creditDay(new Date(NOW.getTime() - 2 * 86_400_000)),
      creditDay(new Date(NOW.getTime() - 86_400_000)),
      TODAY,
    ]);
    expect(report.days[2]).toEqual({
      day: TODAY,
      accountSeconds: 120,
      anonymousSeconds: 0,
      enhanceSeconds: 0,
    });
    expect(report.totals).toEqual({ accountSeconds: 120, anonymousSeconds: 0, enhanceSeconds: 0 });
    expect(report.topUsers).toEqual([
      { sub: ROOT, email: 'root@example.com', seconds: 90 },
      { sub: ADA, email: 'ada@example.com', seconds: 30 },
    ]);
  });

  it('turns a store’s refusal of usage into 501', async () => {
    vi.spyOn(store, 'getDailyUsage').mockRejectedValue(
      new CreditsUnsupportedError('test')
    );
    await expect(service.usage(30)).rejects.toBeInstanceOf(NotImplementedException);
  });

  it('lists recent clones across users and shows one clone', async () => {
    const first = await ownedClone(ADA);
    const second = await ownedClone(ROOT);
    const clones = await service.recentClones(10);
    expect(clones.map((clone) => clone.jobId).sort()).toEqual(
      [first.id, second.id].sort()
    );
    await expect(service.clone(first.id)).resolves.toMatchObject({
      jobId: first.id,
      scope: 'account',
    });
    await expect(service.clone('f'.repeat(32))).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('shows the voice-consent record on a clone, without any raw IP (#119)', async () => {
    const voiceConsent = {
      version: 'consent-v1',
      acceptedAt: '2026-12-06T10:00:00.000Z',
      ownerSub: ADA,
      webSessionId: SID,
      ipHash: 'f'.repeat(64),
    };
    const consented = await store.create({
      voiceSampleFile: `uploads/${SID}/a.wav`,
      transcription: 'Hello there.',
      webSessionId: SID,
      ownerSub: ADA,
      voiceConsent,
    });
    const exempt = await ownedClone(ROOT);

    await expect(service.clone(consented.id)).resolves.toMatchObject({ voiceConsent });
    expect((await service.clone(consented.id)).voiceConsentExempt).toBeUndefined();
    expect((await service.clone(exempt.id)).voiceConsent).toBeUndefined();
  });

  it('says why a clone was exempt from voice consent, and nothing for older clones (#119)', async () => {
    const admin = await store.create({
      voiceSampleFile: `uploads/${SID}/a.wav`,
      transcription: 'Hello there.',
      webSessionId: SID,
      ownerSub: ROOT,
      voiceConsentExempt: 'admin',
    });
    const apiKeyClone = await store.create({
      voiceSampleFile: 'uploads/1-a.wav',
      transcription: 'Hello there.',
      voiceConsentExempt: 'api-key',
    });
    const before = await ownedClone(ADA);

    expect((await service.clone(admin.id)).voiceConsentExempt).toBe('admin');
    expect((await service.clone(apiKeyClone.id)).voiceConsentExempt).toBe('api-key');
    const older = await service.clone(before.id);
    expect(older.voiceConsent).toBeUndefined();
    expect(older.voiceConsentExempt).toBeUndefined();
  });
});
