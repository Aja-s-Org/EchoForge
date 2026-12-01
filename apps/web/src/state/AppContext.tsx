import { createContext, useContext } from 'react';
import type { ApiClient } from '../api/client';
import type { JobStore } from './jobStore';

export interface AppServices {
  api: ApiClient;
  jobs: JobStore;
}

export const AppContext = createContext<AppServices | undefined>(undefined);

export function useServices(): AppServices {
  const services = useContext(AppContext);
  if (!services) throw new Error('useServices must be used inside <AppContext.Provider>');
  return services;
}
