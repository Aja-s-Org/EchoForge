import { createHmac } from 'node:crypto';

/**
 * The voice-consent attestation every web clone needs (#119).
 *
 * The version and the wording change together: rewording the checkbox means
 * a new version, and from then on the API refuses clones that send the old
 * one until the user reloads and sees the new text. The web app keeps a copy
 * in `apps/web/src/lib/voiceConsent.ts`; a web test fails if the two differ.
 */
export const VOICE_CONSENT_VERSION = 'consent-v1';
export const VOICE_CONSENT_TEXT =
  'I am the person in this recording, or I have their permission to clone their voice.';

/** 400 code: the clone came without an accepted attestation. */
export const VOICE_CONSENT_REQUIRED_CODE = 'VoiceConsentRequired';
/** 400 code: the attestation names a version that isn't the current one. */
export const VOICE_CONSENT_OUTDATED_CODE = 'VoiceConsentOutdated';

/** What a clone request carries in `voiceConsent`. */
export interface VoiceConsentInput {
  accepted: boolean;
  version: string;
}

/**
 * Stored on the job when a web clone is accepted (#119). The client IP is
 * kept only as a keyed hash: never the raw address.
 */
export interface VoiceConsentRecord {
  /** The attestation version the user ticked, e.g. `consent-v1`. */
  version: string;
  /** ISO time the API accepted it. */
  acceptedAt: string;
  /** Cognito `sub` of the signed-in user who ticked it. */
  ownerSub?: string;
  /** The browser tab (web session) it was ticked in. */
  webSessionId?: string;
  /** Hex HMAC-SHA256 of the client IP under the consent salt. */
  ipHash?: string;
}

/**
 * Why a clone was allowed without the attestation, stored on its job as
 * `voiceConsentExempt` so the admin page can tell an exempt clone from one
 * made before consent was recorded.
 */
export type VoiceConsentExemption = 'admin' | 'api-key';

export type VoiceConsentProblem =
  | { code: typeof VOICE_CONSENT_REQUIRED_CODE; message: string }
  | { code: typeof VOICE_CONSENT_OUTDATED_CODE; message: string };

/**
 * Null when the attestation is accepted and current; otherwise why not.
 * Takes the raw request field, whatever its shape: anything that isn't an
 * object with `accepted: true` (a string `"true"`, a bare `true`, `null`, an
 * array) is `VoiceConsentRequired`; a missing, non-string or old `version` is
 * `VoiceConsentOutdated`.
 */
export function voiceConsentProblem(consent: unknown): VoiceConsentProblem | null {
  const input =
    typeof consent === 'object' && consent !== null && !Array.isArray(consent)
      ? (consent as Partial<Record<keyof VoiceConsentInput, unknown>>)
      : undefined;
  if (!input || input.accepted !== true) {
    return {
      code: VOICE_CONSENT_REQUIRED_CODE,
      message:
        'Confirm that you are the person in the recording or have their permission ' +
        `to clone their voice (voiceConsent: { accepted: true, version: "${VOICE_CONSENT_VERSION}" }).`,
    };
  }
  if (typeof input.version !== 'string' || input.version !== VOICE_CONSENT_VERSION) {
    return {
      code: VOICE_CONSENT_OUTDATED_CODE,
      message:
        'The voice-consent wording has changed. Reload the page, read the new text and confirm again.',
    };
  }
  return null;
}

/** Label that separates the derived salt from other uses of the signing key. */
const DERIVED_SALT_LABEL = 'echoforge/voice-consent-ip-salt/v1';

/**
 * The key the client IP is hashed under. `VOICE_CONSENT_IP_SALT` sets it;
 * otherwise it is derived from `WEB_SESSION_SIGNING_KEY`, which every web
 * clone already needs, so a deployment needs no extra secret. Empty when
 * neither is set (then no IP hash is stored).
 */
export function voiceConsentIpSalt(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['VOICE_CONSENT_IP_SALT']?.trim();
  if (explicit) return explicit;
  const signingKey = env['WEB_SESSION_SIGNING_KEY'] ?? '';
  if (!signingKey) return '';
  return createHmac('sha256', signingKey).update(DERIVED_SALT_LABEL).digest('hex');
}

/** Keyed SHA-256 (HMAC) of an IP address; undefined without an IP or salt. */
export function hashClientIp(
  ip: string | undefined,
  salt = voiceConsentIpSalt(),
): string | undefined {
  const value = ip?.trim().toLowerCase();
  if (!value || !salt) return undefined;
  return createHmac('sha256', salt).update(value).digest('hex');
}

/** The record to store on an accepted clone's job. */
export function buildVoiceConsentRecord(input: {
  version: string;
  ownerSub?: string;
  webSessionId?: string;
  clientIp?: string;
  now?: Date;
  salt?: string;
}): VoiceConsentRecord {
  const ipHash = hashClientIp(input.clientIp, input.salt ?? voiceConsentIpSalt());
  return {
    version: input.version,
    acceptedAt: (input.now ?? new Date()).toISOString(),
    ...(input.ownerSub ? { ownerSub: input.ownerSub } : {}),
    ...(input.webSessionId ? { webSessionId: input.webSessionId } : {}),
    ...(ipHash ? { ipHash } : {}),
  };
}
