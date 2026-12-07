import {
  ApiError,
  apiErrorFrom,
  LOGIN_ENDED_MESSAGE,
  LoginEndedError,
  LoginRenewalFailedError,
} from './errors';
import { clearReturnTo } from '../state/useRoute';

type Fetch = typeof fetch;

export interface AccountUser {
  sub: string;
  /** `cognito:username`; the API needs it to refresh the login. */
  username: string;
  email?: string;
  name?: string;
  /** Saved theme preference (#116): light, dark or system. */
  theme?: string;
  /**
   * "Email me when long clones finish" (#120). Only `false` means off;
   * logins kept from before #120 have no value, which means on.
   */
  notifyLongClones?: boolean;
  /** In the `admin` Cognito group (#117). Shows the admin tools; the API checks it again. */
  admin?: boolean;
}

/** What the browser keeps of a login. */
export interface AccountSession {
  idToken: string;
  /**
   * Sent only to the settings routes (#116). Logins kept from before #116
   * have none; the next refresh adds it.
   */
  accessToken?: string;
  refreshToken: string;
  /** ISO time the ID token expires. */
  expiresAt: string;
  user: AccountUser;
}

interface SessionResponse {
  idToken: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt: string;
  user: AccountUser;
}

export interface CodeDelivery {
  /** Masked address the code went to, e.g. `a***@e***`. */
  destination?: string;
}

export const ACCOUNT_KEY = 'echoforge.account';
export const PENDING_EMAIL_KEY = 'echoforge.pendingEmail';
/** Refresh this long before expiry so a request never goes out on a dying token. */
const REFRESH_MARGIN_MS = 60_000;

export const ACCOUNT_ERROR = {
  notConfirmed: 'UserNotConfirmed',
  resetRequired: 'PasswordResetRequired',
} as const;

function isSession(value: unknown): value is AccountSession {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<AccountSession>;
  return (
    typeof s.idToken === 'string' &&
    typeof s.refreshToken === 'string' &&
    typeof s.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(s.expiresAt)) &&
    typeof s.user?.sub === 'string' &&
    typeof s.user.username === 'string'
  );
}

/**
 * Email-and-password accounts (#114). Every call goes to the EchoForge API,
 * which checks Turnstile and talks to Cognito; the browser never sees Cognito.
 *
 * Unlike the per-tab web session, a login is kept in localStorage so it lasts
 * across tabs and reloads until the user logs out or the refresh token
 * expires (3 days by default, `cognito_refresh_token_validity_days`). The
 * ID token lasts 15 minutes by default and is refreshed a minute before it
 * expires. Anonymous web sessions are unaffected by logging in or out.
 */
export class AccountService {
  private readonly basePath: string;
  private readonly fetchImpl: Fetch;
  private session: AccountSession | undefined;
  private readonly listeners = new Set<() => void>();
  private pendingRefresh: Promise<AccountSession> | undefined;
  /** One-off message for the next page, e.g. "Email confirmed". */
  private notice: string | undefined;

  constructor(options: { basePath?: string; fetch?: Fetch } = {}) {
    this.basePath = options.basePath ?? '/api';
    this.fetchImpl = options.fetch ?? ((...args) => window.fetch(...args));
    this.session = readStored();
    window.addEventListener('storage', this.onStorage);
  }

  /** Stops following other tabs (tests; the app keeps one service for its life). */
  dispose(): void {
    window.removeEventListener('storage', this.onStorage);
  }

