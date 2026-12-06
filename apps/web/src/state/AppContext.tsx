import { createContext, useContext } from 'react';
import type { AccountService } from '../api/accounts';
import type { ApiClient } from '../api/client';
import type { TurnstileFactory } from '../api/turnstile';
import type { JobStore } from './jobStore';
import type { ThemeService } from './theme';

export interface AppServices {
  api: ApiClient;
  jobs: JobStore;
  accounts: AccountService;
  /** Turnstile for the account forms; absent without a site key (local development). */
  turnstile?: TurnstileFactory;
  /** Page theme (#116); the settings page makes its own when absent (tests). */
  theme?: ThemeService;
}

export const AppContext = createContext<AppServices | undefined>(undefined);

export function useServices(): AppServices {
  const services = useContext(AppContext);
  if (!services)
    throw new Error('useServices must be used inside <AppContext.Provider>');
  return services;
}
