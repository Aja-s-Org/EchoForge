import {
  ConflictException,
  Injectable,
  Logger,
  NotImplementedException,
  UnauthorizedException,
} from '@nestjs/common';
import { WebSessionService } from '../auth/web-session.service';
import { getWebSessionRefreshGraceSeconds } from '../config/web-session.config';
import { DatabaseService } from '../services/database.service';
import {
  CreditIdentity,
  CreditSummary,
  creditPlanFor,
  creditsEnabled,
  sessionAccountId,
  summarizeCredits,
  translateCreditsError,
  userAccount,
} from './credit-policy';

export interface ClaimResponse {
  /** Clones moved to the account by this call. */
  claimedJobs: number;
  /** Seconds of audio the session had used, now counted against today. */
  transferredSeconds: number;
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
    // A token just past its expiry still proves the tab, as it does for a refresh.
    const claims = this.webSessions.verifyToken(
      webSessionToken,
      getWebSessionRefreshGraceSeconds()
    );
    if (!claims) {
      throw new UnauthorizedException(
        'The web session token is not valid or has expired'
      );
    }
    let result;
    try {
      result = await this.database.claimWebSession({
        webSessionId: claims.sid,
        ownerSub,
        sessionAccountId: sessionAccountId(claims.sid),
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
    return {
      claimedJobs: result.jobs,
      transferredSeconds: result.transferredSeconds,
    };
  }
}
