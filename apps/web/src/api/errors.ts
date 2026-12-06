/** An HTTP error from the API, with the server's message when it sent one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
    /** Machine-readable reason some routes add, e.g. `UserNotConfirmed`. */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Builds an ApiError from a failed response, reading Nest's `{ message }` body. */
export async function apiErrorFrom(response: Response): Promise<ApiError> {
  let message = '';
  let code: string | undefined;
  try {
    const body = (await response.json()) as { message?: unknown; code?: unknown };
    if (Array.isArray(body.message)) message = body.message.join('; ');
    else if (typeof body.message === 'string') message = body.message;
    if (typeof body.code === 'string') code = body.code;
  } catch {
    // Not JSON: fall back to the status text below.
  }
  const retryAfter = Number(response.headers.get('Retry-After'));
  return new ApiError(
    response.status,
    message || response.statusText || `Request failed (${response.status})`,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    code,
  );
}

/** Shown when the API refuses the login's refresh token (#118). */
export const LOGIN_ENDED_MESSAGE = 'Your login has ended, please log in again.';
/** Shown when the login could not be renewed for network or server reasons. */
export const LOGIN_RENEWAL_FAILED_MESSAGE = "Couldn't reach the server, try again.";

/**
 * The login is over: the refresh token was refused and the browser has
 * forgotten it. Whatever the user was doing as a logged-in user stops here,
 * so nothing (a clone, for example) quietly happens anonymously instead.
 */
export class LoginEndedError extends ApiError {
  constructor() {
    super(401, LOGIN_ENDED_MESSAGE, undefined, 'LoginEnded');
    this.name = 'LoginEndedError';
  }
}

/**
 * The login could not be renewed because the server was unreachable or
 * failed (network error or 5xx). The user stays logged in and can retry.
 */
export class LoginRenewalFailedError extends ApiError {
  constructor(status: number) {
    super(status, LOGIN_RENEWAL_FAILED_MESSAGE, undefined, 'LoginRenewalFailed');
    this.name = 'LoginRenewalFailedError';
  }
}

/** True for the two login-renewal errors, whose messages are shown as they are. */
export function isLoginRenewalError(
  error: unknown,
): error is LoginEndedError | LoginRenewalFailedError {
  return error instanceof LoginEndedError || error instanceof LoginRenewalFailedError;
}
