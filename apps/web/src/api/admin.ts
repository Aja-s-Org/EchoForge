import type { AccountService } from './accounts';
import type { HistoryStatus } from './history';

/**
 * The admin tools (#117). Every call carries the admin's ID token, and the
 * API checks the `admin` group on the server: a normal account gets 403.
 */

export interface AdminUser {
  sub: string;
  email?: string;
  name?: string;
  /** Cognito status, e.g. CONFIRMED or UNCONFIRMED. */
  status: string;
  enabled: boolean;
  createdAt?: string;
}

export interface AdminCreditGrant {
  seconds: number;
  note?: string;
  grantedBy: string;
  at: string;
}

export interface AdminCredits {
  day: string;
  unlimited: boolean;
  usedSeconds: number;
  allowanceSeconds?: number;
  grantedSeconds: number;
  remainingSeconds?: number;
  resetsAt: string;
  grants: AdminCreditGrant[];
}

export interface AdminClone {
  jobId: string;
  status: HistoryStatus | 'dispatched' | 'running';
  backend: 'cpu' | 'gpu';
  scope: 'account' | 'anonymous' | 'service';
  ownerSub?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** `enhance` for an enhancement job (#162). Older APIs leave it out (a clone). */
  kind?: 'clone' | 'enhance';
  enhancement?: { mode: string; durationSeconds: number; creditRate: number; fileName?: string };
  textLength: number;
  parts?: number;
  reservedSeconds?: number;
  chargedSeconds?: number;
  audioDurationMs?: number;
  estimatedTime?: number;
  error?: string;
  /** The voice-consent record (#119); absent on admin and API-key clones. */
  voiceConsent?: {
    version: string;
    acceptedAt: string;
    ownerSub?: string;
    webSessionId?: string;
    /** Salted SHA-256 (HMAC) of the client IP; the IP itself is never stored. */
    ipHash?: string;
  };
  /**
   * Why the clone needed no consent. With neither this nor `voiceConsent`,
   * the clone was made before consent was recorded.
   */
  voiceConsentExempt?: 'admin' | 'api-key';
}

export interface AdminUserDetail {
  user: AdminUser & { admin: boolean };
  credits?: AdminCredits;
  recentClones: AdminClone[];
}

export interface AdminUsage {
  /** `enhanceSeconds` (#162) is the part of the other two used by enhancements; older APIs leave it out. */
  days: Array<{ day: string; accountSeconds: number; anonymousSeconds: number; enhanceSeconds?: number }>;
  totals: { accountSeconds: number; anonymousSeconds: number; enhanceSeconds?: number };
  topUsers: Array<{ sub: string; email?: string; seconds: number }>;
}

/** The existing admin metrics endpoints share this envelope. */
interface MetricsEnvelope<T> {
  status: 'success';
  metrics: T;
  timestamp: string;
}

/** `GET /voice/admin/queue-stats`. */
export interface QueueStats {
  totalJobs: number;
  queuedJobs: number;
  runningJobs: number;
  completedJobs: number;
  failedJobs: number;
}

/** `metrics.current` of `GET /voice/admin/metrics`, over the stored jobs. */
export interface CurrentMetrics {
  totalJobs: number;
  activeJobs: number;
  completedJobs: number;
  failedJobs: number;
  gpuFallbackJobs: number;
  averageProcessingTimeMs: number;
  p95ProcessingTimeMs: number;
  successRate: number;
  estimatedStorageUsageMB: number;
}

export interface AlertCondition {
  condition: string;
  currentValue: number;
  threshold: number;
  severity: 'warning' | 'critical';
  triggered: boolean;
}

export interface SystemSnapshot {
  queue: QueueStats;
  metrics: CurrentMetrics;
  alerts: AlertCondition[];
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const userPath = (sub: string) => `/voice/admin/users/${encodeURIComponent(sub)}`;

export async function searchUsers(
  accounts: AccountService,
  email: string
): Promise<AdminUser[]> {
  const query = new URLSearchParams({ email });
  return (await accounts.request<{ users: AdminUser[] }>(`/voice/admin/users?${query}`)).users;
}

export function fetchUser(accounts: AccountService, sub: string): Promise<AdminUserDetail> {
  return accounts.request<AdminUserDetail>(userPath(sub));
}

export function disableUser(
  accounts: AccountService,
  sub: string
): Promise<{ user: AdminUser; cancelledClones: number }> {
  return accounts.request(`${userPath(sub)}/disable`, { method: 'POST' });
}

export function enableUser(accounts: AccountService, sub: string): Promise<{ user: AdminUser }> {
  return accounts.request(`${userPath(sub)}/enable`, { method: 'POST' });
}

export function grantCredits(
  accounts: AccountService,
  sub: string,
  minutes: number,
  note?: string
): Promise<AdminCredits> {
  return accounts.request<AdminCredits>(
    `${userPath(sub)}/credits`,
    json(note ? { minutes, note } : { minutes })
  );
}

export function fetchUsage(accounts: AccountService, days = 30): Promise<AdminUsage> {
  return accounts.request<AdminUsage>(`/voice/admin/usage?days=${days}`);
}

export async function fetchRecentClones(
  accounts: AccountService,
  limit = 50
): Promise<AdminClone[]> {
  return (
    await accounts.request<{ clones: AdminClone[] }>(`/voice/admin/clones?limit=${limit}`)
  ).clones;
}

export function fetchClone(accounts: AccountService, jobId: string): Promise<AdminClone> {
  return accounts.request<AdminClone>(`/voice/admin/clones/${encodeURIComponent(jobId)}`);
}

/**
 * The existing system endpoints (queue stats, metrics and alerts) in one
 * dashboard. They read every stored job, so the page loads them on demand
 * and never polls.
 */
export async function fetchSystem(accounts: AccountService): Promise<SystemSnapshot> {
  const get = <T>(path: string) =>
    accounts.request<MetricsEnvelope<T>>(`/voice/admin/${path}`).then((body) => body.metrics);
  const [queue, metrics, alerts] = await Promise.all([
    get<QueueStats>('queue-stats'),
    get<{ current: CurrentMetrics }>('metrics'),
    get<{ alerts: AlertCondition[] }>('alerts'),
  ]);
  return { queue, metrics: metrics.current, alerts: alerts.alerts ?? [] };
}
