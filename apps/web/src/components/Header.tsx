import { useState, useSyncExternalStore } from 'react';
import { useServices } from '../state/AppContext';
import {
  accountHref,
  ADMIN_HREF,
  HISTORY_HREF,
  navigate,
  SETTINGS_HREF,
} from '../state/useRoute';
import { LogoMark, Wordmark } from './Logo';
import { TabIcon } from './icons';

/** Log in / sign up links, or who is logged in and a log-out button (#114). */
function AccountMenu() {
  const { accounts } = useServices();
  const session = useSyncExternalStore(
    accounts.subscribe,
    accounts.getSnapshot
  );
  const [leaving, setLeaving] = useState(false);

  if (!session) {
    return (
      <nav className="account-menu" aria-label="Account">
        <a href={SETTINGS_HREF} className="btn btn-ghost">
          Settings
        </a>
        <a href={accountHref('log-in')} className="btn btn-ghost">
          Log in
        </a>
        <a href={accountHref('sign-up')} className="btn btn-outline">
          Sign up
        </a>
      </nav>
    );
  }

  const who = session.user.name || session.user.email || 'your account';
  return (
    <nav className="account-menu" aria-label="Account">
      {session.user.admin && (
        <a href={ADMIN_HREF} className="btn btn-ghost">
          Admin
        </a>
      )}
      <a href={HISTORY_HREF} className="btn btn-ghost">
        History
      </a>
      <a
        href={SETTINGS_HREF}
        className="account-name"
        // Starts with the visible name, so voice control still finds it.
        aria-label={`${who}, Settings`}
        title={`${session.user.email ?? ''} · Settings`}
      >
        {who}
      </a>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={leaving}
        onClick={async () => {
          setLeaving(true);
          try {
            await accounts.logOut();
          } finally {
            setLeaving(false);
            navigate('#/');
          }
        }}
      >
        Log out
      </button>
    </nav>
  );
}

export function Header({ fileCount }: { fileCount: number }) {
  const files =
    fileCount === 0
      ? 'no files yet'
      : `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`;
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <a href="#/" className="brand" aria-label="EchoForge home">
          <LogoMark />
          <Wordmark />
        </a>
        <div className="header-tools">
          <div className="tab-pill" title="Files are tracked per browser tab">
            <TabIcon size={16} />
            <span>This tab · {files}</span>
          </div>
          <AccountMenu />
        </div>
      </div>
    </header>
  );
}
