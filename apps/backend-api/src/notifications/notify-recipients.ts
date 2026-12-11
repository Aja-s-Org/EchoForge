import {
  AdminGetUserCommand,
  type AdminGetUserCommandOutput,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CognitoClientLike } from '../accounts/accounts.service.js';
import { CognitoConfig, getCognitoConfig } from '../config/accounts.config.js';

/**
 * The Cognito custom attribute behind the "Email me when long clones
 * finish" setting (#120, infrastructure/aws/cognito.tf). `off` opts out;
 * anything else, including no value at all, means on.
 */
export const NOTIFY_LONG_ATTRIBUTE = 'custom:notify_long';
export const NOTIFY_LONG_ON = 'on';
export const NOTIFY_LONG_OFF = 'off';

/** On by default: only an explicit `off` turns the emails off. */
export function notifyLongClonesFrom(value: unknown): boolean {
  return value !== NOTIFY_LONG_OFF;
}

/** Who to email, read at send time. */
export interface NotifyRecipient {
  email: string;
  name?: string;
  /** The user's setting; true when they never changed it. */
  notifyLongClones: boolean;
}

/**
 * Looks up a clone's owner at send time. Null when there is nobody to email:
 * no such user, a disabled account, or an email address Cognito does not
 * mark verified (`email_verified` must be `true`; absent counts as no).
 */
export interface NotifyRecipientLookup {
  readonly enabled: boolean;
  find(sub: string): Promise<NotifyRecipient | null>;
}

export const NOTIFY_RECIPIENTS = Symbol('NOTIFY_RECIPIENTS');

/**
 * Reads the user with AdminGetUser: one call per qualifying clone. The API
 * role already has `cognito-idp:AdminGetUser` on this pool for the admin
 * tools (infrastructure/aws/admin.tf).
 */
export class CognitoNotifyRecipients implements NotifyRecipientLookup {
  private readonly config: CognitoConfig | undefined;
  private client: CognitoClientLike | undefined;

  constructor(config?: CognitoConfig | null, client?: CognitoClientLike) {
    this.config = config === null ? undefined : (config ?? getCognitoConfig());
    this.client = client;
  }

  get enabled(): boolean {
    return this.config !== undefined;
  }

  async find(sub: string): Promise<NotifyRecipient | null> {
    if (!this.config) return null;
    this.client ??= new CognitoIdentityProviderClient({ region: this.config.region });
    let output: AdminGetUserCommandOutput;
    try {
      output = (await this.client.send(
        new AdminGetUserCommand({ UserPoolId: this.config.userPoolId, Username: sub })
      )) as AdminGetUserCommandOutput;
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'UserNotFoundException') return null;
      throw error;
    }
    if (output.Enabled === false) return null;
    const attributes = new Map(
      (output.UserAttributes ?? []).map((attribute) => [attribute.Name, attribute.Value])
    );
    const email = attributes.get('email');
    // Fail closed: only an address Cognito marks verified gets mail.
    if (!email || attributes.get('email_verified') !== 'true') return null;
    const name = attributes.get('name');
    return {
      email,
      ...(name ? { name } : {}),
      notifyLongClones: notifyLongClonesFrom(attributes.get(NOTIFY_LONG_ATTRIBUTE)),
    };
  }
}
