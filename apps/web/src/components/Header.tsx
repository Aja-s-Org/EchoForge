import {
  type KeyboardEvent,
  type FocusEvent,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { AccountSession } from '../api/accounts';
import { capitalise } from '../lib/format';
import { useServices } from '../state/AppContext';
import {
  accountHref,
  ADMIN_HREF,
  ENHANCE_HREF,
  HISTORY_HREF,
  navigate,
  SETTINGS_HREF,
} from '../state/useRoute';
import { LogoMark, Wordmark } from './Logo';
import { ChevronDownIcon, TabIcon } from './icons';

/** The name shown in the header: the capitalised name, else the email, else a placeholder. */
function displayName(user: AccountSession['user']): string {
  const name = user.name?.trim();
  if (name) return capitalise(name);
  return user.email || 'your account';
}

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  return Array.from(
    menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
  );
}

/** Focuses the menu's first or last item. */
function focusEnd(menu: HTMLElement | null, where: 'first' | 'last') {
  const list = menuItems(menu);
  (where === 'first' ? list[0] : list[list.length - 1])?.focus();
}

/**
 * The logged-in account menu (#141): the capitalised name as a menu button
 * that opens History, Settings, Admin (admins only) and Log out. Follows the
 * WAI-ARIA menu button pattern, built on React state and refs.
 */
function UserMenu({
  session,
  onLogOut,
}: {
  session: AccountSession;
  /** Called just before logging out, while the menu still has focus. */
  onLogOut: () => void;
}) {
  const { accounts } = useServices();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Which item gets focus when the menu opens. */
  const focusOnOpen = useRef<'first' | 'last'>('first');
  const buttonId = useId();
  const menuId = useId();

  const items = () => menuItems(menuRef.current);
  const focusItem = (where: 'first' | 'last') =>
    focusEnd(menuRef.current, where);

  useEffect(() => {
    if (!open) return;
    focusEnd(menuRef.current, focusOnOpen.current);
    // Clicking or tapping anywhere outside closes the menu.
    const onPointerDown = (event: Event) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    // So does a route change made some other way (back button, a link).
    const onHashChange = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [open]);

  const openMenu = (where: 'first' | 'last') => {
    if (open) {
      focusItem(where);
      return;
    }
    focusOnOpen.current = where;
    setOpen(true);
  };

  /** Closes the menu and puts focus back on the name button. */
  const closeToButton = () => {
    buttonRef.current?.focus();
    setOpen(false);
  };

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    // Enter and Space reach onClick as a native button click.
    if (event.key === 'ArrowDown') openMenu('first');
    else if (event.key === 'ArrowUp') openMenu('last');
    else if (event.key === 'Escape' && open) setOpen(false);
    else return;
    event.preventDefault();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) =>
      list[(to + list.length) % list.length]?.focus();
    switch (event.key) {
      case 'ArrowDown':
        move(index + 1);
        break;
      case 'ArrowUp':
        move(index < 0 ? -1 : index - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(-1);
        break;
      case 'Escape':
        closeToButton();
        break;
      case 'Tab':
        // Leave the browser's Tab to move on from the button, past the
        // closed menu.
        closeToButton();
        return;
      default:
        return;
    }
    event.preventDefault();
  };

  // Focus moving to another control outside the button and menu closes it.
  // A null relatedTarget is ignored: Safari and Firefox on macOS don't focus
  // a clicked button, so clicking the name button blurs the item with no
  // target, and closing here would let the click reopen the menu. Clicks
  // outside are covered by the pointerdown listener instead.
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (open && next && !wrapRef.current?.contains(next)) setOpen(false);
  };

  // accounts.logOut() forgets the session before its first await, so this
  // menu unmounts at once; only the navigation waits for the revocation.
  const logOut = async () => {
    onLogOut();
    try {
      await accounts.logOut();
    } finally {
      navigate('#/');
    }
  };

  const who = displayName(session.user);
  // The full name and email, for a name truncated in the button.
  const name = session.user.name?.trim();
  const email = session.user.email || undefined;
  const title = name
    ? [capitalise(name), email].filter(Boolean).join(' · ')
    : email;
  return (
    <div className="user-menu" ref={wrapRef} onBlur={onBlur}>
      <button
        ref={buttonRef}
        id={buttonId}
        type="button"
        className="btn btn-ghost user-menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={title}
        // Keep focus in the open menu on mousedown, so the click toggles it
        // closed rather than a blur closing it first.
        onMouseDown={(event) => {
          if (open) event.preventDefault();
        }}
        onClick={() => (open ? closeToButton() : openMenu('first'))}
        onKeyDown={onButtonKeyDown}
      >
        <span className="account-name">{who}</span>
        <ChevronDownIcon size={16} className="user-menu-chevron" />
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-labelledby={buttonId}
          className="user-menu-list"
          // Clicks on the menu's padding keep focus inside, so it stays open.
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
        >
          <a
            role="menuitem"
            tabIndex={-1}
            href={HISTORY_HREF}
            className="user-menu-item"
            onClick={closeToButton}
          >
            History
          </a>
          <a
            role="menuitem"
            tabIndex={-1}
            href={SETTINGS_HREF}
            className="user-menu-item"
            onClick={closeToButton}
          >
            Settings
          </a>
          {session.user.admin && (
            <a
              role="menuitem"
              tabIndex={-1}
              href={ADMIN_HREF}
              className="user-menu-item"
              onClick={closeToButton}
            >
              Admin
            </a>
          )}
          <button
            role="menuitem"
            tabIndex={-1}
            type="button"
            className="user-menu-item"
            onClick={logOut}
          >
            Log out
          </button>
        </div>
      )}
    </div>
  );
}

/** Log in / sign up links, or the logged-in account menu (#114, #141). */
function AccountMenu() {
  const { accounts } = useServices();
  const session = useSyncExternalStore(
    accounts.subscribe,
    accounts.getSnapshot
  );
  const logInRef = useRef<HTMLAnchorElement>(null);
  /** Set by Log out, so focus lands on "Log in" rather than the page body. */
  const focusLogIn = useRef(false);

  useEffect(() => {
    if (session || !focusLogIn.current) return;
    focusLogIn.current = false;
    logInRef.current?.focus();
  }, [session]);

  if (!session) {
    return (
      <nav className="account-menu" aria-label="Account">
        <a href={SETTINGS_HREF} className="btn btn-ghost">
          Settings
        </a>
        <a
          ref={logInRef}
          href={accountHref('log-in')}
          className="btn btn-ghost"
        >
          Log in
        </a>
        <a href={accountHref('sign-up')} className="btn btn-outline">
          Sign up
        </a>
      </nav>
    );
  }

  return (
    <nav className="account-menu" aria-label="Account">
      <UserMenu
        session={session}
        onLogOut={() => {
          focusLogIn.current = true;
        }}
      />
    </nav>
  );
}

export function Header({
  fileCount,
  tool,
}: {
  fileCount: number;
  /** The tool page open now, marked in the nav: cloning or enhancement (#162). */
  tool?: 'clone' | 'enhance';
}) {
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
        <nav className="tool-nav" aria-label="Tools">
          <a href="#/" className="tool-link" aria-current={tool === 'clone' ? 'page' : undefined}>
            Clone
          </a>
          <a href={ENHANCE_HREF} className="tool-link" aria-current={tool === 'enhance' ? 'page' : undefined}>
            Enhance
          </a>
        </nav>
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
