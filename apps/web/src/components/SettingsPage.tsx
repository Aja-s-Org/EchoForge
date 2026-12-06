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
      await updateProfile(accounts, { theme: next });
      await accounts.reload();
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

function EmailSection({ session }: { session: AccountSession }) {
  const { accounts } = useServices();
  const { busy, error, setError, run } = useSubmit();
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState<string>();
  const [code, setCode] = useState('');
  const [info, setInfo] = useState<string>();

  const request = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    const next = email.trim();
    if (next.toLowerCase() === session.user.email?.toLowerCase()) {
      setError('That is already your email address.');
      return;
    }
    void run(async () => {
      const delivery = await changeEmail(accounts, next);
      setPending(next);
      setCode('');
      setInfo(
        `We sent a 6-digit code to ${delivery.destination ?? next}. Until you enter it, keep logging in with ${session.user.email ?? 'your current email'}.`
      );
    });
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
                setInfo(undefined);
                setError(undefined);
              }}
            >
              Use a different address
            </button>
          </div>
        </form>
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

function DeleteSection({ session }: { session: AccountSession }) {
  const { accounts } = useServices();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const email = session.user.email ?? '';
  const matches =
    email !== '' && typed.trim().toLowerCase() === email.toLowerCase();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches) return;
    setBusy(true);
    setError(undefined);
    try {
      await deleteAccount(accounts, typed.trim());
      accounts.forgetDeleted();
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
          label={`Type ${email} to confirm`}
          type="email"
          name="confirm-email"
          autoComplete="off"
          required
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        <Status error={error} />
        <div>
          <button
            type="submit"
            className="btn btn-danger btn-lg"
            disabled={!matches || busy}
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
          <EmailSection session={session} />
          <DeleteSection session={session} />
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
