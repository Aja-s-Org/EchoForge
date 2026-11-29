import { Injectable } from '@nestjs/common';
import { OAuth2Client } from 'google-auth-library';

export interface VerifiedIdToken {
  email?: string;
  email_verified?: boolean;
}

export interface OidcTokenVerifier {
  verify(idToken: string, audience: string): Promise<VerifiedIdToken>;
}

export const OIDC_TOKEN_VERIFIER = Symbol('OIDC_TOKEN_VERIFIER');

@Injectable()
export class GoogleOidcTokenVerifier implements OidcTokenVerifier {
  private readonly client = new OAuth2Client();

  async verify(idToken: string, audience: string): Promise<VerifiedIdToken> {
    const ticket = await this.client.verifyIdToken({ idToken, audience });
    const payload = ticket.getPayload();
    return {
      email: payload?.email,
      email_verified: payload?.email_verified,
    };
  }
}
