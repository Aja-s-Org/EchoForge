import { expect, it } from 'vitest';
import {
  CreditAccount,
  CreateWebSessionJobResult,
  JobStore,
  OWNED_VOICE_JOB_TTL_MS,
  VoiceJob,
} from './job-store';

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
    extra: { ownerSub?: string } = {}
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
}
