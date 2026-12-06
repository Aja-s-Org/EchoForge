import { ApiError, apiErrorFrom } from './errors';
import type {
  CloneAccepted,
  CloneRequest,
  JobStatusResponse,
  ResultDownload,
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
   * as `X-Account-Token` so they land in the account's history; the tab's
   * web session stays in `Authorization` and keeps its limits.
   */
  accountToken?: () => Promise<string | undefined>;
  /**
   * A new ID token after the API refused `refused` (#118). Fails, rather
   * than returning nothing, when the login can't be renewed, so a logged-in
   * user's clone never goes ahead anonymously.
   */
  refreshAccountToken?: (refused: string) => Promise<string>;
}

/** Header carrying the account's ID token on POST /voice/clone (#118). */
export const ACCOUNT_TOKEN_HEADER = 'X-Account-Token';
/** The API's error code when it refuses that token. */
export const ACCOUNT_TOKEN_INVALID = 'AccountTokenInvalid';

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
    const send = (idToken: string | undefined) =>
      this.authed<CloneAccepted>('/voice/clone', {
        method: 'POST',
        body: JSON.stringify(request),
        ...(idToken ? { headers: { [ACCOUNT_TOKEN_HEADER]: idToken } } : {}),
      });

    const idToken = await this.accountToken?.();
    try {
      return await send(idToken);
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
      // The guard refuses the token before a job exists, so retrying cannot
      // start the clone twice.
      return send(await this.refreshAccountToken(idToken));
    }
  }

  jobStatus(jobId: string): Promise<JobStatusResponse> {
    return this.authed<JobStatusResponse>(`/voice/jobs/${encodeURIComponent(jobId)}`);
  }

  result(jobId: string): Promise<ResultDownload> {
    return this.authed<ResultDownload>(`/voice/results/${encodeURIComponent(jobId)}`);
  }

  /**
   * Sends the sample straight to storage with the exact headers or form
   * fields the API signed. The API is not involved in the transfer.
   */
  async upload(ticket: UploadTicket, file: Blob): Promise<void> {
    let response: Response;
    if (ticket.method === 'POST') {
      const form = new FormData();
      for (const [key, value] of Object.entries(ticket.uploadFields ?? {})) {
        form.append(key, value);
      }
      form.append('file', file);
      response = await this.fetchImpl(ticket.uploadUrl, { method: 'POST', body: form });
    } else {
      response = await this.fetchImpl(ticket.uploadUrl, {
        method: 'PUT',
        headers: ticket.uploadHeaders ?? {},
        body: file,
      });
    }
    if (!response.ok) {
      throw new ApiError(response.status, `The upload to storage failed (${response.status}).`);
    }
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
    return this.remember(
      await this.json<WebSession>('/web/session', {
        method: 'POST',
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
