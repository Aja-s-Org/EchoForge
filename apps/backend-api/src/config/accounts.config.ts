/**
 * User accounts (#114): a Cognito user pool and one confidential app client.
 * All three values are plain environment variables set by Terraform on the API
 * Lambda. Without them the /api/auth/* routes answer 503 and the account guard
 * refuses every token, while anonymous web sessions and API keys keep working.
 */
export interface CognitoConfig {
  region: string;
  userPoolId: string;
  clientId: string;
  clientSecret: string;
}

/** Cognito user pool IDs look like `us-west-2_AbC123xyZ`. */
const USER_POOL_ID_PATTERN = /^([a-z]{2}(?:-[a-z]+)+-\d)_[0-9A-Za-z]+$/;

export function getCognitoConfig(): CognitoConfig | undefined {
  const userPoolId = (process.env['COGNITO_USER_POOL_ID'] ?? '').trim();
  const clientId = (process.env['COGNITO_CLIENT_ID'] ?? '').trim();
  const clientSecret = process.env['COGNITO_CLIENT_SECRET'] ?? '';
  const match = USER_POOL_ID_PATTERN.exec(userPoolId);
  if (!match?.[1] || !clientId || !clientSecret) return undefined;
  return { region: match[1], userPoolId, clientId, clientSecret };
}
