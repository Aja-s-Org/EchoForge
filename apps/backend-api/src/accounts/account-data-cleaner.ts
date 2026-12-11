import { ConflictException, Injectable } from '@nestjs/common';
import { userAccount } from '../credits/credit-policy.js';
import { DatabaseService } from '../services/database.service.js';
import { DAILY_USAGE_TTL_DAYS, usageDay } from '../jobs/job-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Account data that lives outside Cognito and the jobs table, deleted when a
 * user deletes their account (#116).
 *
 * Credits (#115) keep no history: a signed-in user's only records are one
 * balance per UTC day, `user:<sub>:<day>`, which counts that day's seconds
 * against the daily allowance and expires a few days later through the
 * table's TTL. Deleting today's and yesterday's removes every one still in
 * use (a clone started before midnight settles against the day it started);
 * older ones carry nothing but a count and are already expiring.
 *
 * The admin usage report (#117) also keeps a per-user count of settled
 * seconds for each day; those entries are removed for every day still
 * inside its TTL (one small conditional update per day).
 *
 * Idempotent: AccountDeletionService calls it again when a deletion is
 * retried, and it succeeds when there is nothing left to delete.
 */
@Injectable()
export class AccountDataCleaner {
  constructor(private readonly database: DatabaseService) {}

  async deleteCreditRecords(
    ownerSub: string,
    now: Date = new Date()
  ): Promise<void> {
    const ids = [now, new Date(now.getTime() - DAY_MS)].map(
      (day) => userAccount(ownerSub, day).id
    );
    // The admin usage report's per-user entries (#117): one per day the user
    // cloned, in that day's hash bucket. The day totals keep their seconds,
    // which no longer name anyone. Every day still inside the usage TTL.
    const usageDays = Array.from({ length: DAILY_USAGE_TTL_DAYS + 2 }, (_, index) =>
      usageDay(new Date(now.getTime() - index * DAY_MS))
    );
    await this.database.deleteUserUsage(ownerSub, usageDays);
    const { inUse } = await this.database.deleteCreditBalances(ids);
    if (inUse.length > 0) {
      // Deletion already refuses while a clone runs, so this only happens in
      // the moment a finished clone is settling its minutes.
      throw new ConflictException(
        'A clone is still settling its minutes. Try deleting the account again in a moment.'
      );
    }
  }
}
