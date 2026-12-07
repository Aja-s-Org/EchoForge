import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService, type AccountUser } from '../api/accounts';
import { ApiClient } from '../api/client';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { Header } from './Header';

const USER: AccountUser = {
  sub: 'sub-1',
  username: 'sub-1',
  email: 'aja@example.com',
  name: 'aja',
};

function setup(user: Partial<AccountUser> | null = {}) {
  if (user) {
    window.localStorage.setItem(
      ACCOUNT_KEY,
      JSON.stringify({
        idToken: 'h.p.s',
        refreshToken: 'refresh-1',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: { ...USER, ...user },
      })
    );
  }
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const accounts = new AccountService({ fetch });
  render(
    <AppContext.Provider
      value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts }}
    >
      <Header fileCount={0} />
      <button type="button">Elsewhere</button>
    </AppContext.Provider>
  );
  return { accounts, user: userEvent.setup() };
}

const nav = () => screen.getByRole('navigation', { name: 'Account' });
const menuButton = () => within(nav()).getByRole('button');
const menu = () => screen.queryByRole('menu');
const itemNames = () =>
  within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((item) => item.textContent);

describe('header account menu (#141)', () => {
  it('ends the header with the capitalised name as a menu button', () => {
    setup();
    const button = menuButton();
    expect(button.textContent).toBe('Aja');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('title')).toBe('Aja · aja@example.com');
    // The name is the right-most (last) control in the header.
    const controls = screen.getByRole('banner').querySelectorAll('a, button');
    expect(controls[controls.length - 1]).toBe(button);
    expect(menu()).toBeNull();
  });

  it('falls back to the email, not capitalised, then to "your account"', () => {
    setup({ name: undefined, email: 'ada@example.com' });
    expect(menuButton().textContent).toBe('ada@example.com');
    expect(menuButton().getAttribute('title')).toBe('ada@example.com');
  });

  it('treats a whitespace-only name as no name', () => {
    setup({ name: '   ', email: 'ada@example.com' });
    expect(menuButton().textContent).toBe('ada@example.com');
    expect(menuButton().getAttribute('title')).toBe('ada@example.com');
  });

  it('puts the full name in the title for a long, truncated name', () => {
    const name = 'ada augusta king, countess of lovelace';
    setup({ name: `  ${name} ` });
    expect(menuButton().textContent).toBe(
      'Ada augusta king, countess of lovelace'
    );
    expect(menuButton().getAttribute('title')).toBe(
      'Ada augusta king, countess of lovelace · aja@example.com'
    );
  });

  it('titles a name without an email with the name alone', () => {
    setup({ email: undefined });
    expect(menuButton().getAttribute('title')).toBe('Aja');
  });

  it('says "your account" without a name or email', () => {
    setup({ name: undefined, email: undefined });
    expect(menuButton().textContent).toBe('your account');
    expect(menuButton().hasAttribute('title')).toBe(false);
  });

  it('opens on click with History, Settings and Log out, and closes on a second click', async () => {
    const { user } = setup();
    await user.click(menuButton());
    expect(menuButton().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menu', { name: 'Aja' })).toBeTruthy();
    expect(itemNames()).toEqual(['History', 'Settings', 'Log out']);
    expect(document.activeElement).toBe(
      screen.getByRole('menuitem', { name: 'History' })
    );

    await user.click(menuButton());
    expect(menu()).toBeNull();
    expect(menuButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('stays closed on a second click when the item blurs with no target (Safari, Firefox on macOS)', async () => {
    const { user } = setup();
    await user.click(menuButton());
    // Those browsers don't focus a clicked button, so the item's blur has a
    // null relatedTarget before the click lands.
    fireEvent.blur(screen.getByRole('menuitem', { name: 'History' }), {
      relatedTarget: null,
    });
    await user.click(menuButton());
    expect(menu()).toBeNull();
    expect(menuButton().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(menuButton());
  });

  it('shows Admin to admins only', async () => {
    const { user } = setup({ admin: true });
    await user.click(menuButton());
    expect(itemNames()).toEqual(['History', 'Settings', 'Admin', 'Log out']);
    expect(
      screen.getByRole('menuitem', { name: 'Admin' }).getAttribute('href')
    ).toBe('#/admin');
  });

  it('closes on Escape and returns focus to the button', async () => {
    const { user } = setup();
    await user.click(menuButton());
    await user.keyboard('{Escape}');
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(menuButton());
  });

  it('closes when clicking outside', async () => {
    const { user } = setup();
    await user.click(menuButton());
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(menu()).toBeNull();
  });

  it('closes when the route changes some other way', async () => {
    const { user } = setup();
    window.location.hash = '#/';
    await user.click(menuButton());
    window.location.hash = '#/settings';
    await waitFor(() => expect(menu()).toBeNull());
    expect(menuButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes when clicking a non-focusable spot outside', async () => {
    const { user } = setup();
    await user.click(menuButton());
    await user.click(screen.getByText(/This tab/));
    expect(menu()).toBeNull();
  });

  it('opens from the keyboard and moves with the arrow, Home and End keys', async () => {
    const { user } = setup({ admin: true });
    menuButton().focus();
    const item = (name: string) => screen.getByRole('menuitem', { name });

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(item('History'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(item('Settings'));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(item('Log out'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(item('History'));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(item('Log out'));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(item('Admin'));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(item('History'));

    await user.keyboard('{Escape}');
    expect(menu()).toBeNull();
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(item('Log out'));
  });

  it.each(['{Enter}', ' '])(
    'opens with %s and focuses the first item',
    async (key) => {
      const { user } = setup();
      menuButton().focus();
      await user.keyboard(key);
      expect(document.activeElement).toBe(
        screen.getByRole('menuitem', { name: 'History' })
      );
    }
  );

  it('closes on Tab', async () => {
    const { user } = setup();
    await user.click(menuButton());
    await user.tab();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Elsewhere' })
    );
  });

  it.each([
    ['History', '#/history'],
    ['Settings', '#/settings'],
  ])('links %s and closes when chosen', async (name, href) => {
    const { user } = setup();
    await user.click(menuButton());
    const link = screen.getByRole('menuitem', { name });
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(href);
    await user.click(link);
    expect(menu()).toBeNull();
    expect(window.location.hash).toBe(href);
    expect(document.activeElement).toBe(menuButton());
  });

  it('chooses an item with Enter', async () => {
    const { user } = setup();
    menuButton().focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(menu()).toBeNull();
    expect(window.location.hash).toBe('#/settings');
  });

  it('logs out: home, the logged-out links, and focus on "Log in"', async () => {
    const { accounts, user } = setup();
    window.location.hash = '#/history';
    // The real logOut, which forgets the session before revoking it.
    const logOut = vi.spyOn(accounts, 'logOut');

    await user.click(menuButton());
    await user.click(screen.getByRole('menuitem', { name: 'Log out' }));
    expect(logOut).toHaveBeenCalledTimes(1);
    expect(accounts.getSnapshot()).toBeUndefined();
    await waitFor(() => expect(window.location.hash).toBe('#/'));
    expect(menu()).toBeNull();
    const logIn = screen.getByRole('link', { name: 'Log in' });
    expect(document.activeElement).toBe(logIn);
  });

  it('logs out from the keyboard and focuses "Log in"', async () => {
    const { user } = setup();
    window.location.hash = '#/history';
    menuButton().focus();
    await user.keyboard('{ArrowUp}{Enter}');
    await waitFor(() => expect(window.location.hash).toBe('#/'));
    expect(document.activeElement).toBe(
      screen.getByRole('link', { name: 'Log in' })
    );
  });

  it('keeps the logged-out links unchanged', () => {
    setup(null);
    const links = within(nav()).getAllByRole('link');
    expect(
      links.map((link) => [link.textContent, link.getAttribute('href')])
    ).toEqual([
      ['Settings', '#/settings'],
      ['Log in', '#/log-in'],
      ['Sign up', '#/sign-up'],
    ]);
    expect(within(nav()).queryByRole('button')).toBeNull();
  });
});
