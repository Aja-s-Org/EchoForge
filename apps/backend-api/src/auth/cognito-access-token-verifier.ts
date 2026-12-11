import { Injectable, Logger } from '@nestjs/common';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { Jwks } from 'aws-jwt-verify/jwk';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';

export const ACCOUNT_ACCESS_TOKEN_VERIFIER = Symbol(
  'ACCOUNT_ACCESS_TOKEN_VERIFIER'
);

export interface AccountAccessTokenVerifier {
  /** Returns the token's `sub`, or null for anything that is not a valid access token from our pool and client. */
  verify(token: string): Promise<string | null>;
}

type AccessVerifier = ReturnType<typeof createVerifier>;

function createVerifier(config: CognitoConfig) {
  return CognitoJwtVerifier.create({
    userPoolId: config.userPoolId,
    tokenUse: 'access',
    clientId: config.clientId,
  });
}

/**
 * Verifies Cognito access tokens for the settings routes (#116). The ID token
 * says who the caller is; the access token is what Cognito needs to change
 * that user's own attributes or delete them. Checking it here as well (RS256
 * signature, `exp`, issuer, `client_id`, `token_use: access`) lets the guard
 * refuse an access token that belongs to a different user than the ID token.
 */
@Injectable()
export class CognitoAccessTokenVerifier implements AccountAccessTokenVerifier {
  private readonly logger = new Logger(CognitoAccessTokenVerifier.name);
  private readonly verifier: AccessVerifier | undefined;

  constructor(
    config: CognitoConfig | undefined = getCognitoConfig(),
    jwks?: Jwks
  ) {
    if (!config) return;
    this.verifier = createVerifier(config);
    if (jwks) this.verifier.cacheJwks(jwks);
  }

  async verify(token: string): Promise<string | null> {
    if (!this.verifier) return null;
    try {
      const payload = await this.verifier.verify(token);
      return typeof payload.sub === 'string' ? payload.sub : null;
    } catch (error) {
      this.logger.debug(
        `Access token refused: ${error instanceof Error ? error.name : 'unknown error'}`
      );
      return null;
    }
  }
}
