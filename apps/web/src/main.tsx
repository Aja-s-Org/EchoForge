import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiClient } from './api/client';
import { createTurnstileTokenSource } from './api/turnstile';
import { App } from './App';
import { AppContext } from './state/AppContext';
import { JobStore } from './state/jobStore';
import './styles.css';

const turnstileToken = createTurnstileTokenSource({
  siteKey: import.meta.env['VITE_TURNSTILE_SITE_KEY'] as string | undefined,
});
const services = {
  api: new ApiClient({ turnstileToken }),
  jobs: new JobStore(),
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
