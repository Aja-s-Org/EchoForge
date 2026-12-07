import {
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react';
import type { AccountSession } from '../api/accounts';
import { ApiError } from '../api/errors';
import {
  changeEmail,
  deleteAccount,
  updateProfile,
  verifyEmail,
} from '../api/settings';
import { useServices } from '../state/AppContext';
import { THEMES, ThemeService, type ThemePreference } from '../state/theme';
import { accountHref, navigate } from '../state/useRoute';
import {
  accountError,
  Field,
  Status,
  SubmitButton,
  useSubmit,
} from './AccountPages';
import { AlertIcon } from './icons';

const THEME_LABELS: Record<ThemePreference, string> = {
  system: 'Follow the system',
  light: 'Light',
  dark: 'Dark',
};

function SettingsSection({
  id,
  title,
  lede,
  danger,
  children,
}: {
  id: string;
  title: string;
  lede?: ReactNode;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={`panel settings-section${danger ? ' is-danger' : ''}`}
      aria-labelledby={id}
    >
      <div className="stack-4">
        <h2 id={id} className="settings-title">
          {title}
        </h2>
        {lede && <p className="small muted">{lede}</p>}
      </div>
      {children}
    </section>
  );
}

/** Theme for everyone; saved to the account too when logged in. */
function ThemeSection({ session }: { session?: AccountSession }) {
  const services = useServices();
  const { accounts } = services;
  const [fallback] = useState(() => services.theme ?? new ThemeService());
  const theme = services.theme ?? fallback;
  const preference = useSyncExternalStore(theme.subscribe, theme.getSnapshot);
  const [error, setError] = useState<string>();

  const choose = async (next: ThemePreference) => {
    // Straight away and in this browser, whatever the account call does.
    theme.set(next);
    setError(undefined);
    if (!session) return;
    try {
      // One save at a time, newest choice last, so quick changes cannot
      // leave the account on a different theme than the page.
      await theme.saveToAccount(next, async (value) => {
        await updateProfile(accounts, { theme: value });
        await accounts.reload();
      });
      setError(undefined);
    } catch (caught) {
      setError(
        `Your theme is saved in this browser, but not to your account: ${accountError(caught)}`
      );
    }
  };

  return (
    <SettingsSection
      id="settings-theme"
      title="Theme"
      lede={
        session
          ? 'Saved in this browser and to your account, so it follows you when you log in elsewhere.'
          : 'Saved in this browser. Log in to keep it on other browsers too.'
      }
    >
      <fieldset className="theme-options">
        <legend className="visually-hidden">Theme</legend>
        {THEMES.map((option) => (
          <label key={option} className="theme-option">
            <input
              type="radio"
              name="theme"
              value={option}
              checked={preference === option}
              onChange={() => void choose(option)}
            />
            <span>{THEME_LABELS[option]}</span>
          </label>
        ))}
      </fieldset>
      <Status error={error} />
    </SettingsSection>
  );
}

function NameSection({ session }: { session: AccountSession }) {
  const { accounts } = useServices();
  const { busy, error, run } = useSubmit();
  const [name, setName] = useState(session.user.name ?? '');
  const [info, setInfo] = useState<string>();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    void run(async () => {
      await updateProfile(accounts, { name: name.trim() });
      await accounts.reload();
      setInfo(name.trim() ? 'Display name saved.' : 'Display name removed.');
    });
  };

  return (
    <SettingsSection
      id="settings-name"
      title="Display name"
      lede="Shown in the header instead of your email."
    >
      <form className="stack-16" onSubmit={submit}>
        <Field
          label="Display name"
          type="text"
          name="name"
          autoComplete="nickname"
          maxLength={64}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Status error={error} info={info} />
        <div>
          <SubmitButton busy={busy}>Save name</SubmitButton>
        </div>
      </form>
    </SettingsSection>
  );
}

/**
 * "Email me when long clones finish" (#120). On by default; saved to the
 * account as `custom:notify_long`, so it applies wherever the clone runs.
 */
