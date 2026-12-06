import { describe, expect, it } from 'vitest';
import { HttpStatus, NotImplementedException } from '@nestjs/common';
import { CreditsUnsupportedError } from '../jobs/job-store';
import {
  creditPlanFor,
  creditsEnabled,
  INSUFFICIENT_CREDITS_CODE,
  insufficientCreditsException,
  summarizeCredits,
  translateCreditsError,
  userAccount,
} from './credit-policy';

const NOW = new Date('2026-12-06T13:00:00.000Z');
const SID = 'a'.repeat(32);

describe('credit policy (#115)', () => {
  it('gives API-key clients (no web session) no credits at all', () => {
    expect(
      creditPlanFor({ ownerSub: 'sub-a', clientIp: '1.2.3.4' }, NOW, {})
    ).toBeNull();
    expect(summarizeCredits(null, [], NOW)).toEqual({
      scope: 'service',
      unlimited: true,
    });
  });

  it('gives a signed-in user 15 minutes for the UTC day', () => {
    expect(
      creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-a', clientIp: '1.2.3.4' },
        NOW,
        {}
      )
    ).toEqual({
      scope: 'account',
      accounts: [
        {
          id: 'user:sub-a:2026-12-06',
          allowanceSeconds: 900,
          expiresAt: new Date('2026-12-10T00:00:00.000Z'),
        },
      ],
    });
  });

  it('caps an anonymous visitor by session and by IP for the day, 5 minutes each', () => {
    const plan = creditPlanFor(
      { webSessionId: SID, clientIp: '1.2.3.4' },
      NOW,
      {}
    );
    expect(plan?.scope).toBe('anonymous');
    expect(
      plan?.accounts.map((account) => [account.id, account.allowanceSeconds])
    ).toEqual([
      [`session:${SID}`, 300],
      ['ip:1.2.3.4:2026-12-06', 300],
    ]);
  });

  it('reads the allowances from the environment and can be switched off', () => {
    const env = {
      VOICE_CREDITS_USER_DAILY_MINUTES: '30',
      VOICE_CREDITS_ANONYMOUS_MINUTES: '2',
    };
    expect(userAccount('sub-a', NOW, env).allowanceSeconds).toBe(1800);
    expect(
      creditPlanFor({ webSessionId: SID }, NOW, env)?.accounts[0]
        ?.allowanceSeconds
    ).toBe(120);
    expect(creditsEnabled({})).toBe(true);
    expect(creditsEnabled({ VOICE_CREDITS_ENABLED: 'false' })).toBe(false);
    expect(
      creditPlanFor({ webSessionId: SID }, NOW, {
        VOICE_CREDITS_ENABLED: 'false',
      })
    ).toBeNull();
  });

  describe('summarizeCredits', () => {
    it('reports the balance and the next reset', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-a' },
        NOW,
        {}
      )!;
      expect(
        summarizeCredits(plan, [{ id: 'x', usedSeconds: 125 }], NOW)
      ).toEqual({
        scope: 'account',
        unlimited: false,
        allowanceSeconds: 900,
        usedSeconds: 125,
        remainingSeconds: 775,
        resetsAt: '2026-12-07T00:00:00.000Z',
      });
    });

    it('lets the tighter of session and IP decide for a visitor', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, clientIp: '1.2.3.4' },
        NOW,
        {}
      )!;
      // A fresh tab: the session is unused, but the IP already spent 4 minutes.
      const summary = summarizeCredits(
        plan,
        [
          { id: 'session', usedSeconds: 0 },
          { id: 'ip', usedSeconds: 240 },
        ],
        NOW
      );
      expect(summary.remainingSeconds).toBe(60);
      expect(summary.usedSeconds).toBe(240);
    });

    it('never shows more used than allowed after an overrun', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-a' },
        NOW,
        {}
      )!;
      const summary = summarizeCredits(
        plan,
        [{ id: 'x', usedSeconds: 1000 }],
        NOW
      );
      expect(summary.usedSeconds).toBe(900);
      expect(summary.remainingSeconds).toBe(0);
    });

    it('treats a balance without an allowance as unlimited (#117)', () => {
      const plan = {
        scope: 'account' as const,
        accounts: [{ id: 'user:admin', expiresAt: NOW }],
      };
      expect(
        summarizeCredits(plan, [{ id: 'user:admin', usedSeconds: 50 }], NOW)
      ).toEqual({
        scope: 'account',
        unlimited: true,
        usedSeconds: 50,
        resetsAt: '2026-12-07T00:00:00.000Z',
      });
    });
  });

  describe('admins and grants (#117)', () => {
    it('gives an admin a balance with no allowance: recorded, never refused', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-root', admin: true },
        NOW,
        {}
      );
      expect(plan).toEqual({
        scope: 'account',
        accounts: [
          {
            id: 'user:sub-root:2026-12-06',
            expiresAt: new Date('2026-12-10T00:00:00.000Z'),
          },
        ],
      });
      expect(
        summarizeCredits(plan, [{ id: 'x', usedSeconds: 5000 }], NOW)
      ).toMatchObject({ unlimited: true, usedSeconds: 5000 });
    });

    it('ignores the admin flag without a signed-in user', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, clientIp: '1.2.3.4', admin: true },
        NOW,
        {}
      );
      expect(plan?.scope).toBe('anonymous');
      expect(plan?.accounts.every((a) => a.allowanceSeconds === 300)).toBe(true);
    });

    it('adds granted minutes to the allowance and the remaining balance', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-a' },
        NOW,
        {}
      )!;
      expect(
        summarizeCredits(
          plan,
          [{ id: 'x', usedSeconds: 1000, grantedSeconds: 600 }],
          NOW
        )
      ).toEqual({
        scope: 'account',
        unlimited: false,
        allowanceSeconds: 1500,
        grantedSeconds: 600,
        usedSeconds: 1000,
        remainingSeconds: 500,
        resetsAt: '2026-12-07T00:00:00.000Z',
      });
    });
  });

  describe('insufficientCreditsException', () => {
    it('is a 402 that shows the balance and when it resets', () => {
      const plan = creditPlanFor(
        { webSessionId: SID, ownerSub: 'sub-a' },
        NOW,
        {}
      )!;
      const error = insufficientCreditsException(
        plan,
        [{ id: 'x', usedSeconds: 828 }],
        90,
        NOW
      );
      expect(error.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
      expect(error.getResponse()).toMatchObject({
        code: INSUFFICIENT_CREDITS_CODE,
        estimateSeconds: 90,
        remainingSeconds: 72,
        allowanceSeconds: 900,
        resetsAt: '2026-12-07T00:00:00.000Z',
        message:
          'This clone needs about 1.5 min of audio, but you have 1.2 min left today. ' +
          'Your minutes reset at 00:00 UTC.',
      });
    });

    it('invites an anonymous visitor to sign up', () => {
      const plan = creditPlanFor({ webSessionId: SID }, NOW, {})!;
      const error = insufficientCreditsException(
        plan,
        [{ id: 'x', usedSeconds: 300 }],
        30,
        NOW
      );
      expect((error.getResponse() as { message: string }).message).toContain(
        'Sign up or log in for 15 free minutes a day'
      );
    });
  });

  it('turns the Firestore store’s refusal into 501', () => {
    expect(
      translateCreditsError(new CreditsUnsupportedError('Firestore'))
    ).toBeInstanceOf(NotImplementedException);
    const other = new Error('boom');
    expect(translateCreditsError(other)).toBe(other);
  });
});
