import { Injectable, Logger } from '@nestjs/common';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { Jwks } from 'aws-jwt-verify/jwk';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';
import {
  NOTIFY_LONG_ATTRIBUTE,
  notifyLongClonesFrom,
} from '../notifications/notify-recipients.js';

export const ACCOUNT_TOKEN_VERIFIER = Symbol('ACCOUNT_TOKEN_VERIFIER');

/** What the API keeps from a verified Cognito ID token. */
export interface AccountClaims {
  /** Cognito `sub`: the stable account ID. */
  sub: string;
  email?: string;
  name?: string;
  /** `custom:theme` (#116), when the user has saved one. */
  theme?: string;
  /**
   * From `custom:notify_long` (#120): false only when the user turned the
   * long-clone emails off.
   */
  notifyLongClones?: boolean;
  /** `cognito:username`, needed to refresh tokens with a client secret. */
  username: string;
  groups: string[];
}

export interface AccountTokenVerifier {
  /** True once the user pool is configured on this deployment. */
  readonly enabled: boolean;
  /** Returns null for anything that is not a valid ID token from our pool. */
  verify(token: string): Promise<AccountClaims | null>;
}

type IdTokenVerifier = ReturnType<typeof createVerifier>;

function createVerifier(config: CognitoConfig) {
  return CognitoJwtVerifier.create({
    userPoolId: config.userPoolId,
    tokenUse: 'id',
    clientId: config.clientId,
  });
}

/**
 * Verifies Cognito ID tokens against the user pool's JWKS (#114). It checks
 * the RS256 signature, `exp`, the issuer (so a token from another pool is
 * refused), the audience (our app client) and `token_use: id`. The JWKS is
 * fetched once per Lambda instance and cached in memory; there is no session
 * store, so a token stays valid until it expires even after logout.
 */
@Injectable()
export class CognitoIdTokenVerifier implements AccountTokenVerifier {
  private readonly logger = new Logger(CognitoIdTokenVerifier.name);
  private readonly verifier: IdTokenVerifier | undefined;

  constructor(
    config: CognitoConfig | undefined = getCognitoConfig(),
    jwks?: Jwks
  ) {
    if (!config) {
      this.logger.warn(
        'COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID or COGNITO_CLIENT_SECRET is not set; account tokens are refused'
      );
      return;
    }
    this.verifier = createVerifier(config);
    if (jwks) this.verifier.cacheJwks(jwks);
  }

  get enabled(): boolean {
    return this.verifier !== undefined;
  }

  async verify(token: string): Promise<AccountClaims | null> {
    if (!this.verifier) return null;
    try {
      const payload = await this.verifier.verify(token);
      const username = payload['cognito:username'];
      if (typeof payload.sub !== 'string' || typeof username !== 'string') {
        return null;
      }
      const groups = payload['cognito:groups'];
      return {
        sub: payload.sub,
        username,
        email:
          typeof payload['email'] === 'string' ? payload['email'] : undefined,
        name: typeof payload['name'] === 'string' ? payload['name'] : undefined,
        ...(typeof payload['custom:theme'] === 'string'
          ? { theme: payload['custom:theme'] }
          : {}),
        notifyLongClones: notifyLongClonesFrom(payload[NOTIFY_LONG_ATTRIBUTE]),
        groups: Array.isArray(groups)
          ? groups.filter((group): group is string => typeof group === 'string')
          : [],
      };
    } catch (error) {
      // Expired, tampered or foreign tokens are routine; log the reason only.
      this.logger.debug(
        `Account token refused: ${error instanceof Error ? error.name : 'unknown error'}`
      );
      return null;
    }
  }
}
