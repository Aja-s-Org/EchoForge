import { Firestore } from '@google-cloud/firestore';
import {
  FirestoreJobStore,
  FirestoreJobStoreOptions,
} from './firestore-job-store';
import { InMemoryJobStore } from './in-memory-job-store';
import { DynamoDBJobStore } from './dynamodb-job-store';
import { JobStore } from './job-store';

export const JOB_STORE = 'JOB_STORE';

export interface JobStoreOptions extends FirestoreJobStoreOptions {
  type?: string;
  firestore?: Firestore;
  dynamodb?: unknown;
  dynamodbEndpoint?: string;
  dynamodbRegion?: string;
  dynamodbTableName?: string;
  dynamodbWebSessionsTableName?: string;
}

/**
 * Select the store with JOB_STORE (`memory` by default, `firestore` on GCP,
 * `dynamodb` on AWS).
 * GCP sets the variable in modules/gcp_backend; local runs and tests do not.
 */
export function createJobStore(options: JobStoreOptions = {}): JobStore {
  const type = (
    options.type ??
    process.env['JOB_STORE'] ??
    'memory'
  ).toLowerCase();
  const collectionName =
    options.collectionName ??
    process.env['FIRESTORE_COLLECTION'] ??
    'voice-jobs';
  const ttlMs = options.ttlMs ?? readPositiveIntEnv('VOICE_JOB_TTL_MS');

  switch (type) {
    case 'memory':
      return new InMemoryJobStore({ ...options, ttlMs });
    case 'firestore':
      return new FirestoreJobStore(options.firestore, {
        ...options,
        collectionName,
        ttlMs,
      });
    case 'dynamodb':
      return new DynamoDBJobStore({
        tableName:
          options.dynamodbTableName ??
          process.env['DYNAMODB_TABLE'] ??
          'echoforge-voice-jobs',
        webSessionsTableName:
          options.dynamodbWebSessionsTableName ??
          process.env['DYNAMODB_WEB_SESSIONS_TABLE'] ??
          'echoforge-web-sessions',
        endpoint: options.dynamodbEndpoint ?? process.env['DYNAMODB_ENDPOINT'],
        region: options.dynamodbRegion ?? process.env['AWS_REGION'],
        ttlMs,
        idGenerator: options.idGenerator,
      });
    default:
      throw new Error(`Unsupported JOB_STORE type: ${type}`);
  }
}

function readPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}
