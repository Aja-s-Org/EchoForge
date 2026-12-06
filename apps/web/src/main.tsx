import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AccountService } from './api/accounts';
import { ApiClient } from './api/client';
import {
  createTurnstileTokenSource,
  type TurnstileFactory,
} from './api/turnstile';
import { App } from './App';
import { AppContext } from './state/AppContext';
import { JobStore } from './state/jobStore';
import { ThemeService } from './state/theme';
import './styles.css';

const siteKey = import.meta.env['VITE_TURNSTILE_SITE_KEY'] as
  | string
  | undefined;
const turnstileToken = createTurnstileTokenSource({ siteKey });
// The account forms use the same site key; each form gets its own widget and
// action so the API can tell their tokens apart (#114).
const turnstile: TurnstileFactory | undefined = siteKey?.trim()
  ? (action, container) =>
      createTurnstileTokenSource({ siteKey, action, container })
  : undefined;
const accounts = new AccountService();
// Applied before the first render; follows the account's saved theme (#116).
const theme = new ThemeService();
theme.followAccount(accounts);
const services = {
  // A logged-in user's clones carry their ID token so they land in their
  // history (#118); anonymous clones send only the tab's web session.
  api: new ApiClient({
    turnstileToken,
    accountToken: () => accounts.idToken(),
    refreshAccountToken: (refused) => accounts.refreshIdToken(refused),
  }),
  jobs: new JobStore(),
  accounts,
  turnstile,
  theme,
};
const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <StrictMode>
    <AppContext.Provider value={services}>
      <App />
    </AppContext.Provider>
  </StrictMode>
);
