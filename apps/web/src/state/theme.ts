import type { AccountService } from '../api/accounts';

/** Theme preferences (#116); they match the API's ACCOUNT_THEMES. */
export const THEMES = ['system', 'light', 'dark'] as const;
export type ThemePreference = (typeof THEMES)[number];
export const THEME_KEY = 'echoforge.theme';

const THEME_COLORS = { dark: '#0B1114', light: '#F5F8F9' } as const;

export function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' && (THEMES as readonly string[]).includes(value)
  );
}

function darkQuery(): MediaQueryList | undefined {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : undefined;
}

/**
 * The page theme (#116). The preference lives in localStorage, so it works
 * for anonymous visitors and survives reloads; `system` (the default) follows
 * the device and changes with it. The resolved theme is set as
 * `<html data-theme="light|dark">`, which styles.css reads.
 *
 * For a logged-in user the preference is also a Cognito attribute: the
 * settings page saves it there, and `followAccount` applies the saved one
 * whenever a login brings a different value, e.g. logging in on another
 * browser.
 */
export class ThemeService {
  private preference: ThemePreference;
  private readonly listeners = new Set<() => void>();
  private readonly media = darkQuery();
  /** Last theme seen in the account's token, so only changes are applied. */
  private accountTheme: string | undefined;
  /** The newest choice waiting to be saved to the account. */
  private queuedSave: ThemePreference | undefined;
  /** The value most recently sent to the account. */
  private sentTheme: ThemePreference | undefined;
  /** Set while account saves run, one at a time. */
  private saving: Promise<void> | undefined;

  constructor() {
    this.preference = readStored();
    this.media?.addEventListener?.('change', this.onSystemChange);
    this.apply();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ThemePreference => this.preference;

  /** Applies straight away and remembers it in this browser. */
  set(preference: ThemePreference): void {
    this.preference = preference;
    try {
      window.localStorage.setItem(THEME_KEY, preference);
    } catch {
      // Storage blocked: the theme lasts for this page view.
    }
    this.apply();
    for (const listener of this.listeners) listener();
  }

  /** `light` or `dark`: what the page shows now. */
  get resolved(): 'light' | 'dark' {
    if (this.preference !== 'system') return this.preference;
    return this.media && !this.media.matches ? 'light' : 'dark';
  }

  /**
   * Keeps the theme in step with the logged-in account. The login present at
   * start-up is only noted: this browser's own choice wins on reload. A new
   * value afterwards (a log-in, or a refresh after the theme changed in
   * another browser) is applied.
   */
  followAccount(accounts: AccountService): () => void {
    this.accountTheme = accounts.getSnapshot()?.user.theme;
    return accounts.subscribe(() => {
      const theme = accounts.getSnapshot()?.user.theme;
      if (theme === this.accountTheme) return;
      this.accountTheme = theme;
      // While this page saves a theme, a token may still carry an older one;
      // and the value just sent is this page's own choice coming back.
      if (this.saving || theme === this.sentTheme) return;
      if (isThemePreference(theme) && theme !== this.preference) {
        this.set(theme);
      }
    });
  }

  /**
   * Saves a choice to the account with `save`, one request at a time (#116).
   * Choices made while a save is running replace each other, and only the
   * newest is sent next, so quick changes (arrow keys through the options)
   * always leave the account on the last one. Resolves when the account has
   * the newest choice; rejects if that last save failed.
   */
  saveToAccount(
    preference: ThemePreference,
    save: (preference: ThemePreference) => Promise<void>
  ): Promise<void> {
    this.queuedSave = preference;
    this.saving ??= this.runSaves(save).finally(() => {
      this.saving = undefined;
    });
    return this.saving;
  }

  private async runSaves(
    save: (preference: ThemePreference) => Promise<void>
  ): Promise<void> {
    let failure: { error: unknown } | undefined;
    while (this.queuedSave !== undefined) {
      const next = this.queuedSave;
      this.queuedSave = undefined;
      this.sentTheme = next;
      try {
        await save(next);
        failure = undefined;
      } catch (error) {
        failure = { error };
      }
    }
    if (failure) throw failure.error;
  }

  private readonly onSystemChange = (): void => {
    if (this.preference === 'system') this.apply();
  };

  private apply(): void {
    const root = document.documentElement;
    const resolved = this.resolved;
    root.dataset['theme'] = resolved;
    root.style.colorScheme = resolved;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', THEME_COLORS[resolved]);
  }
}

function readStored(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return isThemePreference(value) ? value : 'system';
  } catch {
    return 'system';
  }
}
