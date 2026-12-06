import { describe, expect, it, vi } from 'vitest';
import { submitError } from '../components/UploadPanel';
import {
  createTurnstileTokenSource,
  TurnstileError,
  type TurnstileApi,
} from './turnstile';

type Callbacks = {
  callback: (token: string) => void;
  'error-callback': () => void;
};

/** A fake Turnstile that answers each execute() as the test says. */
function fakeTurnstile(answer: (callbacks: Callbacks, call: number) => void) {
  let callbacks: Callbacks | undefined;
  let calls = 0;
  const api: TurnstileApi = {
    render: vi.fn(
      (_container: HTMLElement, options: Record<string, unknown>) => {
        callbacks = options as unknown as Callbacks;
        return 'widget-1';
      }
    ),
    execute: vi.fn(() => {
      calls += 1;
      const current = callbacks!;
      const call = calls;
      queueMicrotask(() => answer(current, call));
    }),
    reset: vi.fn(),
  };
  return api;
}

const container = () => document.createElement('div');

describe('createTurnstileTokenSource', () => {
  it('tags tokens with the form action, defaulting to web-session', async () => {
    const api = fakeTurnstile(({ callback }) => callback('token'));
    for (const action of [undefined, 'log-in']) {
      const token = createTurnstileTokenSource({
        siteKey: 'k',
        loadApi: async () => api,
        container,
        action,
      });
      await token?.();
    }
    const actions = vi
      .mocked(api.render)
      .mock.calls.map(([, options]) => options['action']);
    expect(actions).toEqual(['web-session', 'log-in']);
  });

  it('sends no token without a site key, as in local development', () => {
    expect(createTurnstileTokenSource({ siteKey: undefined })).toBeUndefined();
    expect(createTurnstileTokenSource({ siteKey: '  ' })).toBeUndefined();
  });

  it('renders the widget once and returns its token', async () => {
    const api = fakeTurnstile(({ callback }) => callback('token-1'));
    const token = createTurnstileTokenSource({
      siteKey: 'site-key',
      loadApi: async () => api,
      container,
    })!;

    await expect(token()).resolves.toBe('token-1');
    expect(api.render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        sitekey: 'site-key',
        appearance: 'interaction-only',
        execution: 'execute',
      })
    );
  });

  it('starts a fresh challenge for each new session, since tokens are single-use', async () => {
    const api = fakeTurnstile(({ callback }, call) =>
      callback(`token-${call}`)
    );
    const token = createTurnstileTokenSource({
      siteKey: 'site-key',
      loadApi: async () => api,
      container,
    })!;

    await expect(token()).resolves.toBe('token-1');
    await expect(token()).resolves.toBe('token-2');
    expect(api.render).toHaveBeenCalledTimes(1);
    expect(api.reset).toHaveBeenCalledWith('widget-1');
  });

  it('fails with a message for the visitor when the check fails', async () => {
    const api = fakeTurnstile((callbacks) => callbacks['error-callback']());
    const token = createTurnstileTokenSource({
      siteKey: 'site-key',
      loadApi: async () => api,
      container,
    })!;

    const error = await token().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TurnstileError);
    expect(submitError(error)).toBe(
      'The bot check failed. Reload the page to try again.'
    );
  });

  it('gives up when no answer comes', async () => {
    const api = fakeTurnstile(() => undefined);
    const token = createTurnstileTokenSource({
      siteKey: 'site-key',
      loadApi: async () => api,
      container,
      timeoutMs: 10,
    })!;

    await expect(token()).rejects.toThrow('The bot check timed out');
  });
});
