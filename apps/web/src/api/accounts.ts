import { ApiError, apiErrorFrom } from './errors';

type Fetch = typeof fetch;

export interface AccountUser {
  sub: string;
  /** `cognito:username`; the API needs it to refresh the login. */
  username: string;
  email?: string;
  name?: string;
}

/** What the browser keeps of a login. */
export interface AccountSession {
  idToken: string;
  refreshToken: string;
  /** ISO time the ID token expires. */
  expiresAt: string;
  user: AccountUser;
}

interface SessionResponse {
  idToken: string;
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
  private pendingRefresh: Promise<AccountSession | undefined> | undefined;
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
    if (!current) return;
    try {
      await this.post('/auth/log-out', { refreshToken: current.refreshToken });
    } catch {
      // The browser has already forgotten the tokens; revocation is a bonus.
    }
  }

  /**
   * A current ID token for `Authorization: Bearer`, refreshed when it is about
   * to expire. Undefined when nobody is logged in or the login has ended.
   */
  async idToken(now = Date.now()): Promise<string | undefined> {
    const current = this.session;
    if (!current) return undefined;
    if (Date.parse(current.expiresAt) - REFRESH_MARGIN_MS > now)
      return current.idToken;
    return (await this.refresh())?.idToken;
  }

  /**
   * A request as the logged-in user (`Authorization: Bearer <ID token>`), for
   * account routes such as the clone history (#118). Fails with 401 when
   * nobody is logged in.
   */
  async request<T = void>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.idToken();
    if (!token) throw new ApiError(401, 'Log in to continue.');
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    headers.set('Authorization', `Bearer ${token}`);
    const response = await this.fetchImpl(`${this.basePath}${path}`, {
      ...init,
      headers,
    });
    if (!response.ok) throw await apiErrorFrom(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private refresh(): Promise<AccountSession | undefined> {
    this.pendingRefresh ??= this.doRefresh().finally(() => {
      this.pendingRefresh = undefined;
    });
    return this.pendingRefresh;
  }

  private async doRefresh(): Promise<AccountSession | undefined> {
    const current = this.session;
    if (!current) return undefined;
    try {
      const response = await this.post<SessionResponse>('/auth/refresh', {
        refreshToken: current.refreshToken,
        username: current.user.username,
      });
      return this.remember({
        ...response,
        refreshToken: response.refreshToken ?? current.refreshToken,
      });
    } catch (error) {
      // A refused refresh token means the login is over; network trouble
      // does not, so the user stays logged in and can try again.
      if (
        error instanceof ApiError &&
        (error.status === 400 || error.status === 401)
      ) {
        this.forget();
        return undefined;
      }
      throw error;
    }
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
