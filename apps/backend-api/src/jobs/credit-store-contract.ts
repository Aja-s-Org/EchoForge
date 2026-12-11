import { expect, it } from 'vitest';
import {
  CreditAccount,
  CreateWebSessionJobResult,
  GrantLimitError,
  JobStore,
  MAX_GRANTS_PER_BALANCE,
  OWNED_VOICE_JOB_TTL_MS,
  VoiceJob,
  usageBucketOf,
} from './job-store.js';

/**
 * Credit behaviour every store with credits must share (#115). Called from
 * the in-memory suite and the DynamoDB Local suite, so the two cannot drift.
 */
export function creditStoreContract(makeStore: () => JobStore): void {
  const EXPIRES = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
  const account = (id: string, allowanceSeconds?: number): CreditAccount => ({
    id,
    ...(allowanceSeconds !== undefined ? { allowanceSeconds } : {}),
    expiresAt: EXPIRES,
  });
  let sessionCounter = 0;
  const newSid = () => {
    sessionCounter += 1;
    return sessionCounter.toString(16).padStart(32, '0');
  };

  function reserve(
    store: JobStore,
    webSessionId: string,
    seconds: number,
    accounts: CreditAccount[],
    extra: Partial<Pick<VoiceJob, 'ownerSub' | 'kind' | 'enhancement' | 'sampleCleanup'>> = {}
  ): Promise<CreateWebSessionJobResult> {
    return store.createWebSessionJob({
      voiceSampleFile: `uploads/${webSessionId}/sample.wav`,
      transcription: 'Hello there',
      webSessionId,
      maxActiveJobs: 50,
      maxClonesPerHour: 50,
      clonesSince: new Date(Date.now() - 60 * 60 * 1000),
      creditReservation: { seconds, accounts },
      ...extra,
    });
  }

  async function created(
    result: Promise<CreateWebSessionJobResult>
  ): Promise<VoiceJob> {
    const outcome = await result;
    if (outcome.outcome !== 'created') {
      throw new Error(`expected a job, got ${outcome.outcome}`);
    }
    return outcome.job;
  }

  async function used(store: JobStore, ...ids: string[]): Promise<number[]> {
    return (await store.getCreditBalances(ids)).map(
      (balance) => balance.usedSeconds
    );
  }

  /** Claim the job for one execution, as the worker does, so events apply. */
  async function running(store: JobStore, jobId: string): Promise<void> {
    expect(await store.claim(jobId, 'exec-1')).toBe(true);
  }

  function event(
    jobId: string,
    seq: number,
    type: 'completed' | 'failed',
    extra = {}
  ) {
    return {
      jobId,
      executionName: 'exec-1',
      seq,
      type,
      at: new Date().toISOString(),
      ...(type === 'completed'
        ? { outputFile: `voice_results/${jobId}.wav` }
        : {}),
      ...(type === 'failed' ? { error: 'boom' } : {}),
      ...extra,
    };
  }

  it('reads an unused balance as 0', async () => {
    const store = makeStore();
    await expect(
      store.getCreditBalances(['user:nobody:2026-12-06'])
    ).resolves.toEqual([{ id: 'user:nobody:2026-12-06', usedSeconds: 0 }]);
  });

  it('reserves the estimate from every balance together with the job', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [
        account(`session:${sid}`, 300),
        account('ip:1.1.1.1:d', 300),
      ])
    );

    expect(job.credits).toEqual({ reservedSeconds: 60 });
    expect((await store.get(job.id))?.credits).toEqual({ reservedSeconds: 60 });
    expect(await used(store, `session:${sid}`, 'ip:1.1.1.1:d')).toEqual([
      60, 60,
    ]);
  });

  it('refuses a clone whose estimate exceeds what is left, and creates nothing', async () => {
    const store = makeStore();
    const sid = newSid();
    await created(reserve(store, sid, 250, [account('user:a:d', 300)]));

    const refused = await reserve(store, sid, 60, [account('user:a:d', 300)]);

    expect(refused).toEqual({
      outcome: 'insufficient-credits',
      balances: [{ id: 'user:a:d', usedSeconds: 250 }],
    });
    expect(await store.countWebSessionClones(sid, new Date(0))).toBe(1);
    expect(await used(store, 'user:a:d')).toEqual([250]);
  });

  it('refuses when any one balance is short: a new tab does not reset the IP cap', async () => {
    const store = makeStore();
    const first = newSid();
    await created(
      reserve(store, first, 280, [
        account(`session:${first}`, 300),
        account('ip:2.2.2.2:d', 300),
      ])
    );

    const second = newSid();
    const refused = await reserve(store, second, 30, [
      account(`session:${second}`, 300),
      account('ip:2.2.2.2:d', 300),
    ]);

    expect(refused.outcome).toBe('insufficient-credits');
    expect(await used(store, `session:${second}`, 'ip:2.2.2.2:d')).toEqual([
      0, 280,
    ]);
  });

  it('records but never refuses a balance without an allowance (#117)', async () => {
    const store = makeStore();
    const sid = newSid();
    await created(reserve(store, sid, 5000, [account('user:admin:d')]));
    await created(reserve(store, sid, 5000, [account('user:admin:d')]));
    expect(await used(store, 'user:admin:d')).toEqual([10000]);
  });

  it('cannot overspend when clones are submitted in parallel', async () => {
    const store = makeStore();
    // Six tabs from one IP at once, each asking for a minute of a 5-minute cap.
    const results = await Promise.all(
      Array.from({ length: 6 }, () => {
        const sid = newSid();
        return reserve(store, sid, 60, [
          account(`session:${sid}`, 300),
          account('ip:3.3.3.3:d', 300),
        ]);
      })
    );

    const accepted = results.filter((result) => result.outcome === 'created');
    expect(accepted).toHaveLength(5);
    expect(
      results.filter((result) => result.outcome === 'insufficient-credits')
    ).toHaveLength(1);
    expect(await used(store, 'ip:3.3.3.3:d')).toEqual([300]);
  });

  it('settles a completed clone to its real duration, rounded up', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:b:d', 900)])
    );
    await running(store, job.id);

    const applied = await store.applyEvent(
      event(job.id, 1, 'completed', { durationMs: 42_300 })
    );

    expect(applied.outcome).toBe('applied');
    expect(applied.job?.credits).toEqual({
      reservedSeconds: 60,
      chargedSeconds: 43,
    });
    const stored = await store.get(job.id);
    expect(stored?.credits).toEqual({
      reservedSeconds: 60,
      chargedSeconds: 43,
    });
    expect(stored?.audioDurationMs).toBe(42_300);
    expect(await used(store, 'user:b:d')).toEqual([43]);
  });

  it('charges a clone that ran long more than its estimate', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:c:d', 900)])
    );
    await running(store, job.id);
    await store.applyEvent(
      event(job.id, 1, 'completed', { durationMs: 75_000 })
    );
    expect(await used(store, 'user:c:d')).toEqual([75]);
  });

  it('keeps the reservation for a completed clone with no reported duration', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:d:d', 900)])
    );
    await running(store, job.id);
    await store.applyEvent(event(job.id, 1, 'completed'));
    expect(await used(store, 'user:d:d')).toEqual([60]);
    expect((await store.get(job.id))?.credits?.chargedSeconds).toBe(60);
  });

  it('refunds a failed clone in full, exactly once', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [
        account(`session:${sid}`, 300),
        account('ip:4.4.4.4:d', 300),
      ])
    );
    await running(store, job.id);

    await store.applyEvent(event(job.id, 1, 'failed'));
    // A redelivered event and a later terminal write change nothing.
    await store.applyEvent(event(job.id, 1, 'failed'));
    await store.update(job.id, { status: 'failed', error: 'again' });
    await store.settleTerminalCredits();

    expect(await used(store, `session:${sid}`, 'ip:4.4.4.4:d')).toEqual([0, 0]);
    expect((await store.get(job.id))?.credits).toEqual({
      reservedSeconds: 60,
      chargedSeconds: 0,
    });
  });

  it('refunds a clone the sweep fails for a missed heartbeat', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:e:d', 900)])
    );
    await running(store, job.id);

    const failed = await store.failStaleRunning({
      jobId: job.id,
      heartbeatBefore: new Date(Date.now() + 60_000),
      error: 'Job heartbeat timed out',
    });

    expect(failed).toBe(true);
    expect(await used(store, 'user:e:d')).toEqual([0]);
  });

  it('refunds a queued GPU-only job the sweep fails, and frees its session slot (#186)', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:g:d', 900)])
    );
    expect(await used(store, 'user:g:d')).toEqual([60]);

    expect(
      await store.failQueuedJob({ jobId: job.id, error: 'The GPU could not start this job' })
    ).toBe(true);

    expect(await store.get(job.id)).toMatchObject({
      status: 'failed',
      error: 'The GPU could not start this job',
    });
    expect(await used(store, 'user:g:d')).toEqual([0]);
    expect(await store.countActiveWebSessionJobs(sid)).toBe(0);
    // Only a still-queued job is failed, and only once.
    expect(await store.failQueuedJob({ jobId: job.id, error: 'again' })).toBe(false);
    expect(await used(store, 'user:g:d')).toEqual([0]);
  });

  it('does not fail a job that is no longer queued (#186)', async () => {
    const store = makeStore();
    const job = await created(
      reserve(store, newSid(), 60, [account('user:h:d', 900)])
    );
    await running(store, job.id);

    expect(await store.failQueuedJob({ jobId: job.id, error: 'nope' })).toBe(false);
    expect((await store.get(job.id))?.status).toBe('running');
  });

  it('refunds a clone the sweep fails for a stale part or its hard limit (#132)', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:p:d', 900)])
    );
    await running(store, job.id);

    // `shouldFail` is checked against the record being written: a recovered
    // job is left alone.
    expect(
      await store.failActiveJob!({
        jobId: job.id,
        error: 'Part 1 stopped sending heartbeats',
        shouldFail: () => false,
      })
    ).toBe(false);
    expect(await used(store, 'user:p:d')).toEqual([60]);

    expect(
      await store.failActiveJob!({
        jobId: job.id,
        error: 'Part 1 stopped sending heartbeats',
        shouldFail: (current) => current.id === job.id,
      })
    ).toBe(true);
    // Once failed it is no longer active, so a second sweep does nothing.
    expect(
      await store.failActiveJob!({ jobId: job.id, error: 'again', shouldFail: () => true })
    ).toBe(false);

    expect(await used(store, 'user:p:d')).toEqual([0]);
    const failed = await store.get(job.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: 'Part 1 stopped sending heartbeats',
      credits: { reservedSeconds: 60, chargedSeconds: 0 },
    });
  });

  it('refunds a clone marked failed by a direct update (error handler)', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:f:d', 900)])
    );

    await store.update(job.id, {
      status: 'failed',
      error: 'Submission failed',
    });

    expect(await used(store, 'user:f:d')).toEqual([0]);
    expect((await store.get(job.id))?.credits?.chargedSeconds).toBe(0);
  });

  it('refunds an unfinished clone that is deleted', async () => {
    const store = makeStore();
    const sid = newSid();
    const job = await created(
      reserve(store, sid, 60, [account('user:g:d', 900)])
    );

    expect(await store.delete(job.id)).toBe(true);

    expect(await used(store, 'user:g:d')).toEqual([0]);
    expect(await store.settleTerminalCredits()).toBe(0);
  });

  it('claims a session once: its used minutes move to the account and its clones gain the owner', async () => {
    const store = makeStore();
    const sid = newSid();
    const sessionId = `session:${sid}`;
    const job = await created(
      reserve(store, sid, 60, [
        account(sessionId, 300),
        account('ip:5.5.5.5:d', 300),
      ])
    );
    await running(store, job.id);
    await store.applyEvent(
      event(job.id, 1, 'completed', { durationMs: 50_000 })
    );

    const claim = () =>
      store.claimWebSession({
        webSessionId: sid,
        ownerSub: 'sub-h',
        sessionAccountId: sessionId,
        sessionExpiresAt: EXPIRES,
        ownerAccount: account('user:sub-h:d', 900),
      });

    await expect(claim()).resolves.toEqual({
      outcome: 'claimed',
      jobs: 1,
      transferredSeconds: 50,
      complete: true,
    });
    const owned = await store.get(job.id);
    expect(owned?.ownerSub).toBe('sub-h');
    // DynamoDB keeps `expiresAt` in whole epoch seconds: allow one second.
    expect(
      Math.abs(
        owned!.expiresAt.getTime() -
          owned!.createdAt.getTime() -
          OWNED_VOICE_JOB_TTL_MS
      )
    ).toBeLessThanOrEqual(1000);
    expect(await used(store, 'user:sub-h:d')).toEqual([50]);

    // Repeating it is harmless; another account cannot take the same session.
    await expect(claim()).resolves.toEqual({
      outcome: 'claimed',
      jobs: 0,
      transferredSeconds: 0,
      complete: true,
    });
    expect(await used(store, 'user:sub-h:d')).toEqual([50]);
    await expect(
      store.claimWebSession({
        webSessionId: sid,
        ownerSub: 'sub-other',
        sessionAccountId: sessionId,
        sessionExpiresAt: EXPIRES,
        ownerAccount: account('user:sub-other:d', 900),
      })
    ).resolves.toEqual({ outcome: 'claimed-by-other' });
    // The session keeps what it used, so the anonymous allowance stays spent.
    const [session] = await store.getCreditBalances([sessionId]);
    expect(session).toEqual({
      id: sessionId,
      usedSeconds: 50,
      claimedBy: 'sub-h',
    });
  });

  it('settles a clone still running at claim time against the account', async () => {
    const store = makeStore();
    const sid = newSid();
    const sessionId = `session:${sid}`;
    const job = await created(
      reserve(store, sid, 60, [
        account(sessionId, 300),
        account('ip:6.6.6.6:d', 300),
      ])
    );
    await running(store, job.id);

    await store.claimWebSession({
      webSessionId: sid,
      ownerSub: 'sub-i',
      sessionAccountId: sessionId,
      sessionExpiresAt: EXPIRES,
      ownerAccount: account('user:sub-i:d', 900),
    });
    expect(await used(store, 'user:sub-i:d')).toEqual([60]);

    await store.applyEvent(event(job.id, 1, 'failed'));

    expect(
      await used(store, 'user:sub-i:d', sessionId, 'ip:6.6.6.6:d')
    ).toEqual([0, 60, 0]);
  });

  it('claims a session that never cloned without moving anything', async () => {
    const store = makeStore();
    const sid = newSid();
    await expect(
      store.claimWebSession({
        webSessionId: sid,
        ownerSub: 'sub-j',
        sessionAccountId: `session:${sid}`,
        sessionExpiresAt: EXPIRES,
        ownerAccount: account('user:sub-j:d', 900),
      })
    ).resolves.toEqual({
      outcome: 'claimed',
      jobs: 0,
      transferredSeconds: 0,
      complete: true,
    });
    expect(await used(store, 'user:sub-j:d')).toEqual([0]);
  });

  it('re-points every hold charged to the session, even one the job index has not caught up with', async () => {
    // The clone's job lives under another tab ID, so a claim that looked
    // holds up through the session's jobs (an eventually consistent index
    // in DynamoDB) would miss it, as it misses a clone submitted just now.
    const store = makeStore();
    const sid = newSid();
    const sessionId = `session:${sid}`;
    const unseen = await created(
      reserve(store, newSid(), 60, [
        account(sessionId, 300),
        account('ip:7.7.7.7:d', 300),
      ])
    );
    const seen = await created(
      reserve(store, sid, 30, [
        account(sessionId, 300),
        account('ip:7.7.7.7:d', 300),
      ])
    );
    await running(store, unseen.id);
    await running(store, seen.id);

    await expect(
      store.claimWebSession({
        webSessionId: sid,
        ownerSub: 'sub-k',
        sessionAccountId: sessionId,
        sessionExpiresAt: EXPIRES,
        ownerAccount: account('user:sub-k:d', 900),
      })
    ).resolves.toMatchObject({ outcome: 'claimed', transferredSeconds: 90 });
    expect(await used(store, 'user:sub-k:d', sessionId)).toEqual([90, 90]);

    // Both settle against the account: a failure refunds it, not the session.
    await store.applyEvent(event(unseen.id, 1, 'failed'));
    await store.applyEvent(
      event(seen.id, 1, 'completed', { durationMs: 20_000 })
    );
    expect(
      await used(store, 'user:sub-k:d', sessionId, 'ip:7.7.7.7:d')
    ).toEqual([20, 90, 20]);
  });

  it('refuses a new reservation on a claimed session and names the account', async () => {
    const store = makeStore();
    const sid = newSid();
    const sessionId = `session:${sid}`;
    await store.claimWebSession({
      webSessionId: sid,
      ownerSub: 'sub-l',
      sessionAccountId: sessionId,
      sessionExpiresAt: EXPIRES,
      ownerAccount: account('user:sub-l:d', 900),
    });

    // An anonymous submit authenticated before the login lands after it.
    const late = await reserve(store, sid, 60, [
      account(sessionId, 300),
      account('ip:8.8.8.8:d', 300),
    ]);

    expect(late).toEqual({ outcome: 'session-claimed', claimedBy: 'sub-l' });
    expect(await store.countWebSessionClones(sid, new Date(0))).toBe(0);
    expect(await used(store, sessionId, 'ip:8.8.8.8:d')).toEqual([0, 0]);
  });

  it('never strands seconds on the session when a submit races the claim', async () => {
    for (let round = 0; round < 5; round += 1) {
      const store = makeStore();
      const sid = newSid();
      const sessionId = `session:${sid}`;
      const owner = `user:sub-m${round}:d`;
      const [submitted, claim] = await Promise.all([
        reserve(store, sid, 60, [account(sessionId, 300)]),
        store.claimWebSession({
          webSessionId: sid,
          ownerSub: `sub-m${round}`,
          sessionAccountId: sessionId,
          sessionExpiresAt: EXPIRES,
          ownerAccount: account(owner, 900),
        }),
      ]);
      expect(claim.outcome).toBe('claimed');
      if (submitted.outcome === 'created') {
        // It won: the claim moved its reservation to the account, so its
        // failure refunds the account.
        await store.update(submitted.job.id, {
          status: 'failed',
          error: 'boom',
        });
        expect(claim).toMatchObject({ transferredSeconds: 60 });
        expect(await used(store, owner)).toEqual([0]);
      } else {
        expect(submitted).toEqual({
          outcome: 'session-claimed',
          claimedBy: `sub-m${round}`,
        });
        expect(await used(store, owner, sessionId)).toEqual([0, 0]);
      }
    }
  });

  describe('admin grants and usage (#117)', () => {
    let subCounter = 0;
    const newSub = () => {
      subCounter += 1;
      return `sub-admin-contract-${Date.now()}-${subCounter}`;
    };
    const today = () => new Date().toISOString().slice(0, 10);

    it('raises the allowance with a grant and records it with its note', async () => {
      const store = makeStore();
      const sid = newSid();
      const id = `user:${newSub()}:d`;
      await created(reserve(store, sid, 250, [account(id, 300)]));
      expect((await reserve(store, sid, 60, [account(id, 300)])).outcome).toBe(
        'insufficient-credits'
      );

      const after = await store.grantCredits({
        account: account(id, 300),
        seconds: 60,
        note: 'Demo for the press',
        grantedBy: 'account_root',
        now: new Date('2026-12-06T10:00:00.000Z'),
      });

      expect(after).toEqual({
        id,
        usedSeconds: 250,
        grantedSeconds: 60,
        grants: [
          {
            seconds: 60,
            note: 'Demo for the press',
            grantedBy: 'account_root',
            at: '2026-12-06T10:00:00.000Z',
          },
        ],
      });
      await created(reserve(store, sid, 60, [account(id, 300)]));
      // The grant is spent: the next minute is refused again.
      expect((await reserve(store, sid, 60, [account(id, 300)])).outcome).toBe(
        'insufficient-credits'
      );
      expect(await store.getCreditBalances([id])).toEqual([
        { ...after, usedSeconds: 310 },
      ]);
    });

    it('adds grants up, oldest first, on a balance never used', async () => {
      const store = makeStore();
      const id = `user:${newSub()}:d`;
      await store.grantCredits({
        account: account(id, 900),
        seconds: 120,
        grantedBy: 'account_root',
      });
      const after = await store.grantCredits({
        account: account(id, 900),
        seconds: 30,
        note: 'second',
        grantedBy: 'account_other',
      });
      expect(after.usedSeconds).toBe(0);
      expect(after.grantedSeconds).toBe(150);
      expect(after.grants?.map((grant) => [grant.seconds, grant.note])).toEqual([
        [120, undefined],
        [30, 'second'],
      ]);
    });

    it('adds every settled charge to the day’s usage, split by who used it', async () => {
      const store = makeStore();
      const sub = newSub();
      const [before] = await store.getDailyUsage([today()]);

      const sid = newSid();
      const owned = await created(
        reserve(store, sid, 60, [account(`user:${sub}:d`)], { ownerSub: sub })
      );
      await running(store, owned.id);
      await store.applyEvent(event(owned.id, 1, 'completed', { durationMs: 40_000 }));

      const anonSid = newSid();
      const anonymous = await created(
        reserve(store, anonSid, 60, [account(`session:${anonSid}`, 300)])
      );
      await running(store, anonymous.id);
      await store.applyEvent(
        event(anonymous.id, 1, 'completed', { durationMs: 25_500 })
      );

      // A failed clone is refunded and adds nothing.
      const failed = await created(
        reserve(store, sid, 60, [account(`user:${sub}:d`)], { ownerSub: sub })
      );
      await store.update(failed.id, { status: 'failed', error: 'boom' });

      const [after] = await store.getDailyUsage([today()]);
      expect(after?.day).toBe(today());
      expect((after?.accountSeconds ?? 0) - (before?.accountSeconds ?? 0)).toBe(40);
      expect(
        (after?.anonymousSeconds ?? 0) - (before?.anonymousSeconds ?? 0)
      ).toBe(26);
      expect(after?.users[sub]).toBe(40);
    });

    it('charges an enhancement per second of its input at its rate, and counts it apart (#162)', async () => {
      const store = makeStore();
      const sub = newSub();
      const [before] = await store.getDailyUsage([today()]);

      const job = await created(
        reserve(store, newSid(), 92, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          kind: 'enhance',
          enhancement: {
            mode: 'denoise',
            durationSeconds: 61,
            creditRate: 1.5,
            sampleRate: 48000,
            outputFormat: 'wav',
          },
        })
      );
      await running(store, job.id);
      // The worker reports the input's real length: 60.2 s at 1.5 = 90.3, so 91.
      await store.applyEvent(event(job.id, 1, 'completed', { durationMs: 60_200 }));

      expect((await store.get(job.id))?.credits).toEqual({
        reservedSeconds: 92,
        chargedSeconds: 91,
      });
      expect(await used(store, `user:${sub}:d`)).toEqual([91]);
      const [after] = await store.getDailyUsage([today()]);
      expect((after?.accountSeconds ?? 0) - (before?.accountSeconds ?? 0)).toBe(91);
      expect((after?.enhanceSeconds ?? 0) - (before?.enhanceSeconds ?? 0)).toBe(91);
      expect(after?.users[sub]).toBe(91);
    });

    it('never charges an enhancement more than its quote, whichever path settles it (#162)', async () => {
      const store = makeStore();
      const sub = newSub();
      const enhancement = {
        mode: 'denoise' as const,
        durationSeconds: 61,
        creditRate: 0.25,
        sampleRate: 48000,
        outputFormat: 'wav' as const,
      };
      // Quoted ceil(61 × 0.25) = 16. The worker accepts up to 5% + 1 s more:
      // 64.5 s would be ceil(16.125) = 17, but the charge stops at the quote.
      const viaEvent = await created(
        reserve(store, newSid(), 16, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          kind: 'enhance',
          enhancement,
        })
      );
      await running(store, viaEvent.id);
      await store.applyEvent(event(viaEvent.id, 1, 'completed', { durationMs: 64_500 }));
      expect((await store.get(viaEvent.id))?.credits).toEqual({
        reservedSeconds: 16,
        chargedSeconds: 16,
      });

      const viaUpdate = await created(
        reserve(store, newSid(), 16, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          kind: 'enhance',
          enhancement,
        })
      );
      await store.update(viaUpdate.id, {
        status: 'completed',
        outputFile: 'voice_results/x.wav',
        audioDurationMs: 64_500,
      });
      expect((await store.get(viaUpdate.id))?.credits).toEqual({
        reservedSeconds: 16,
        chargedSeconds: 16,
      });
      expect(await used(store, `user:${sub}:d`)).toEqual([32]);

      // A shorter recording than declared is still charged only what it measured.
      const shorter = await created(
        reserve(store, newSid(), 16, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          kind: 'enhance',
          enhancement,
        })
      );
      await running(store, shorter.id);
      await store.applyEvent(event(shorter.id, 1, 'completed', { durationMs: 40_000 }));
      expect((await store.get(shorter.id))?.credits?.chargedSeconds).toBe(10);
      expect(await used(store, `user:${sub}:d`)).toEqual([42]);
    });

    it('refunds a failed enhancement in full and counts no usage (#162)', async () => {
      const store = makeStore();
      const sub = newSub();
      const [before] = await store.getDailyUsage([today()]);

      const job = await created(
        reserve(store, newSid(), 16, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          kind: 'enhance',
          enhancement: {
            mode: 'denoise',
            durationSeconds: 61,
            creditRate: 0.25,
            sampleRate: 48000,
            outputFormat: 'wav',
          },
        })
      );
      expect(await used(store, `user:${sub}:d`)).toEqual([16]);
      await running(store, job.id);
      await store.applyEvent(
        event(job.id, 1, 'failed', { error: 'RecordingTooLongError: too long' })
      );

      expect((await store.get(job.id))?.credits).toEqual({
        reservedSeconds: 16,
        chargedSeconds: 0,
      });
      expect(await used(store, `user:${sub}:d`)).toEqual([0]);
      const [after] = await store.getDailyUsage([today()]);
      expect((after?.enhanceSeconds ?? 0) - (before?.enhanceSeconds ?? 0)).toBe(0);
      expect(after?.users[sub]).toBeUndefined();
    });

    it('adds sample-cleanup credits on success and refunds them on failure (#163)', async () => {
      const store = makeStore();
      const sub = newSub();
      const sampleCleanup = {
        mode: 'denoise' as const,
        durationSeconds: 8,
        creditRate: 0.25,
        creditSeconds: 2,
      };
      const completed = await created(
        reserve(store, newSid(), 62, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          sampleCleanup,
        })
      );
      await running(store, completed.id);
      await store.applyEvent(
        event(completed.id, 1, 'completed', {
          durationMs: 30_500,
          sampleCleanupDurationMs: 4_000,
        })
      );
      expect((await store.get(completed.id))?.credits).toEqual({
        reservedSeconds: 62,
        chargedSeconds: 32,
      });

      const noMeasuredCleanup = await created(
        reserve(store, newSid(), 62, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          sampleCleanup,
        })
      );
      await running(store, noMeasuredCleanup.id);
      await store.update(noMeasuredCleanup.id, {
        status: 'completed',
        outputFile: 'voice_results/x.wav',
        audioDurationMs: 30_500,
      });
      expect((await store.get(noMeasuredCleanup.id))?.credits).toEqual({
        reservedSeconds: 62,
        chargedSeconds: 33,
      });

      const directMeasured = await created(
        reserve(store, newSid(), 62, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          sampleCleanup,
        })
      );
      await running(store, directMeasured.id);
      await store.update(directMeasured.id, {
        status: 'completed',
        outputFile: 'voice_results/x.wav',
        audioDurationMs: 30_500,
        sampleCleanupDurationMs: 4_000,
      });
      expect((await store.get(directMeasured.id))?.credits).toEqual({
        reservedSeconds: 62,
        chargedSeconds: 32,
      });

      const localWithoutAudioDuration = await created(
        reserve(store, newSid(), 62, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          sampleCleanup,
        })
      );
      await running(store, localWithoutAudioDuration.id);
      await store.update(localWithoutAudioDuration.id, {
        status: 'completed',
        outputFile: 'voice_results/x.wav',
        sampleCleanupDurationMs: 4_000,
      });
      expect((await store.get(localWithoutAudioDuration.id))?.credits).toEqual({
        reservedSeconds: 62,
        chargedSeconds: 61,
      });

      const failed = await created(
        reserve(store, newSid(), 62, [account(`user:${sub}:d`, 900)], {
          ownerSub: sub,
          sampleCleanup,
        })
      );
      await running(store, failed.id);
      await store.applyEvent(event(failed.id, 1, 'failed', { error: 'denoise failed' }));
      expect((await store.get(failed.id))?.credits).toEqual({
        reservedSeconds: 62,
        chargedSeconds: 0,
      });
      expect(await used(store, `user:${sub}:d`)).toEqual([158]);
    });

    it('keeps per-user usage for many users across the hash buckets', async () => {
      const store = makeStore();
      const subs = Array.from({ length: 40 }, () => newSub());
      // Each user's bucket differs; together they cover most buckets.
      expect(new Set(subs.map(usageBucketOf)).size).toBeGreaterThan(8);
      for (const [index, sub] of subs.entries()) {
        const job = await created(
          reserve(store, newSid(), 60, [account(`user:${sub}:d`)], { ownerSub: sub })
        );
        await running(store, job.id);
        await store.applyEvent(
          event(job.id, 1, 'completed', { durationMs: (index + 1) * 1000 })
        );
      }
      const [usage] = await store.getDailyUsage([today()]);
      for (const [index, sub] of subs.entries()) {
        expect(usage?.users[sub]).toBe(index + 1);
      }

      // Account deletion (#116) removes one user's entry and nobody else's.
      await store.deleteUserUsage(subs[0]!, [today(), '1999-01-01']);
      const [after] = await store.getDailyUsage([today()]);
      expect(after?.users[subs[0]!]).toBeUndefined();
      expect(after?.users[subs[1]!]).toBe(2);
      expect(after?.accountSeconds).toBe(usage?.accountSeconds);
      // A day without usage is not created by the deletion.
      await expect(store.getDailyUsage(['1999-01-01'])).resolves.toEqual([
        { day: '1999-01-01', accountSeconds: 0, anonymousSeconds: 0, users: {} },
      ]);
    });

    it(`refuses more than ${MAX_GRANTS_PER_BALANCE} grants on one balance`, async () => {
      const store = makeStore();
      const id = `user:${newSub()}:d`;
      for (let index = 0; index < MAX_GRANTS_PER_BALANCE; index += 1) {
        await store.grantCredits({
          account: account(id, 900),
          seconds: 60,
          grantedBy: 'account_root',
        });
      }
      await expect(
        store.grantCredits({ account: account(id, 900), seconds: 60, grantedBy: 'account_root' })
      ).rejects.toBeInstanceOf(GrantLimitError);
      const [balance] = await store.getCreditBalances([id]);
      expect(balance?.grantedSeconds).toBe(60 * MAX_GRANTS_PER_BALANCE);
      expect(balance?.grants).toHaveLength(MAX_GRANTS_PER_BALANCE);
    });

    it('cancels a queued job, refunding it, but never one already dispatched', async () => {
      const store = makeStore();
      const sub = newSub();
      const id = `user:${sub}:d`;
      const queued = await created(
        reserve(store, newSid(), 60, [account(id, 900)], { ownerSub: sub })
      );
      const dispatched = await created(
        reserve(store, newSid(), 60, [account(id, 900)], { ownerSub: sub })
      );
      expect(
        (
          await store.reserveDispatch({
            jobId: dispatched.id,
            maxConcurrent: 1000,
            leaseUntil: new Date(Date.now() + 60_000),
          })
        ).outcome
      ).toBe('reserved');

      const cancelled = await store.cancelQueuedJob(queued.id, 'disabled');
      expect(cancelled).toMatchObject({
        status: 'failed',
        error: 'disabled',
        credits: { reservedSeconds: 60, chargedSeconds: 0 },
      });
      expect(await store.cancelQueuedJob(dispatched.id, 'disabled')).toBeNull();
      expect(await store.cancelQueuedJob(queued.id, 'again')).toBeNull();
      expect(await store.cancelQueuedJob('f'.repeat(32), 'missing')).toBeNull();

      expect((await store.get(dispatched.id))?.status).toBe('dispatched');
      expect((await store.get(dispatched.id))?.error).toBeUndefined();
      expect((await store.get(queued.id))?.error).toBe('disabled');
      // Only the cancelled clone was refunded.
      expect(await used(store, id)).toEqual([60]);
      await store.releaseDispatch(dispatched.id);
    });

    it('refuses jobs owned by a disabled account until it is enabled', async () => {
      const store = makeStore();
      const sub = newSub();
      const other = newSub();
      await store.setOwnerDisabled(sub, true);
      expect(await store.isOwnerDisabled(sub)).toBe(true);
      expect(await store.isOwnerDisabled(other)).toBe(false);

      const sid = newSid();
      await expect(
        reserve(store, sid, 60, [account(`user:${sub}:d`, 900)], { ownerSub: sub })
      ).resolves.toEqual({ outcome: 'owner-disabled' });
      // Nothing was reserved for the refused clone.
      expect(await used(store, `user:${sub}:d`)).toEqual([0]);
      await created(
        reserve(store, newSid(), 60, [account(`user:${other}:d`, 900)], {
          ownerSub: other,
        })
      );

      await store.setOwnerDisabled(sub, false);
      expect(await store.isOwnerDisabled(sub)).toBe(false);
      await created(
        reserve(store, sid, 60, [account(`user:${sub}:d`, 900)], { ownerSub: sub })
      );
    });

    it('reads a day without usage as zeros', async () => {
      const store = makeStore();
      await expect(store.getDailyUsage(['1999-01-01'])).resolves.toEqual([
        { day: '1999-01-01', accountSeconds: 0, anonymousSeconds: 0, users: {} },
      ]);
    });

    it('lists the newest jobs across every caller first', async () => {
      const store = makeStore();
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const sid = newSid();
        const job = await created(
          store.createWebSessionJob({
            voiceSampleFile: `uploads/${sid}/sample.wav`,
            transcription: 'Hello there',
            webSessionId: sid,
            maxActiveJobs: 50,
            maxClonesPerHour: 50,
            clonesSince: new Date(Date.now() - 60 * 60 * 1000),
            // Distinct, increasing creation times far in the future, so jobs
            // other tests left behind cannot be newer.
            now: new Date(Date.UTC(2099, 0, 1, 0, 0, index)),
          })
        );
        ids.push(job.id);
      }
      const recent = await store.listRecentJobs(2);
      expect(recent.map((job) => job.id)).toEqual([ids[2], ids[1]]);
    });
  });
}
