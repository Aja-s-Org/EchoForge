import {
  ConflictException,
  Injectable,
  Logger,
  NotImplementedException,
  UnauthorizedException,
} from '@nestjs/common';
import { WebSessionService } from '../auth/web-session.service.js';
import { getWebSessionRefreshGraceSeconds } from '../config/web-session.config.js';
import { DatabaseService } from '../services/database.service.js';
import {
  CreditIdentity,
  CreditSummary,
  creditPlanFor,
  creditsEnabled,
  sessionAccountId,
  sessionBalanceExpiresAt,
  summarizeCredits,
  translateCreditsError,
  userAccount,
} from './credit-policy.js';

export interface ClaimResponse {
  /** Clones moved to the account by this call. */
  claimedJobs: number;
  /** Seconds of audio the session had used, now counted against today. */
  transferredSeconds: number;
  /**
   * False when some clones couldn't be moved this time. The credits have
   * moved; claim again shortly to pick up the rest.
   */
  complete: boolean;
}

/**
 * Credit balances and the sign-up claim (#115). Reservations themselves are
 * made by VoiceService in the same store write that creates the job.
 */
@Injectable()
export class CreditsService {
  private readonly logger = new Logger(CreditsService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly webSessions: WebSessionService
  ) {}

  async summary(
    identity: CreditIdentity,
    now = new Date()
  ): Promise<CreditSummary> {
    const plan = creditPlanFor(identity, now);
    if (!plan) return summarizeCredits(null, [], now);
    try {
      const balances = await this.database.getCreditBalances(
        plan.accounts.map((account) => account.id)
      );
      return summarizeCredits(plan, balances, now);
    } catch (error) {
      throw translateCreditsError(error);
    }
  }

  /**
   * Move the anonymous session behind `webSessionToken` to the logged-in
   * account: its clones join the account's history with downloads unlocked,
   * and the minutes it used count against today's allowance. Safe to repeat.
   */
  async claim(
    ownerSub: string,
    webSessionToken: string,
    now = new Date()
  ): Promise<ClaimResponse> {
    if (!creditsEnabled()) {
      throw new NotImplementedException(
        'Credits are not available on this deployment'
      );
    }
    // Accept exactly what a refresh accepts: a token just past its expiry
    // (within the refresh grace), from a session that has not reached its
    // maximum age and whose record is still live (not revoked or expired).
    const graceSeconds = getWebSessionRefreshGraceSeconds();
    const claims = this.webSessions.verifyToken(webSessionToken, graceSeconds);
    if (!claims) {
      throw new UnauthorizedException(
        'The web session token is not valid or has expired'
      );
    }
    if (claims.maxExp <= Math.floor(now.getTime() / 1000)) {
      throw new UnauthorizedException('Web session has reached its maximum age');
    }
    const record = await this.database.getWebSession(claims.sid);
    if (
      !record ||
      record.expiresAt.getTime() < now.getTime() - graceSeconds * 1000
    ) {
      throw new UnauthorizedException('Web session is no longer active');
    }
    let result;
    try {
      result = await this.database.claimWebSession({
        webSessionId: claims.sid,
        ownerSub,
        sessionAccountId: sessionAccountId(claims.sid),
        sessionExpiresAt: sessionBalanceExpiresAt(now),
        ownerAccount: userAccount(ownerSub, now),
      });
    } catch (error) {
      throw translateCreditsError(error);
    }
    if (result.outcome === 'claimed-by-other') {
      throw new ConflictException(
        'These clones already belong to another account'
      );
    }
    if (result.jobs > 0 || result.transferredSeconds > 0) {
      this.logger.log(
        `Claimed web session: ${result.jobs} jobs, ${result.transferredSeconds} s of credits`
      );
    }
    if (!result.complete) {
      this.logger.warn(
        'Claimed web session, but some clones were not moved yet; the client retries'
      );
    }
    return {
      claimedJobs: result.jobs,
      transferredSeconds: result.transferredSeconds,
      complete: result.complete,
    };
  }
}
