/**
 * Cloudflare Turnstile for new web sessions (#62).
 *
 * The API refuses `POST /api/web/session` without a Turnstile token when the
 * deployment requires one. The widget runs in "interaction-only" mode, so it
 * stays hidden unless Cloudflare wants the visitor to click. A token can be
 * used once, so each new session gets a fresh one.
 *
 * With no site key (local development against an API that doesn't require
 * Turnstile), no script is loaded and no token is sent.
 */

/** The bot check couldn't produce a token; the message is shown to the visitor. */
export class TurnstileError extends Error {
  override readonly name = 'TurnstileError';
}

const SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TOKEN_TIMEOUT_MS = 120_000;

export interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export interface TurnstileOptions {
  siteKey: string | undefined;
  /** Loads the Turnstile script; replaced in tests. */
  loadApi?: () => Promise<TurnstileApi>;
  /** Where the widget appears if Cloudflare asks the visitor to interact. */
  container?: () => HTMLElement;
  timeoutMs?: number;
  /**
   * Widget action, checked by the API so a token minted for one form can't
   * be spent on another. Defaults to the web-session widget's action.
   */
  action?: string;
}

/** Makes a token source for one account form (#114); see `createTurnstileTokenSource`. */
export type TurnstileFactory = (
  action: string,
  container: () => HTMLElement
) => (() => Promise<string>) | undefined;

let scriptLoad: Promise<TurnstileApi> | undefined;

function loadTurnstileScript(): Promise<TurnstileApi> {
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    if (window.turnstile) {
      resolve(window.turnstile);
      return;
    }
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () =>
      window.turnstile
        ? resolve(window.turnstile)
        : reject(
            new TurnstileError(
              'The bot check did not load. Reload the page to try again.'
            )
          );
    script.onerror = () =>
      reject(
        new TurnstileError(
          'The bot check could not be loaded. Check your connection or ad blocker, then reload.'
        )
      );
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    scriptLoad = undefined;
    throw error;
  });
  return scriptLoad;
}

function widgetContainer(): HTMLElement {
  let element = document.getElementById('turnstile');
  if (!element) {
    element = document.createElement('div');
    element.id = 'turnstile';
    element.className = 'turnstile';
    document.body.appendChild(element);
  }
  return element;
}

/**
 * Returns the `turnstileToken` callback for `ApiClient`, or undefined when no
 * site key is configured.
 */
export function createTurnstileTokenSource(
  options: TurnstileOptions
): (() => Promise<string>) | undefined {
  const siteKey = options.siteKey?.trim();
  if (!siteKey) return undefined;

  const loadApi = options.loadApi ?? loadTurnstileScript;
  const container = options.container ?? widgetContainer;
  const timeoutMs = options.timeoutMs ?? TOKEN_TIMEOUT_MS;
  const action = options.action ?? 'web-session';

  let widgetId: string | undefined;
  let waiting:
    | { resolve: (token: string) => void; reject: (error: Error) => void }
    | undefined;

  const settle = (outcome: { token: string } | { error: Error }) => {
    const current = waiting;
    waiting = undefined;
    if (!current) return;
    if ('token' in outcome) current.resolve(outcome.token);
    else current.reject(outcome.error);
  };

  return async () => {
    const api = await loadApi();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          settle({
            error: new TurnstileError(
              'The bot check timed out. Reload the page to try again.'
            ),
          }),
        timeoutMs
      );
      waiting = {
        resolve: (token) => {
          clearTimeout(timer);
          resolve(token);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };

      if (widgetId === undefined) {
        widgetId = api.render(container(), {
          sitekey: siteKey,
          action,
          appearance: 'interaction-only',
          execution: 'execute',
          callback: (token: string) => settle({ token }),
          'error-callback': () => {
            settle({
              error: new TurnstileError(
                'The bot check failed. Reload the page to try again.'
              ),
            });
          },
          'expired-callback': () => undefined,
        });
      } else {
        // Tokens are single-use: start a fresh challenge for this session.
        api.reset(widgetId);
      }
      api.execute(widgetId);
    });
  };
}
