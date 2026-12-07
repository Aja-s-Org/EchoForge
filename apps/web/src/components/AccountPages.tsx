import {
  type ComponentType,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { ACCOUNT_ERROR } from '../api/accounts';
import { ApiError } from '../api/errors';
import { TurnstileError } from '../api/turnstile';
import { useServices } from '../state/AppContext';
import {
  accountHref,
  navigate,
  takeReturnTo,
  type AccountPage,
} from '../state/useRoute';
import { AlertIcon, CheckIcon } from './icons';

/** Turnstile widget actions; they match the API's ACCOUNT_TURNSTILE_ACTIONS. */
export const TURNSTILE_ACTIONS = {
  signUp: 'sign-up',
  logIn: 'log-in',
  forgotPassword: 'forgot-password',
  resendCode: 'resend-code',
} as const;

export const PASSWORD_HINT =
  'At least 8 characters, with an uppercase letter, a lowercase letter and a number.';

/** Explains a failed account request in the words of the form. */
export function accountError(error: unknown): string {
  if (error instanceof TurnstileError) return error.message;
  if (!(error instanceof ApiError)) {
    return 'Could not reach EchoForge. Check your connection and try again.';
  }
  if (error.status === 403 && /turnstile/i.test(error.message)) {
    return 'The bot check failed. Reload the page and try again.';
  }
  if (error.status === 503) {
    return 'Accounts are unavailable right now. Try again in a few minutes.';
  }
  if (error.status >= 500)
    return 'EchoForge hit a problem. Try again in a moment.';
  return error.message;
}

/**
 * A Turnstile token source for one form. The widget renders inside the form,
 * and stays invisible unless Cloudflare wants the visitor to click.
 */
function useTurnstile(action: string) {
  const { turnstile } = useServices();
  const container = useRef<HTMLDivElement>(null);
  const source = useMemo(
    () => turnstile?.(action, () => container.current ?? document.body),
    [turnstile, action]
  );
  return {
    container,
    token: async (): Promise<string | undefined> =>
      source ? source() : undefined,
  };
}

/** The one-off message the previous page left, e.g. "Email confirmed". */
function useNotice(): string | undefined {
  const { accounts } = useServices();
  const [notice] = useState(() => accounts.peekNotice());
  useEffect(() => accounts.clearNotice(), [accounts]);
  return notice;
}

export function Field({
  label,
  hint,
  ...input
}: { label: string; hint?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="text-input"
        aria-describedby={hint ? hintId : undefined}
        {...input}
      />
      {hint && (
        <p id={hintId} className="field-note subtle">
          {hint}
        </p>
      )}
    </div>
  );
}

export function Status({ error, info }: { error?: string; info?: string }) {
  if (error) {
    return (
      <p className="form-status is-error" role="alert">
        <AlertIcon size={16} />
        <span>{error}</span>
      </p>
    );
  }
  if (info) {
    return (
      <p className="form-status is-info" role="status">
        <CheckIcon size={16} />
        <span>{info}</span>
      </p>
    );
  }
  return null;
}

export function SubmitButton({
  busy,
  children,
}: {
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="submit"
      className="btn btn-primary btn-lg"
      disabled={busy}
      aria-busy={busy}
    >
      {busy && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

function AuthCard({
  title,
  lede,
  children,
  footer,
}: {
  title: string;
  lede?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section className="auth-card panel" aria-labelledby="auth-title">
      <div className="stack-8">
        <h1 id="auth-title" className="section-title">
          {title}
        </h1>
        {lede && <p className="muted">{lede}</p>}
      </div>
      {children}
      {footer && <div className="auth-links small">{footer}</div>}
    </section>
  );
}

/** Runs a form submission with busy and error state. */
export function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (caught) {
      setError(accountError(caught));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

export function SignUpPage() {
  const { accounts } = useServices();
  const turnstile = useTurnstile(TURNSTILE_ACTIONS.signUp);
  const { busy, error, run } = useSubmit();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const delivery = await accounts.signUp({
        email: email.trim(),
        password,
        displayName: displayName.trim() || undefined,
        turnstileToken: await turnstile.token(),
      });
      accounts.pendingEmail = email.trim();
      accounts.setNotice(
        `We sent a 6-digit code to ${delivery.destination ?? email.trim()}. Enter it below.`
      );
      navigate(accountHref('confirm'));
    });
  };

  return (
    <AuthCard
      title="Create an account"
      lede="You can keep cloning without one. An account is where your voices will live."
      footer={
        <>
          Already have an account? <a href={accountHref('log-in')}>Log in</a>
        </>
      }
    >
      <form className="stack-16" onSubmit={submit}>
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Display name (optional)"
          type="text"
          name="name"
          autoComplete="nickname"
          maxLength={64}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          name="password"
          autoComplete="new-password"
          required
          minLength={8}
          hint={PASSWORD_HINT}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div ref={turnstile.container} className="turnstile-slot" />
        <Status error={error} />
        <SubmitButton busy={busy}>Create account</SubmitButton>
      </form>
    </AuthCard>
  );
}

export function ConfirmPage() {
  const { accounts } = useServices();
  const notice = useNotice();
  const turnstile = useTurnstile(TURNSTILE_ACTIONS.resendCode);
  const { busy, error, setError, run } = useSubmit();
  const [email, setEmail] = useState(() => accounts.pendingEmail);
  const [code, setCode] = useState('');
  const [resending, setResending] = useState(false);
  const [info, setInfo] = useState(notice);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    void run(async () => {
      await accounts.confirm(email.trim(), code.trim());
      accounts.pendingEmail = email.trim();
      accounts.setNotice('Email confirmed. Log in to continue.');
      navigate(accountHref('log-in'));
    });
  };

  const resend = async () => {
    if (!email.trim()) {
      setError('Enter your email address first.');
      return;
    }
    setResending(true);
    setError(undefined);
    setInfo(undefined);
    try {
      const delivery = await accounts.resendCode(
        email.trim(),
        await turnstile.token()
      );
      accounts.pendingEmail = email.trim();
      setInfo(`We sent a new code to ${delivery.destination ?? email.trim()}.`);
    } catch (caught) {
      setError(accountError(caught));
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthCard
      title="Confirm your email"
      lede="Enter the 6-digit code we emailed you. It can take a minute to arrive."
      footer={
        <>
          Confirmed already? <a href={accountHref('log-in')}>Log in</a>
        </>
      }
    >
      <form className="stack-16" onSubmit={submit}>
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Code"
          type="text"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
        <div ref={turnstile.container} className="turnstile-slot" />
        <Status error={error} info={info} />
        <div className="row-12 wrap">
          <SubmitButton busy={busy}>Confirm email</SubmitButton>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void resend()}
            disabled={resending}
            aria-busy={resending}
          >
            {resending ? 'Sending…' : 'Send a new code'}
          </button>
        </div>
      </form>
    </AuthCard>
  );
}

export function LogInPage() {
  const { accounts } = useServices();
  const notice = useNotice();
  const turnstile = useTurnstile(TURNSTILE_ACTIONS.logIn);
  const { busy, error, run } = useSubmit();
  const [email, setEmail] = useState(() => accounts.pendingEmail);
  const [password, setPassword] = useState('');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      try {
        await accounts.logIn({
          email: email.trim(),
          password,
          turnstileToken: await turnstile.token(),
        });
      } catch (caught) {
        if (
          caught instanceof ApiError &&
          caught.code === ACCOUNT_ERROR.notConfirmed
        ) {
          accounts.pendingEmail = email.trim();
          accounts.setNotice(caught.message);
          navigate(accountHref('confirm'));
          return;
        }
        if (
          caught instanceof ApiError &&
          caught.code === ACCOUNT_ERROR.resetRequired
        ) {
          accounts.pendingEmail = email.trim();
          accounts.setNotice(caught.message);
          navigate(accountHref('forgot-password'));
          return;
        }
        throw caught;
      }
      accounts.pendingEmail = '';
      // Back to the clone a "clone finished" email linked to (#120).
      navigate(takeReturnTo() ?? '#/');
    });
  };

  return (
    <AuthCard
      title="Log in"
      footer={
        <>
          <a href={accountHref('forgot-password')}>Forgot your password?</a>
          <span>
            New here? <a href={accountHref('sign-up')}>Create an account</a>
          </span>
        </>
      }
    >
      <form className="stack-16" onSubmit={submit}>
        <Status info={notice} />
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          name="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div ref={turnstile.container} className="turnstile-slot" />
        <Status error={error} />
        <SubmitButton busy={busy}>Log in</SubmitButton>
      </form>
    </AuthCard>
  );
}

