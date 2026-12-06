import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AccountClaims } from '../auth/cognito-token-verifier';
import {
  isTerminalStatus,
  OWNER_JOBS_MAX_LIMIT,
  OwnerHistoryUnsupportedError,
  VoiceJob,
} from '../jobs/job-store';
import { DatabaseService } from '../services/database.service';
import { HistoryService } from '../services/history.service';
import { AccountDataCleaner } from './account-data-cleaner';
import { AccountSettingsService } from './account-settings.service';
import { normalizeEmail } from './accounts.service';

/**
 * Permanent account deletion (#116). The order makes a partial failure safe
 * to retry:
 *
 * 1. Check the typed email, and that no clone is still running, before
 *    deleting anything.
 * 2. Delete every owned job: result and part files first, then the record
 *    (HistoryService.delete, the same as deleting one history entry).
 * 3. Delete the credit records (AccountDataCleaner, #115).
 * 4. Delete the Cognito user last.
 *
 * Until step 4 the user can still log in, so if any step fails they simply
 * try again: jobs already deleted are no longer listed, and the credit hook
 * and DeleteUser treat "already gone" as done. Deleting the Cognito user
 * first would leave data behind that nobody could reach to delete.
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
    accessToken: string,
    confirmEmail: string
  ): Promise<void> {
    if (
      !account.email ||
      normalizeEmail(confirmEmail) !== normalizeEmail(account.email)
    ) {
      throw new BadRequestException(
        'The email you typed does not match your account.'
      );
    }

    const jobs = await this.ownedJobs(account.sub);
    if (jobs.some((job) => !isTerminalStatus(job.status))) {
      throw new ConflictException(
        'A clone is still running. Delete your account once it has finished.'
      );
    }

    for (const job of jobs) {
      try {
        await this.history.delete(account.sub, job.id);
      } catch (error) {
        // Deleted meanwhile (another tab, or an earlier attempt): done.
        if (error instanceof NotFoundException) continue;
        throw error;
      }
    }

    await this.cleaner.deleteCreditRecords(account.sub);
    await this.settings.deleteUser(accessToken);
    this.logger.log(
      `Deleted account ${account.sub} with ${jobs.length} job(s)`
    );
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
      // Stores without the owner index (Firestore) never link jobs to an
      // account, so there is nothing of the user's to delete there.
      if (error instanceof OwnerHistoryUnsupportedError) return [];
      throw error;
    }
    return jobs;
  }
}
