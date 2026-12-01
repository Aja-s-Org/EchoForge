import { useEffect, useState } from 'react';

export type Route = { name: 'home' } | { name: 'job'; jobId: string };

export function parseRoute(hash: string): Route {
  const match = /^#\/jobs\/([a-f0-9]{32})$/.exec(hash);
  return match?.[1] ? { name: 'job', jobId: match[1] } : { name: 'home' };
}

export const jobHref = (jobId: string) => `#/jobs/${jobId}`;

/** Hash routing: the static host serves one page and no server routes are needed. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
