/**
 * The voice-consent attestation on the clone form (#119).
 *
 * A copy of `apps/backend-api/src/config/voice-consent.ts`, which is the
 * source of truth; `voiceConsent.test.ts` fails when the two differ. Changing
 * the wording means bumping the version in both: the API then refuses clones
 * from pages still showing the old text until they reload.
 */
export const VOICE_CONSENT_VERSION = 'consent-v1';
export const VOICE_CONSENT_TEXT =
  'I am the person in this recording, or I have their permission to clone their voice.';

/** The API's 400 code when the clone came without an accepted attestation. */
export const VOICE_CONSENT_REQUIRED = 'VoiceConsentRequired';
/** The API's 400 code when this page shows an older wording than the API's. */
export const VOICE_CONSENT_OUTDATED = 'VoiceConsentOutdated';

/** Shown when the API has a newer wording than this page. */
export const VOICE_CONSENT_OUTDATED_MESSAGE =
  'The consent wording has been updated. Reload the page, read it and tick the box again.';

/**
 * Shown when the API wanted consent the form didn't send, e.g. the login lost
 * admin mid-session: the refreshed token drops the group, but the request was
 * built without consent.
 */
export const VOICE_CONSENT_REQUIRED_MESSAGE = 'Tick the consent box and try again.';
