import { ApiError, apiErrorFrom } from './errors';
import type {
  ClaimResult,
  CloneAccepted,
  CloneRequest,
  CreditSummary,
  EnhanceAccepted,
  EnhanceEstimate,
  EnhanceMode,
  EnhanceRequest,
  JobStatusResponse,
  ResultDownload,
  ResultPlayback,
  UploadTicket,
  WebSession,
} from './types';
import {
  clearSession,
  loadSession,
  needsRefresh,
  saveSession,
} from '../state/tabSession';

type Fetch = typeof fetch;

export interface ApiClientOptions {
  /** Base path of the API; the host forwards it to the backend. */
  basePath?: string;
  fetch?: Fetch;
  /** Cloudflare Turnstile token, once #62 turns the check on. */
  turnstileToken?: () => Promise<string | undefined>;
  /**
   * The logged-in user's Cognito ID token, if any (#118). Sent with clones
   * as `X-Account-Token` so they land in the account's history and draw on
   * the account's minutes, and with status, result and credit reads so the
   * owner can download (#115). The tab's web session stays in
   * `Authorization` and keeps its limits.
   */
  accountToken?: () => Promise<string | undefined>;
  /**
   * A new ID token after the API refused `refused` (#118). Fails, rather
   * than returning nothing, when the login can't be renewed, so a logged-in
   * user's clone never goes ahead anonymously.
   */
  refreshAccountToken?: (refused: string) => Promise<string>;
}

/** Header carrying the account's ID token beside the web session (#118). */
export const ACCOUNT_TOKEN_HEADER = 'X-Account-Token';
/** The API's error code when it refuses that token. */
export const ACCOUNT_TOKEN_INVALID = 'AccountTokenInvalid';
/** 402: the clone's estimate is more than the minutes left (#115). */
export const INSUFFICIENT_CREDITS = 'InsufficientCredits';
/** 403: an anonymous visitor asked for a download (#115). */
export const SIGN_UP_TO_DOWNLOAD = 'SignUpToDownload';

/**
 * Talks to the EchoForge API with this tab's web-session token (#58). The
 * token is created on first use, kept in sessionStorage, refreshed shortly
 * before it expires, and refreshed once more if a request comes back 401.
 */
export class ApiClient {
  private readonly basePath: string;
  private readonly fetchImpl: Fetch;
  private readonly turnstileToken?: () => Promise<string | undefined>;
  private readonly accountToken?: () => Promise<string | undefined>;
  private readonly refreshAccountToken?: (refused: string) => Promise<string>;
  private session: WebSession | undefined;
  private pending: Promise<WebSession> | undefined;

  constructor(options: ApiClientOptions = {}) {
    this.basePath = options.basePath ?? '/api';
    this.fetchImpl = options.fetch ?? ((...args) => window.fetch(...args));
    this.turnstileToken = options.turnstileToken;
    this.accountToken = options.accountToken;
    this.refreshAccountToken = options.refreshAccountToken;
    this.session = loadSession();
  }

  requestUpload(fileName: string, contentType: string): Promise<UploadTicket> {
    return this.authed<UploadTicket>('/voice/request-upload', {
      method: 'POST',
      body: JSON.stringify({ fileName, contentType }),
    });
  }

  /**
   * Starts a clone; a logged-in user's clone is saved to their history. If
   * the API refuses the ID token (`AccountTokenInvalid`), the login is
   * refreshed once and the clone retried once. When the login can't be
   * renewed the clone stops with that error instead of going ahead
   * anonymously.
   */
  async clone(request: CloneRequest): Promise<CloneAccepted> {
    // The guard refuses the token before a job exists, so retrying cannot
    // start the clone twice.
    return this.withAccount((headers) =>
      this.authed<CloneAccepted>('/voice/clone', {
        method: 'POST',
        body: JSON.stringify(request),
        ...headers,
      }),
    );
  }

  /**
   * Starts an enhancement (#162). Like a clone, a logged-in user's job is
   * saved to their history and draws on the account's minutes.
   */
  async enhance(request: EnhanceRequest): Promise<EnhanceAccepted> {
    return this.withAccount((headers) =>
      this.authed<EnhanceAccepted>('/voice/enhance', {
        method: 'POST',
        body: JSON.stringify(request),
        ...headers,
      }),
    );
  }

  /** What enhancing a recording this long takes and costs (#162). */
  enhanceEstimate(mode: EnhanceMode, durationSeconds: number): Promise<EnhanceEstimate> {
    const query = new URLSearchParams({ mode, durationSeconds: String(durationSeconds) });
    return this.authed<EnhanceEstimate>(`/voice/enhance/estimate?${query.toString()}`);
  }

  /**
   * A job's status. With the account's token, the API knows whether the
   * result may be downloaded or, for an anonymous visitor, only played (#115).
   */
  jobStatus(jobId: string): Promise<JobStatusResponse> {
    return this.withAccount((headers) =>
      this.authed<JobStatusResponse>(`/voice/jobs/${encodeURIComponent(jobId)}`, headers),
    );
  }

  /** A download link; refused (403 SignUpToDownload) for anonymous visitors. */
  result(jobId: string): Promise<ResultDownload> {
    return this.withAccount((headers) =>
      this.authed<ResultDownload>(`/voice/results/${encodeURIComponent(jobId)}`, headers),
    );
  }

