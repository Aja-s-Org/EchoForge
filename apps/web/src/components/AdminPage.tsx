import { useEffect, useState, useSyncExternalStore } from 'react';
import { useServices } from '../state/AppContext';
import { accountHref, navigate } from '../state/useRoute';
import { CloneDetailView, ClonesPanel } from './admin/ClonesPanel';
import { SystemPanel } from './admin/SystemPanel';
import { UsagePanel } from './admin/UsagePanel';
import { UsersPanel } from './admin/UsersPanel';

export { adminError } from './admin/shared';

type Tab = 'users' | 'usage' | 'system' | 'clones';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'users', label: 'Users' },
  { id: 'usage', label: 'Usage' },
  { id: 'system', label: 'System' },
  { id: 'clones', label: 'Clones' },
];

/**
 * Admin tools (#117): users, usage, system metrics and recent clones. Shown
 * only to members of the admin group; the API checks the role on every
 * call, so this page is a convenience, not the protection.
 */
export function AdminPage({ jobId }: { jobId?: string }) {
  const { accounts } = useServices();
  const session = useSyncExternalStore(accounts.subscribe, accounts.getSnapshot);
  const [tab, setTab] = useState<Tab>('users');

  useEffect(() => {
    if (session) return;
    if (!accounts.peekNotice()) accounts.setNotice('Log in to use the admin tools.');
    navigate(accountHref('log-in'));
  }, [accounts, session]);

  if (!session) return null;
  if (!session.user.admin) {
    return (
      <section className="panel empty-state" aria-labelledby="admin-title">
        <h1 id="admin-title" className="empty-title">
          Admins only
        </h1>
        <p className="small muted">
          Your account is not an admin. If it just became one, log out and in again.
        </p>
      </section>
    );
  }
  if (jobId) return <CloneDetailView jobId={jobId} />;

  return (
    <section aria-labelledby="admin-title" className="stack-16 admin-page">
      <h1 id="admin-title" className="section-title">
        Admin
      </h1>
      <div className="segmented" role="tablist" aria-label="Admin tools">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`admin-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-pressed={tab === item.id}
            aria-controls="admin-panel"
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id="admin-panel" role="tabpanel" aria-labelledby={`admin-tab-${tab}`}>
        {tab === 'users' ? (
          <UsersPanel selfSub={session.user.sub} />
        ) : tab === 'usage' ? (
          <UsagePanel />
        ) : tab === 'system' ? (
          <SystemPanel />
        ) : (
          <ClonesPanel />
        )}
      </div>
    </section>
  );
}