function NotificationsSection({ session }: { session: AccountSession }) {
  const { accounts } = useServices();
  const saved = session.user.notifyLongClones !== false;
  const [checked, setChecked] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();

  const change = async (next: boolean) => {
    setChecked(next);
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      await updateProfile(accounts, { notifyLongClones: next });
      await accounts.reload();
      setInfo(
        next
          ? 'We’ll email you when a long clone finishes.'
          : 'We won’t email you about finished clones.'
      );
    } catch (caught) {
      setChecked(!next);
      setError(`Your choice was not saved: ${accountError(caught)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      id="settings-notifications"
      title="Emails"
      lede={
        <>
          A long clone can email <strong>{session.user.email}</strong> when it
          finishes or fails, with a link to it in your history. Short clones
          finish while you watch, so they never email.
        </>
      }
    >
      <label className="consent-check">
        <input
          type="checkbox"
          name="notify-long-clones"
          checked={checked}
          disabled={busy}
          aria-busy={busy}
          onChange={(event) => void change(event.target.checked)}
        />
        <span>Email me when long clones finish</span>
      </label>
      <Status error={error} info={info} />
    </SettingsSection>
  );
}

/**
 * The address waiting for its code, per account, kept in the tab's
 * sessionStorage so a reload stays on the code step (#116).
 */
export const PENDING_EMAIL_CHANGE_KEY = 'echoforge.pendingEmailChange';

function readPendingEmail(sub: string): string | undefined {
  try {
    const raw = window.sessionStorage.getItem(PENDING_EMAIL_CHANGE_KEY);
    const value = raw
      ? (JSON.parse(raw) as { sub?: unknown; email?: unknown })
      : {};
    return value.sub === sub && typeof value.email === 'string'
      ? value.email
      : undefined;
  } catch {
    return undefined;
  }
}

function writePendingEmail(sub: string, email: string | undefined): void {
  try {
    if (email) {
      window.sessionStorage.setItem(
        PENDING_EMAIL_CHANGE_KEY,
        JSON.stringify({ sub, email })
      );
    } else {
      window.sessionStorage.removeItem(PENDING_EMAIL_CHANGE_KEY);
    }
  } catch {
    // Storage blocked: the code step lasts for this page view.
  }
}

function EmailSection({ session }: { session: AccountSession }) {
  const { accounts } = useServices();
  const { busy, error, setError, run } = useSubmit();
  const sub = session.user.sub;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPendingState] = useState(() => readPendingEmail(sub));
  const [code, setCode] = useState('');
  const [info, setInfo] = useState<string>();

  const setPending = (next: string | undefined) => {
    writePendingEmail(sub, next);
    setPendingState(next);
  };

  /** Sends a code to `next`; the password is cleared whatever happens. */
  const sendCode = (next: string, resend: boolean) => {
    const currentPassword = password;
    void run(async () => {
      try {
        const delivery = await changeEmail(accounts, next, currentPassword);
        setPending(next);
        setCode('');
        setInfo(
          resend
            ? `We sent a new code to ${delivery.destination ?? next}.`
            : `We sent a 6-digit code to ${delivery.destination ?? next}. Until you enter it, keep logging in with ${session.user.email ?? 'your current email'}.`
        );
      } finally {
        setPassword('');
      }
    });
  };

  const request = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    const next = email.trim();
    if (next.toLowerCase() === session.user.email?.toLowerCase()) {
      setError('That is already your email address.');
      return;
    }
    sendCode(next, false);
  };

  const resend = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    if (pending) sendCode(pending, true);
  };

  const confirm = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    void run(async () => {
      await verifyEmail(accounts, code.trim());
      await accounts.reload();
      setInfo(
        `Email changed. Log in with ${pending ?? 'your new email'} from now on.`
      );
      setPending(undefined);
      setEmail('');
    });
  };

  return (
    <SettingsSection
      id="settings-email"
      title="Email"
      lede={
        <>
          You log in with <strong>{session.user.email}</strong>. A new address
          only takes over once you enter the code we send to it.
        </>
      }
    >
      {pending ? (
        <div className="stack-16">
          <form className="stack-16" onSubmit={confirm}>
            <Field
              label={`Code sent to ${pending}`}
              type="text"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Status error={error} info={info} />
            <div className="row-12 wrap">
              <SubmitButton busy={busy}>Confirm new email</SubmitButton>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setPending(undefined);
                  setPassword('');
                  setInfo(undefined);
                  setError(undefined);
                }}
              >
                Use a different address
              </button>
            </div>
          </form>
          <form
            className="stack-16"
            aria-label="Resend the code"
            onSubmit={resend}
          >
            <Field
              label="Current password, to send a new code"
              type="password"
              name="resend-password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <div>
              <button type="submit" className="btn btn-outline" disabled={busy}>
                Resend code
              </button>
            </div>
          </form>
        </div>
      ) : (
        <form className="stack-16" onSubmit={request}>
          <Field
            label="New email"
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Field
            label="Current password"
            type="password"
            name="current-password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Status error={error} info={info} />
          <div>
            <SubmitButton busy={busy}>Send code</SubmitButton>
          </div>
        </form>
      )}
    </SettingsSection>
  );
}

function deleteError(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return error.message;
  return accountError(error);
}

function DeleteSection() {
  const { accounts, jobs } = useServices();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    const currentPassword = password;
    // Not kept after use, whether or not the deletion works.
    setPassword('');
    setBusy(true);
    setError(undefined);
    try {
      await deleteAccount(accounts, currentPassword);
      accounts.forgetDeleted();
      // The tab's own list would only link to clones that no longer exist.
      jobs.clear();
      writePendingEmail('', undefined);
      accounts.setNotice('Your account was deleted.');
      navigate(accountHref('log-in'));
    } catch (caught) {
      setError(deleteError(caught));
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      id="settings-delete"
      title="Delete account"
      danger
      lede="Permanently deletes your account, your clone history and every audio file it kept. This cannot be undone. You can sign up again with the same email afterwards."
    >
      <form className="stack-16" onSubmit={(event) => void submit(event)}>
        <p className="form-status is-error">
          <AlertIcon size={16} />
          <span>
            There is no way to get a deleted account or its clones back.
          </span>
        </p>
        <Field
          label="Current password, to confirm"
          type="password"
          name="delete-password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Status error={error} />
        <div>
          <button
            type="submit"
            className="btn btn-danger btn-lg"
            disabled={!password || busy}
            aria-busy={busy}
          >
            {busy && <span className="spinner" aria-hidden="true" />}
            Delete my account permanently
          </button>
        </div>
      </form>
    </SettingsSection>
  );
}

/** Settings (#116): the theme for everyone, the account when logged in. */
export function SettingsPage() {
  const { accounts } = useServices();
  const session = useSyncExternalStore(
    accounts.subscribe,
    accounts.getSnapshot
  );

  return (
    <section
      aria-labelledby="settings-heading"
      className="stack-16 settings-page"
    >
      <h1 id="settings-heading" className="section-title">
        Settings
      </h1>
      <ThemeSection session={session} />
      {session ? (
        // Keyed by account so the forms reset when someone else logs in.
        <div key={session.user.sub} className="stack-16">
          <NameSection session={session} />
          <NotificationsSection session={session} />
          <EmailSection session={session} />
          <DeleteSection />
        </div>
      ) : (
        <p className="small muted">
          <a href={accountHref('log-in')}>Log in</a> to change your name, email
          or account.
        </p>
      )}
    </section>
  );
}
