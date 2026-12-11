import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AccountClaims } from '../auth/cognito-token-verifier.js';
import {
  isTerminalStatus,
  OWNER_JOBS_MAX_LIMIT,
  OwnerHistoryUnsupportedError,
  VoiceJob,
} from '../jobs/job-store.js';
import { DatabaseService } from '../services/database.service.js';
import { HistoryService } from '../services/history.service.js';
import { AccountDataCleaner } from './account-data-cleaner.js';
import { AccountSettingsService } from './account-settings.service.js';

/**
 * How many times deletion lists the owned jobs again after deleting them,
 * to catch clones started in another tab meanwhile.
 */
export const DELETION_MAX_ROUNDS = 5;

/**
 * Permanent account deletion (#116). SettingsController has already checked
 * the current password. The order makes a partial failure safe to retry:
 *
 * 1. Check that no clone is still running before deleting anything.
 * 2. Delete every owned job: result and part files first, then the record
 *    (HistoryService.delete, the same as deleting one history entry).
 * 3. List the owned jobs again, just before deleting the user, and repeat
 *    step 2 for any that a clone started in another tab added meanwhile, for
 *    at most DELETION_MAX_ROUNDS rounds of deleting (then 409, without
 *    deleting the user). A newly found running clone gets the same 409 as in
 *    step 1.
 * 4. Delete the recent credit balances (AccountDataCleaner, #115).
 * 5. Delete the Cognito user last.
 *
 * Until step 5 the user can still log in, so if any step fails they simply
 * try again: jobs already deleted are no longer listed, and the credit hook
 * and DeleteUser treat "already gone" as done. Deleting the Cognito user
 * first would leave data behind that nobody could reach to delete.
 *
 * Remaining window: ID tokens are stateless and stay valid for up to 15
 * minutes after DeleteUser, and the owner index is eventually consistent,
 * so a clone started in that window, or one the index has not shown yet,
 * can still be created for the deleted `sub`. Nobody can list it, and its
 * record expires through the table's 30-day TTL.
 */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly history: HistoryService,
    private readonly cleaner: AccountDataCleaner,
    private readonly settings: AccountSettingsService
  ) {}

  async deleteAccount(
    account: AccountClaims,
    accessToken: string
  ): Promise<void> {
    const done = new Set<string>();
    for (let round = 1; ; round += 1) {
      // The owner index is eventually consistent, so it may still list jobs
      // this request has just deleted; those are skipped, not deleted twice.
      const jobs = (await this.ownedJobs(account.sub)).filter(
        (job) => !done.has(job.id)
      );
      if (jobs.length === 0) break;
      if (jobs.some((job) => !isTerminalStatus(job.status))) {
        throw new ConflictException(
          'A clone is still running. Delete your account once it has finished.'
        );
      }
      if (round > DELETION_MAX_ROUNDS) {
        // Clones keep appearing (another tab): stop before deleting the
        // user, so nothing is orphaned. Trying again finishes the job.
        throw new ConflictException(
          'New clones are still being added. Try again in a moment.'
        );
      }
      for (const job of jobs) {
        await this.deleteJob(account.sub, job.id);
        done.add(job.id);
      }
    }

    await this.cleaner.deleteCreditRecords(account.sub);
    await this.settings.deleteUser(accessToken);
    this.logger.log(`Deleted account ${account.sub} with ${done.size} job(s)`);
  }

  private async deleteJob(ownerSub: string, jobId: string): Promise<void> {
    try {
      await this.history.delete(ownerSub, jobId);
    } catch (error) {
      // Deleted meanwhile (another tab, or an earlier attempt): done.
      if (error instanceof NotFoundException) return;
      throw error;
    }
  }

  /** Every job the account owns, from the owner index, page by page. */
  private async ownedJobs(ownerSub: string): Promise<VoiceJob[]> {
    const jobs: VoiceJob[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await this.database.listOwnerJobs(ownerSub, {
          limit: OWNER_JOBS_MAX_LIMIT,
          cursor,
        });
        jobs.push(...page.jobs);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      // Stores without the owner index never link jobs to an account, so
      // there is nothing of the user's to delete there.
      if (error instanceof OwnerHistoryUnsupportedError) return [];
      throw error;
    }
    return jobs;
  }
}
