import { Injectable } from '@nestjs/common';

/**
 * Account data that lives outside Cognito and the jobs table, deleted when a
 * user deletes their account (#116).
 *
 * TODO(#115): credit records don't exist yet. Whichever of #115 and #116
 * merges second wires `deleteCreditRecords` to the credit store, so that
 * deleting an account also deletes its balance and ledger. Keep it
 * idempotent: AccountDeletionService calls it again when a deletion is
 * retried, and it must succeed when there is nothing left to delete.
 */
@Injectable()
export class AccountDataCleaner {
  /** Deletes every credit record of `ownerSub`. A no-op until #115 lands. */
  async deleteCreditRecords(ownerSub: string): Promise<void> {
    void ownerSub;
  }
}