  /**
   * Another tab logged in, refreshed or logged out: adopt its state, so this
   * tab never keeps using a refresh token that was revoked elsewhere.
   * `key === null` means that tab cleared all of localStorage.
   */
  private readonly onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== ACCOUNT_KEY) return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    const next = readStored();
    if (
      next?.idToken === this.session?.idToken &&
      next?.refreshToken === this.session?.refreshToken
    ) {
      return;
    }
    this.session = next;
    this.emit();
  };

  // ----- store -----

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): AccountSession | undefined => this.session;

  /** The email the confirm page should use (set by sign-up and log-in). */
  get pendingEmail(): string {
    try {
      return window.sessionStorage.getItem(PENDING_EMAIL_KEY) ?? '';
    } catch {
      return '';
    }
  }

  set pendingEmail(email: string) {
    try {
      if (email) window.sessionStorage.setItem(PENDING_EMAIL_KEY, email);
      else window.sessionStorage.removeItem(PENDING_EMAIL_KEY);
    } catch {
      // Storage blocked: the confirm page asks for the email again.
    }
  }

  setNotice(message: string): void {
    this.notice = message;
  }

  /** Read without clearing, so React may call it twice; pages clear it once shown. */
  peekNotice(): string | undefined {
    return this.notice;
  }

  clearNotice(): void {
    this.notice = undefined;
  }

  // ----- API calls -----

  signUp(input: {
    email: string;
    password: string;
    displayName?: string;
    turnstileToken?: string;
  }): Promise<CodeDelivery> {
    return this.post<CodeDelivery>('/auth/sign-up', input);
  }

  async confirm(email: string, code: string): Promise<void> {
    await this.post('/auth/confirm', { email, code });
  }

  resendCode(email: string, turnstileToken?: string): Promise<CodeDelivery> {
    return this.post<CodeDelivery>('/auth/resend-code', {
      email,
      turnstileToken,
    });
  }

  async logIn(input: {
    email: string;
    password: string;
    turnstileToken?: string;
  }): Promise<AccountSession> {
    const response = await this.post<SessionResponse>('/auth/log-in', input);
    if (!response.refreshToken) {
      throw new ApiError(502, 'The login did not complete. Try again.');
    }
    return this.remember({ ...response, refreshToken: response.refreshToken });
  }

  forgotPassword(
    email: string,
    turnstileToken?: string
  ): Promise<CodeDelivery> {
    return this.post<CodeDelivery>('/auth/forgot-password', {
      email,
      turnstileToken,
    });
  }

  async resetPassword(
    email: string,
    code: string,
    password: string
  ): Promise<void> {
    await this.post('/auth/reset-password', { email, code, password });
  }

  /** Forgets the login here and revokes the refresh token at Cognito. */
  async logOut(): Promise<void> {
    const current = this.session;
    this.forget();
    // A history link kept for after logging in (#120) belongs to this login.
    clearReturnTo();
    if (!current) return;
    try {
      await this.post('/auth/log-out', { refreshToken: current.refreshToken });
    } catch {
      // The browser has already forgotten the tokens; revocation is a bonus.
    }
  }

  /**
   * A current ID token, refreshed when it is about to expire by this
   * browser's clock. Undefined only when nobody is logged in.
   *
   * Fails with `LoginEndedError` (after logging out locally) when the refresh
   * token is refused, and with `LoginRenewalFailedError` (still logged in)
   * when the server can't be reached. Callers must not carry on anonymously
   * in either case: the user believes they are logged in.
   */
  async idToken(now = Date.now()): Promise<string | undefined> {
    const current = this.session;
    if (!current) return undefined;
    if (Date.parse(current.expiresAt) - REFRESH_MARGIN_MS > now)
      return current.idToken;
    return (await this.refresh()).idToken;
  }

  /**
   * A new ID token after the API refused `refused`, whatever this browser's
   * clock says (#118). If another caller has already replaced that token,
   * the current one is returned without a second refresh. Fails like
   * `idToken`.
   */
  async refreshIdToken(refused: string): Promise<string> {
    const current = this.session;
    if (!current) throw new LoginEndedError();
    if (current.idToken !== refused) return current.idToken;
    return (await this.refresh()).idToken;
  }

  /**
   * A request as the logged-in user (`Authorization: Bearer <ID token>`), for
   * account routes such as the clone history (#118). Fails with 401 when
   * nobody is logged in. If the API refuses the ID token, the login is
   * refreshed once and the request retried once.
   */
  async request<T = void>(
    path: string,
    init: RequestInit = {},
    options: { withAccessToken?: boolean } = {}
  ): Promise<T> {
    const token = await this.idToken();
    if (!token) throw new ApiError(401, 'Log in to continue.');
    let response = await this.send(
      path,
      init,
      token,
      await this.access(options)
    );
    if (response.status === 401) {
      const fresh = await this.refreshIdToken(token);
      response = await this.send(path, init, fresh, await this.access(options));
    }
    if (!response.ok) throw await apiErrorFrom(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  /**
   * The access token for the settings routes (#116), which Cognito needs to
   * change the user. A login kept from before #116 has none until it
   * refreshes.
   */
  private async access(options: {
    withAccessToken?: boolean;
  }): Promise<string | undefined> {
    if (!options.withAccessToken) return undefined;
    const access =
      this.session?.accessToken ?? (await this.refresh()).accessToken;
    if (!access) throw new ApiError(401, 'Log in again to continue.');
    return access;
  }

  private send(
    path: string,
    init: RequestInit,
    token: string,
    accessToken?: string
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    headers.set('Authorization', `Bearer ${token}`);
    if (accessToken) headers.set('X-Account-Access-Token', accessToken);
    return this.fetchImpl(`${this.basePath}${path}`, { ...init, headers });
  }

  /**
   * Fetches fresh tokens now, so the ID token carries a name or email that
   * was just changed in settings (#116).
   */
  async reload(): Promise<AccountSession> {
    return this.refresh();
  }

  /**
   * Forgets the login after the account was deleted (#116). There is nothing
   * left to revoke: deleting the Cognito user ended its refresh tokens.
   */
  forgetDeleted(): void {
    this.forget();
  }

  private refresh(): Promise<AccountSession> {
    this.pendingRefresh ??= this.doRefresh().finally(() => {
      this.pendingRefresh = undefined;
    });
    return this.pendingRefresh;
  }

  private async doRefresh(): Promise<AccountSession> {
    const current = this.session;
    if (!current) throw new LoginEndedError();
    let response: SessionResponse;
    try {
      response = await this.post<SessionResponse>('/auth/refresh', {
        refreshToken: current.refreshToken,
        username: current.user.username,
      });
    } catch (error) {
      // A refused refresh token means the login is over: log out here and
      // tell the user. Network trouble or a server error does not, so the
      // user stays logged in and can try again.
      if (
        error instanceof ApiError &&
        (error.status === 400 || error.status === 401)
      ) {
        this.notice = LOGIN_ENDED_MESSAGE;
        this.forget();
        throw new LoginEndedError();
      }
      throw new LoginRenewalFailedError(
        error instanceof ApiError ? error.status : 0
      );
    }
    return this.remember({
      ...response,
      refreshToken: response.refreshToken ?? current.refreshToken,
    });
  }

  private remember(session: AccountSession): AccountSession {
    this.session = session;
    try {
      window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(session));
    } catch {
      // Storage blocked: the login lasts for this page view.
    }
    this.emit();
    return session;
  }

  private forget(): void {
    this.session = undefined;
    try {
      window.localStorage.removeItem(ACCOUNT_KEY);
    } catch {
      // Nothing to clear.
    }
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private async post<T = void>(path: string, body: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.basePath}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await apiErrorFrom(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

function readStored(): AccountSession | undefined {
  try {
    const raw = window.localStorage.getItem(ACCOUNT_KEY);
    const value: unknown = raw === null ? undefined : JSON.parse(raw);
    return isSession(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
