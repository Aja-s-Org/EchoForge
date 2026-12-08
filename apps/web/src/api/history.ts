import type { AccountService } from './accounts';
import type { JobStatus } from './types';

/**
 * Any stored job status: the ones the tab's job list knows, plus the
 * provisioning and legacy states a history entry can also be in.
 */
export type HistoryStatus =
  | JobStatus
  | 'provisioning'
  | 'pending'
  | 'processing'
  | 'starting';

/** One clone in the logged-in user's history (`GET /voice/history`, #118). */
export interface HistoryEntry {
  jobId: string;
  createdAt: string;
  completedAt?: string;
  status: HistoryStatus;
  /** Why a failed clone failed. */
  error?: string;
  /** `enhance` for an enhancement job (#162); missing for a clone. */
  kind?: 'enhance';
  /**
   * An enhancement's mode and the recording's length in seconds (#162), and
   * its file name when the API kept it.
   */
  enhancement?: { mode: string; durationSeconds: number; fileName?: string };
  /** Cleanup applied to a clone's reference sample (#163). */
  sampleCleanup?: { mode: 'denoise'; durationSeconds: number };
  /** Characters cloned; 0 for an enhancement. */
  textLength: number;
  firstLine: string;
  backend: 'cpu' | 'gpu';
  /** Present while the result file exists. */
  downloadUrl?: string;
  downloadExpiresAt?: string;
  /** True once a completed clone's audio is past its 24 hours. */
  audioExpired: boolean;
  /** Only once credits (#115) record a charge. */
  minutesCharged?: number;
  /** The voice-consent attestation accepted for the clone (#119). */
  voiceConsent?: { version: string; acceptedAt: string };
}

export interface HistoryPage {
  entries: HistoryEntry[];
  nextCursor?: string;
}

export const HISTORY_PAGE_SIZE = 20;

export function fetchHistory(
  accounts: AccountService,
  cursor?: string,
  limit = HISTORY_PAGE_SIZE
): Promise<HistoryPage> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  return accounts.request<HistoryPage>(`/voice/history?${query.toString()}`);
}

export function deleteHistoryEntry(
  accounts: AccountService,
  jobId: string
): Promise<void> {
  return accounts.request<void>(
    `/voice/history/${encodeURIComponent(jobId)}`,
    { method: 'DELETE' }
  );
}