export function ForgotPasswordPage() {
  const { accounts } = useServices();
  const notice = useNotice();
  const turnstile = useTurnstile(TURNSTILE_ACTIONS.forgotPassword);
  const { busy, error, run } = useSubmit();
  const [step, setStep] = useState<'request' | 'reset'>('request');
  const [email, setEmail] = useState(() => accounts.pendingEmail);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [info, setInfo] = useState(notice);

  const request = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    void run(async () => {
      await accounts.forgotPassword(email.trim(), await turnstile.token());
      accounts.pendingEmail = email.trim();
      // Cognito answers the same for unknown emails, so don't promise more.
      setInfo(`If ${email.trim()} has an account, we sent a code to it.`);
      setStep('reset');
    });
  };

  const reset = (event: FormEvent) => {
    event.preventDefault();
    setInfo(undefined);
    void run(async () => {
      await accounts.resetPassword(email.trim(), code.trim(), password);
      accounts.setNotice('Password changed. Log in with your new password.');
      navigate(accountHref('log-in'));
    });
  };

  return (
    <AuthCard
      title="Reset your password"
      lede={
        step === 'request'
          ? 'We will email you a 6-digit code.'
          : 'Enter the code from the email and choose a new password.'
      }
      footer={
        <>
          Remembered it? <a href={accountHref('log-in')}>Log in</a>
        </>
      }
    >
      {step === 'request' ? (
        <form className="stack-16" onSubmit={request}>
          <Status info={info} />
          <Field
            label="Email"
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <div ref={turnstile.container} className="turnstile-slot" />
          <Status error={error} />
          <SubmitButton busy={busy}>Send code</SubmitButton>
        </form>
      ) : (
        <form className="stack-16" onSubmit={reset}>
          <Status info={info} />
          <Field
            label="Code"
            type="text"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          />
          <Field
            label="New password"
            type="password"
            name="password"
            autoComplete="new-password"
            required
            minLength={8}
            hint={PASSWORD_HINT}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Status error={error} />
          <div className="row-12 wrap">
            <SubmitButton busy={busy}>Change password</SubmitButton>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setInfo(undefined);
                setStep('request');
              }}
            >
              Send a new code
            </button>
          </div>
        </form>
      )}
    </AuthCard>
  );
}

const PAGES: Record<AccountPage, ComponentType> = {
  'sign-up': SignUpPage,
  confirm: ConfirmPage,
  'log-in': LogInPage,
  'forgot-password': ForgotPasswordPage,
};

/** Shows an account page, or a short note when someone is already logged in. */
export function AccountPages({ page }: { page: AccountPage }) {
  const { accounts } = useServices();
  const session = useSyncExternalStore(
    accounts.subscribe,
    accounts.getSnapshot
  );
  if (session && (page === 'sign-up' || page === 'log-in')) {
    return (
      <AuthCard title="You're logged in">
        <p className="muted">
          Logged in as {session.user.email ?? session.user.name}.{' '}
          <a href="#/">Back to cloning</a>
        </p>
      </AuthCard>
    );
  }
  const Page = PAGES[page];
  // key: a fresh form (and Turnstile widget) per page visit.
  return <Page key={page} />;
}