  /** A short-lived link that plays the result in the page (#115). */
  playback(jobId: string): Promise<ResultPlayback> {
    return this.authed<ResultPlayback>(
      `/voice/results/${encodeURIComponent(jobId)}/playback`,
    );
  }

  /** A short-lived link that plays an enhancement's original recording (#162). */
  originalPlayback(jobId: string): Promise<ResultPlayback> {
    return this.authed<ResultPlayback>(
      `/voice/results/${encodeURIComponent(jobId)}/original/playback`,
    );
  }

  /** Minutes of audio left: the account's for today, or this visitor's (#115). */
  credits(): Promise<CreditSummary> {
    return this.withAccount((headers) => this.authed<CreditSummary>('/voice/credits', headers));
  }

  /**
   * After logging in: move this tab's anonymous clones, and the minutes they
   * used, to the account (#115). Nothing to do without a login or a tab
   * session; repeating it is harmless.
   */
  async claimSession(): Promise<ClaimResult | undefined> {
    const idToken = await this.accountToken?.();
    if (!idToken || !this.session) return undefined;
    // A token past its grace period can't prove the tab: renew it first.
    const webSessionToken = await this.token();
    return this.json<ClaimResult>('/voice/history/claim', {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ webSessionToken }),
    });
  }

  /**
   * Sends a request with the logged-in user's ID token, if any. If the API
   * refuses the token (`AccountTokenInvalid`), the login is refreshed once
   * and the request retried once. When the login can't be renewed the
   * request fails with that error instead of going ahead anonymously.
   */
  private async withAccount<T>(send: (init: RequestInit) => Promise<T>): Promise<T> {
    const headersFor = (idToken: string | undefined): RequestInit =>
      idToken ? { headers: { [ACCOUNT_TOKEN_HEADER]: idToken } } : {};
    const idToken = await this.accountToken?.();
    try {
      return await send(headersFor(idToken));
    } catch (error) {
      if (
        !idToken ||
        !this.refreshAccountToken ||
        !(error instanceof ApiError) ||
        error.status !== 401 ||
        error.code !== ACCOUNT_TOKEN_INVALID
      ) {
        throw error;
      }
      return send(headersFor(await this.refreshAccountToken(idToken)));
    }
  }

  /** Sends the sample straight to S3 using the exact form fields the API signed. */
  async upload(ticket: UploadTicket, file: Blob): Promise<void> {
    const form = new FormData();
    for (const [key, value] of Object.entries(ticket.uploadFields)) {
      form.append(key, value);
    }
    form.append('file', file);
    const response = await this.fetchImpl(ticket.uploadUrl, { method: 'POST', body: form });
    if (!response.ok) {
      throw new ApiError(response.status, `The upload to storage failed (${response.status}).`);
    }
  }

  /** Whether this tab has a web session yet (it is opened on first use). */
  hasSession(): boolean {
    return this.session !== undefined;
  }

  /** The current token, creating or refreshing the tab session as needed. */
  async token(): Promise<string> {
    if (this.session && !needsRefresh(this.session)) return this.session.token;
    return (await this.renew()).token;
  }

  private renew(): Promise<WebSession> {
    // One renewal at a time: parallel polls share the same request.
    this.pending ??= this.obtainSession().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async obtainSession(): Promise<WebSession> {
    const current = this.session;
    if (current) {
      try {
        return this.remember(
          await this.json<WebSession>('/web/session/refresh', {
            method: 'POST',
            body: JSON.stringify({ token: current.token }),
          }),
        );
      } catch (error) {
        // A refused refresh (past the grace period or the maximum age) means
        // a new session. Jobs from the old one are no longer readable.
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        this.session = undefined;
        clearSession();
      }
    }
    const turnstileToken = await this.turnstileToken?.();
    // An admin's ID token (#117) lifts the per-IP limit on new sessions; any
    // other login changes nothing. A token that can't be read is left out.
    const idToken = await this.accountToken?.().catch(() => undefined);
    return this.remember(
      await this.json<WebSession>('/web/session', {
        method: 'POST',
        ...(idToken ? { headers: { [ACCOUNT_TOKEN_HEADER]: idToken } } : {}),
        body: JSON.stringify(turnstileToken ? { turnstileToken } : {}),
      }),
    );
  }

  private remember(session: WebSession): WebSession {
    this.session = session;
    saveSession(session);
    return session;
  }

  private async authed<T>(path: string, init: RequestInit = {}): Promise<T> {
    const send = async (token: string) =>
      this.json<T>(path, {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
      });

    const token = await this.token();
    try {
      return await send(token);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
      // The account's ID token was refused, not the web session: renewing the
      // tab session would not help. clone() refreshes the login instead.
      if (error.code === ACCOUNT_TOKEN_INVALID) throw error;
      // The token was rejected early (clock skew, server restart with a new
      // key): renew once and retry.
      if (this.session?.token === token) {
        this.session = { ...this.session, expiresAt: new Date(0).toISOString() };
      }
      return send((await this.renew()).token);
    }
  }

  private async json<T>(path: string, init: RequestInit): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    if (init.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await this.fetchImpl(`${this.basePath}${path}`, { ...init, headers });
    if (!response.ok) throw await apiErrorFrom(response);
    return (await response.json()) as T;
  }
}
