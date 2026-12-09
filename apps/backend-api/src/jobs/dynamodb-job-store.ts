import { Injectable, Logger } from '@nestjs/common';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { JobEvent } from './job-event';
import { activeSweepLimit, activeSweepLimitWarning } from './job-health';
import {
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  DispatchReservation,
  EventApplication,
  JobSlot,
  JobStore,
  ListJobsOptions,
  NewVoiceJob,
  RefreshWebSessionInput,
  SweepCandidates,
  SweepCutoffs,
  VOICE_JOB_STATUSES,
  VOICE_JOB_TTL_MS,
  VoiceJob,
  WebSessionRecord,
  claimTransition,
  eventTransition,
  filterAndPaginateJobs,
  fitsUnderCap,
  generateJobId,
  isRunningStatus,
  isTerminalStatus,
  isWebJobActive,
  isWorkerActiveStatus,
  jobTaskCount,
  makeVoiceJob,
  DeleteOwnedJobOutcome,
  InvalidCursorError,
  ListOwnerJobsOptions,
  OwnerJobsPage,
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreditAccount,
  CreditBalance,
  OWNED_VOICE_JOB_TTL_MS,
  creditChargeFor,
  isEnhanceJob,
  creditShortfall,
  AccountAllowanceInput,
  AccountAllowanceResult,
  accountAllowanceWindow,
  FailActiveJobInput,
  CreditGrant,
  DailyUsage,
  DAILY_USAGE_BUCKETS,
  DAILY_USAGE_TTL_DAYS,
  GrantCreditsInput,
  GrantLimitError,
  MAX_GRANTS_PER_BALANCE,
  creditUsageOf,
  usageBucketOf,
  usageDay,
} from './job-store';

/** Sparse GSI: hash `ownerSub`, range `createdAt` (ISO string) (#118). */
export const OWNER_INDEX = 'ownerSub-createdAt-index';
const OWNER_QUERY_MAX_ROUNDS = 5;
const OWNER_CURSOR_KEYS = ['createdAt', 'id', 'ownerSub'] as const;

function encodeOwnerCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

/**
 * Accept only a key shaped exactly like this index's LastEvaluatedKey, for
 * the caller's own partition. Anything else (edited, foreign, or from another
 * owner) is refused before it reaches DynamoDB.
 */
function decodeOwnerCursor(
  cursor: string,
  ownerSub: string
): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidCursorError();
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.length !== OWNER_CURSOR_KEYS.length ||
    keys.some((key, index) => key !== OWNER_CURSOR_KEYS[index]) ||
    OWNER_CURSOR_KEYS.some((key) => typeof record[key] !== 'string') ||
    record['ownerSub'] !== ownerSub
  ) {
    throw new InvalidCursorError();
  }
  return record as Record<string, string>;
}

/** Internal attributes are stripped before a job is returned to callers. */
const INTERNAL_JOB_FIELDS = [
  '_version',
  '_leaseUntilEpoch',
  '_heartbeatAtEpoch',
  '_queuedAtEpoch',
] as const;

const DATE_FIELDS = new Set([
  'createdAt',
  'updatedAt',
  'expiresAt',
  'startedAt',
  'completedAt',
  'notifiedAt',
  'leaseUntil',
  'dispatchedAt',
  'heartbeatAt',
  'lastQueuedPublishAt',
]);

const SLOT_PREFIX = '__slot:';
const COUNTER_PREFIX = '__counter:';
const LIMIT_PREFIX = '__limit:';
/** One balance item per account per day (or per anonymous session) (#115). */
const CREDIT_PREFIX = '__credits:';
/** One item per unsettled reservation, like a dispatch slot (#115). */
const HOLD_PREFIX = '__hold:';
/**
 * Holds carry this in `status` so the sweep finds them with a Query on the
 * existing status-index instead of scanning the table. No job uses it.
 */
const HOLD_STATUS = '__credit-hold';
/** Holds outlive any job that is still running; TTL is only a backstop. */
const HOLD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Settled usage per UTC day (#117). `__usage:<day>` holds only the day's
 * `accountSeconds` and `anonymousSeconds`. Per-user seconds live in
 * DAILY_USAGE_BUCKETS bucket items, `__usage:<day>:b00` to `:b15`, each with
 * one top-level `u:<sub>` number per user hashed into it (see
 * DAILY_USAGE_BUCKETS for the capacity).
 */
const USAGE_PREFIX = '__usage:';
const USAGE_USER_PREFIX = 'u:';
/** Marker an admin's disable writes and enable deletes (#117). */
const DISABLED_PREFIX = '__disabled:';
/** BatchGetItem reads at most 100 keys a call. */
const BATCH_GET_MAX_KEYS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const INTERNAL_ID_PREFIX = '__';
const CPU_COUNTER_ID = `${COUNTER_PREFIX}cpu`;
const GPU_COUNTER_ID = `${COUNTER_PREFIX}gpu`;
const MAX_RETRIES = 8;
/**
 * Limit counters outlive the hour they rate-limit, but not the jobs they
 * count. DynamoDB TTL then removes idle per-tab and per-IP bookkeeping.
 */
const LIMIT_TTL_MS = 25 * 60 * 60 * 1000;

type AttributeMap = Record<string, unknown>;

interface JobRecord {
  job: VoiceJob;
  version: number;
}

interface SlotRecord {
  jobId: string;
  leaseUntil: Date;
  backend: 'cpu' | 'gpu';
  tasks: number;
  executionName?: string;
  version: number;
}

interface HoldAccount {
  id: string;
  /** Epoch seconds; restores the balance item's TTL if it was already gone. */
  expiresAt: number;
}

interface HoldRecord {
  jobId: string;
  seconds: number;
  accounts: HoldAccount[];
  version: number;
}

type TransactItem = NonNullable<
  TransactWriteCommandInput['TransactItems']
>[number];

interface CreditSettlement {
  items: TransactItem[];
  patch: Partial<VoiceJob>;
}

interface WebSessionRecordWithVersion extends WebSessionRecord {
  version: number;
}

interface JobLimitRecord {
  version: number;
  active: number;
  /** Job ID to creation epoch; one hour of IDs is small and bounded. */
  recent: Record<string, number>;
}

interface IpLimitRecord {
  version: number;
  /** Session ID to creation/expiry epochs. */
  recent: Record<string, { createdAt: number; expiresAt: number }>;
}

export interface DynamoDBJobStoreOptions {
  tableName?: string;
  webSessionsTableName?: string;
  endpoint?: string;
  region?: string;
  ttlMs?: number;
  idGenerator?: () => string;
  client?: DynamoDBDocumentClient;
}

/**
 * DynamoDB implementation of the shared job store.
 *
 * Every mutable item has an internal `_version`. Writes read the item, decide
 * the patch from that snapshot, then require the version to be unchanged. A
 * loser retries with a fresh snapshot, which makes claims, event ordering,
 * part claims and session limits atomic even under parallel API workers.
 * Dispatch slots use numeric counter items updated with an arithmetic `ADD`
 * and a condition, in the same transaction as the job status write.
 */
@Injectable()
export class DynamoDBJobStore implements JobStore {
  private readonly logger = new Logger(DynamoDBJobStore.name);
  private readonly tableName: string;
  private readonly webSessionsTableName: string;
  private readonly ttlMs: number;
  private readonly idGenerator: () => string;
  private readonly client: DynamoDBDocumentClient;

  constructor(options: DynamoDBJobStoreOptions = {}) {
    this.tableName = options.tableName ?? 'echoforge-voice-jobs';
    this.webSessionsTableName =
      options.webSessionsTableName ?? 'echoforge-web-sessions';
    this.ttlMs = options.ttlMs ?? VOICE_JOB_TTL_MS;
    this.idGenerator = options.idGenerator ?? generateJobId;
    if (options.client) {
      this.client = options.client;
    } else {
      const base = new DynamoDBClient({
        region: options.region ?? process.env['AWS_REGION'] ?? 'us-west-2',
        endpoint: options.endpoint ?? process.env['DYNAMODB_ENDPOINT'],
      });
      this.client = DynamoDBDocumentClient.from(base, {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
  }

  async create(input: NewVoiceJob): Promise<VoiceJob> {
    const job = makeVoiceJob(input, {
      id: this.idGenerator(),
      ttlMs: this.ttlMs,
    });

    if (!job.webSessionId) {
      await this.putJob(job);
    } else {
      // Jobs can also be created directly. Keep the per-tab counter in step so
      // later createWebSessionJob calls still see this active job.
      for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
        const limit = await this.getJobLimit(job.webSessionId);
        const hourAgo = this.toEpochSeconds(
          new Date(job.createdAt.getTime() - 60 * 60 * 1000)
        );
        const recent = Object.fromEntries(
          Object.entries(limit.recent).filter(
            ([, createdAt]) => createdAt >= hourAgo
          )
        );
        recent[job.id] = this.toEpochSeconds(job.createdAt);
        try {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: this.tableName,
                    Item: this.serializeJob(job, 1),
                    ConditionExpression: 'attribute_not_exists(id)',
                  },
                },
                this.jobLimitUpdate(
                  job.webSessionId,
                  limit,
                  limit.active + (isWebJobActive(job.status) ? 1 : 0),
                  recent
                ),
              ],
            })
          );
          break;
        } catch (error) {
          if (attempt === MAX_RETRIES - 1 || !this.isConflict(error)) {
            throw error;
          }
          await this.waitBeforeRetry(attempt);
        }
      }
    }

    this.logger.log(
      `Created voice cloning job ${job.id} with status ${job.status}`
    );
    return job;
  }

  private async putJob(job: VoiceJob): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: this.serializeJob(job, 1),
        ConditionExpression: 'attribute_not_exists(id)',
      })
    );
  }

  async get(jobId: string): Promise<VoiceJob | null> {
    const record = await this.getJobRecord(jobId);
    return record?.job ?? null;
  }

  async claim(jobId: string, ownerId: string): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record) return false;
      const patch = claimTransition(record.job, ownerId);
      if (!patch) return false;

      const slot = await this.getSlot(jobId);
      const update = this.jobUpdate(record, patch);
      const condition = this.jobCondition(
        record,
        `attribute_exists(id) AND #status IN (:queued, :dispatched) AND (attribute_not_exists(executionName) OR executionName = :owner)`
      );
      const names = {
        ...update.names,
        '#status': 'status',
      };
      const values = {
        ...update.values,
        ':queued': 'queued',
        ':dispatched': 'dispatched',
        ':owner': ownerId,
      };

      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: { id: jobId },
                  UpdateExpression: update.expression,
                  ConditionExpression: condition,
                  ExpressionAttributeNames: names as Record<string, string>,
                  ExpressionAttributeValues: values,
                },
              },
              ...(slot ? [this.slotOwnerUpdate(slot, ownerId)] : []),
            ],
          })
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async update(
    jobId: string,
    patch: Partial<VoiceJob>
  ): Promise<VoiceJob | null> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record) return null;
      const { id: _id, createdAt: _createdAt, ...changes } = patch;
      let withTimestamp: Partial<VoiceJob> = {
        ...changes,
        updatedAt: patch.updatedAt ?? new Date(),
      };
      const becomesTerminal =
        withTimestamp.status !== undefined &&
        isTerminalStatus(withTimestamp.status);
      const releaseLimit =
        becomesTerminal &&
        isWebJobActive(record.job.status) &&
        record.job.webSessionId
          ? await this.releaseJobLimit(record.job.webSessionId, jobId)
          : null;
      // A job turning completed or failed settles its credits in this write.
      const settlement =
        becomesTerminal && !isTerminalStatus(record.job.status)
          ? await this.creditSettlement(
              jobId,
              this.applyPatch(record.job, withTimestamp)
            )
          : null;
      if (settlement) withTimestamp = { ...withTimestamp, ...settlement.patch };
      const update = this.jobUpdate(record, withTimestamp);
      const extraItems = [
        ...(releaseLimit ? [releaseLimit] : []),
        ...(settlement?.items ?? []),
      ];

      try {
        if (extraItems.length > 0) {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Update: {
                    TableName: this.tableName,
                    Key: { id: jobId },
                    UpdateExpression: update.expression,
                    ConditionExpression: this.jobCondition(record),
                    ExpressionAttributeNames: update.names,
                    ExpressionAttributeValues: {
                      ...update.values,
                      ':expected': record.version,
                    },
                  },
                },
                ...extraItems,
              ],
            })
          );
        } else {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { id: jobId },
              UpdateExpression: update.expression,
              ConditionExpression: this.jobCondition(record),
              ExpressionAttributeNames: update.names,
              ExpressionAttributeValues: {
                ...update.values,
                ':expected': record.version,
              },
            })
          );
        }
        return this.applyPatch(record.job, withTimestamp);
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return null;
  }

  async delete(jobId: string): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record) return false;
      const releaseLimit = record.job.webSessionId
        ? await this.releaseJobLimit(
            record.job.webSessionId,
            jobId,
            true,
            isWebJobActive(record.job.status)
          )
        : null;
      // Deleting an unfinished job refunds its credits; a completed one that
      // still holds them (the worker wrote it directly) is charged.
      const settlement = await this.creditSettlement(jobId, record.job);
      const extraItems = [
        ...(releaseLimit ? [releaseLimit] : []),
        ...(settlement?.items ?? []),
      ];
      try {
        if (extraItems.length > 0) {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: this.tableName,
                    Key: { id: jobId },
                    ConditionExpression: this.jobCondition(record),
                    ExpressionAttributeNames: {
                      '#version': '_version',
                    } as Record<string, string>,
                    ExpressionAttributeValues: {
                      ':expected': record.version,
                    },
                  },
                },
                ...extraItems,
              ],
            })
          );
        } else {
          await this.client.send(
            new DeleteCommand({
              TableName: this.tableName,
              Key: { id: jobId },
              ConditionExpression: this.jobCondition(record),
              ExpressionAttributeNames: {
                '#version': '_version',
              } as Record<string, string>,
              ExpressionAttributeValues: { ':expected': record.version },
            })
          );
        }
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async list(options: ListJobsOptions = {}): Promise<VoiceJob[]> {
    const items = options.status
      ? await this.queryAll({
          TableName: this.tableName,
          IndexName: 'status-index',
          KeyConditionExpression: '#status = :status',
          ExpressionAttributeNames: { '#status': 'status' } as Record<
            string,
            string
          >,
          ExpressionAttributeValues: { ':status': options.status },
        })
      : await this.scanAll({
          TableName: this.tableName,
          FilterExpression: 'NOT begins_with(#id, :internal)',
          ExpressionAttributeNames: { '#id': 'id' } as Record<string, string>,
          ExpressionAttributeValues: { ':internal': INTERNAL_ID_PREFIX },
        });
    const jobs = this.liveJobs(items);
    return filterAndPaginateJobs(jobs, options);
  }

  /**
   * One page of an account's clone history, newest first (#118). A Query on
   * the sparse `ownerSub-createdAt-index` (only owned jobs carry `ownerSub`),
   * never a Scan. The cursor is the index's LastEvaluatedKey, base64url
   * encoded; it is checked to belong to the same owner before use.
   */
  async listOwnerJobs(
    ownerSub: string,
    options: ListOwnerJobsOptions
  ): Promise<OwnerJobsPage> {
    let startKey: AttributeMap | undefined = options.cursor
      ? decodeOwnerCursor(options.cursor, ownerSub)
      : undefined;
    const jobs: VoiceJob[] = [];
    // TTL deletion can lag by a day or two, so expired items are dropped here
    // and the query continues; a few rounds is plenty to fill a page.
    for (let round = 0; round < OWNER_QUERY_MAX_ROUNDS; round += 1) {
      const res = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: OWNER_INDEX,
          KeyConditionExpression: '#owner = :owner',
          ExpressionAttributeNames: { '#owner': 'ownerSub' },
          ExpressionAttributeValues: { ':owner': ownerSub },
          ScanIndexForward: false,
          Limit: options.limit - jobs.length,
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        })
      );
      jobs.push(...this.liveJobs((res.Items ?? []) as AttributeMap[]));
      startKey = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
      if (!startKey || jobs.length >= options.limit) break;
    }
    return {
      jobs,
      ...(startKey ? { nextCursor: encodeOwnerCursor(startKey) } : {}),
    };
  }

  async deleteOwnedJob(
    jobId: string,
    ownerSub: string
  ): Promise<DeleteOwnedJobOutcome> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record || record.job.ownerSub !== ownerSub) return 'not-found';
      if (!isTerminalStatus(record.job.status)) return 'active';
      // A finished job normally has no hold left; settle one the sweep has
      // not reached yet (the worker wrote the result directly) on the way out.
      const settlement = await this.creditSettlement(jobId, record.job);
      try {
        // The per-tab limit item is deliberately left alone: the job still
        // counts towards the tab's hourly allowance it was created under.
        const remove = {
          TableName: this.tableName,
          Key: { id: jobId },
          ConditionExpression: `${this.jobCondition(record)} AND #owner = :owner`,
          ExpressionAttributeNames: {
            '#version': '_version',
            '#owner': 'ownerSub',
          } as Record<string, string>,
          ExpressionAttributeValues: {
            ':expected': record.version,
            ':owner': ownerSub,
          },
        };
        if (settlement) {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [{ Delete: remove }, ...settlement.items],
            })
          );
        } else {
          await this.client.send(new DeleteCommand(remove));
        }
        return 'deleted';
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    // Still changing after every retry: report it as busy, not gone.
    return 'active';
  }

  async countRunning(): Promise<number> {
    let count = 0;
    for (const status of VOICE_JOB_STATUSES) {
      if (!isRunningStatus(status)) continue;
      count += this.liveJobs(
        await this.queryAll({
          TableName: this.tableName,
          IndexName: 'status-index',
          KeyConditionExpression: '#status = :status',
          ExpressionAttributeNames: { '#status': 'status' } as Record<
            string,
            string
          >,
          ExpressionAttributeValues: { ':status': status },
        })
      ).length;
    }
    return count;
  }

  async countActiveWebSessionJobs(webSessionId: string): Promise<number> {
    return this.liveJobs(await this.queryWebSessionJobs(webSessionId)).filter(
      (job) => isWebJobActive(job.status)
    ).length;
  }

  async countWebSessionClones(
    webSessionId: string,
    since: Date
  ): Promise<number> {
    return this.liveJobs(await this.queryWebSessionJobs(webSessionId)).filter(
      (job) => job.createdAt.getTime() >= since.getTime()
    ).length;
  }

  async countWebSessionsByIp(clientIp: string, since: Date): Promise<number> {
    // This is a reporting count; atomic creation uses the versioned IP limit
    // item, so the GSI's eventual consistency cannot let parallel writes pass.
    const items = await this.queryAll({
      TableName: this.webSessionsTableName,
      IndexName: 'clientIp-index',
      KeyConditionExpression: '#ip = :ip',
      ExpressionAttributeNames: { '#ip': 'clientIp' },
      ExpressionAttributeValues: { ':ip': clientIp },
    });
    const now = this.toEpochSeconds(new Date());
    return items.filter((item) => {
      const createdAt = this.numberValue(item['createdAt']);
      const expiresAt = this.numberValue(item['expiresAt']);
      return (
        createdAt !== undefined &&
        expiresAt !== undefined &&
        expiresAt > now &&
        createdAt >= this.toEpochSeconds(since)
      );
    }).length;
  }

  async createWebSession(input: CreateWebSessionInput): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const limit = await this.getIpLimit(input.clientIp);
      const since = this.toEpochSeconds(input.rateLimitSince);
      const now = this.toEpochSeconds(new Date());
      const recent = Object.fromEntries(
        Object.entries(limit.recent).filter(
          ([, entry]) => entry.createdAt >= since && entry.expiresAt > now
        )
      );
      if (Object.keys(recent).length >= input.maxPerIp) return false;

      recent[input.sessionId] = {
        createdAt: this.toEpochSeconds(new Date(input.createdAt)),
        expiresAt: this.toEpochSeconds(new Date(input.expiresAt)),
      };
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.webSessionsTableName,
                  Item: {
                    sessionId: input.sessionId,
                    clientIp: input.clientIp,
                    createdAt: this.toEpochSeconds(new Date(input.createdAt)),
                    expiresAt: this.toEpochSeconds(new Date(input.expiresAt)),
                    _version: 1,
                  },
                  ConditionExpression: 'attribute_not_exists(sessionId)',
                },
              },
              this.ipLimitUpdate(input.clientIp, limit, recent),
            ],
          })
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) {
          await this.waitBeforeRetry(attempt);
          continue;
        }
        throw error;
      }
    }
    return false;
  }

  async getWebSession(sessionId: string): Promise<WebSessionRecord | null> {
    const record = await this.getWebSessionRecord(sessionId);
    return record
      ? {
          sessionId: record.sessionId,
          clientIp: record.clientIp,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        }
      : null;
  }

  async refreshWebSession(input: RefreshWebSessionInput): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getWebSessionRecord(input.sessionId);
      if (!record) return false;
      if (record.expiresAt.getTime() < input.notBefore.getTime()) return false;

      const ipLimit = await this.getIpLimit(record.clientIp);
      const recent = { ...ipLimit.recent };
      if (recent[input.sessionId]) {
        recent[input.sessionId] = {
          ...recent[input.sessionId],
          expiresAt: this.toEpochSeconds(new Date(input.expiresAt)),
        };
      }
      const sessionUpdate = {
        Update: {
          TableName: this.webSessionsTableName,
          Key: { sessionId: input.sessionId },
          UpdateExpression: 'SET expiresAt = :expires, #version = :next',
          ConditionExpression:
            '#version = :expected AND expiresAt >= :notBefore',
          ExpressionAttributeNames: { '#version': '_version' },
          ExpressionAttributeValues: {
            ':expires': this.toEpochSeconds(new Date(input.expiresAt)),
            ':next': record.version + 1,
            ':expected': record.version,
            ':notBefore': this.toEpochSeconds(input.notBefore),
          },
        },
      };

      try {
        if (ipLimit.version === 0) {
          await this.client.send(new UpdateCommand(sessionUpdate.Update));
        } else {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                sessionUpdate,
                this.ipLimitUpdate(record.clientIp, ipLimit, recent),
              ],
            })
          );
        }
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async deleteWebSession(sessionId: string): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getWebSessionRecord(sessionId);
      if (!record) return false;
      const removeLimit = await this.removeIpLimit(record.clientIp, sessionId);
      try {
        if (removeLimit) {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: this.webSessionsTableName,
                    Key: { sessionId },
                    ConditionExpression: '#version = :expected',
                    ExpressionAttributeNames: { '#version': '_version' },
                    ExpressionAttributeValues: {
                      ':expected': record.version,
                    },
                  },
                },
                removeLimit,
              ],
            })
          );
        } else {
          await this.client.send(
            new DeleteCommand({
              TableName: this.webSessionsTableName,
              Key: { sessionId },
              ConditionExpression: '#version = :expected',
              ExpressionAttributeNames: { '#version': '_version' },
              ExpressionAttributeValues: { ':expected': record.version },
            })
          );
        }
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  /**
   * One numeric counter item per account, action and window in the
   * web-sessions table, next to the per-IP limit items (#116). `ADD` with a
   * condition makes it atomic in one write; TTL removes it an hour after its
   * window ends.
   */
  async takeAccountAllowance(
    input: AccountAllowanceInput
  ): Promise<AccountAllowanceResult> {
    const { bucket, endsAt, retryAfterSeconds } = accountAllowanceWindow(input);
    const sessionId = `${LIMIT_PREFIX}${bucket}`;
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.webSessionsTableName,
          Key: { sessionId },
          UpdateExpression: 'ADD #count :one SET #expiresAt = :expiresAt',
          ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
          ExpressionAttributeNames: {
            '#count': 'count',
            '#expiresAt': 'expiresAt',
          },
          ExpressionAttributeValues: {
            ':one': 1,
            ':max': input.max,
            ':expiresAt': endsAt + 60 * 60,
          },
        })
      );
      return { allowed: true, bucket: sessionId };
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return { allowed: false, retryAfterSeconds };
      }
      throw error;
    }
  }

  async returnAccountAllowance(bucket: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.webSessionsTableName,
          Key: { sessionId: bucket },
          UpdateExpression: 'ADD #count :minusOne',
          ConditionExpression: '#count > :zero',
          ExpressionAttributeNames: { '#count': 'count' },
          ExpressionAttributeValues: { ':minusOne': -1, ':zero': 0 },
        })
      );
    } catch (error) {
      // Already zero or expired: nothing to give back.
      if (error instanceof ConditionalCheckFailedException) return;
      throw error;
    }
  }

  async createWebSessionJob(
    input: CreateWebSessionJobInput
  ): Promise<CreateWebSessionJobResult> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const limit = await this.getJobLimit(input.webSessionId);
      const since = this.toEpochSeconds(input.clonesSince);
      const recent = Object.fromEntries(
        Object.entries(limit.recent).filter(
          ([, createdAt]) => createdAt >= since
        )
      );

      // The counter item is updated in the same transaction as the job Put
      // and guarded by its version. No parallel request can pass either cap.
      if (limit.active >= input.maxActiveJobs) {
        return { outcome: 'active-limit' };
      }
      if (Object.keys(recent).length >= input.maxClonesPerHour) {
        return { outcome: 'hourly-limit' };
      }

      // Credits (#115): decide from strongly consistent reads, then make every
      // balance update conditional on still having room. A parallel submit
      // that wins first fails this transaction, and the retry re-reads.
      const reservation = input.creditReservation;
      let balances: CreditBalance[] = [];
      if (reservation) {
        balances = await this.getCreditBalances(
          reservation.accounts.map((account) => account.id)
        );
        // A claimed session balance is closed. Each reserve below is also
        // conditional on it, for a claim that lands after this read.
        const claimed = balances.find((balance) => balance.claimedBy);
        if (claimed?.claimedBy) {
          return { outcome: 'session-claimed', claimedBy: claimed.claimedBy };
        }
        if (creditShortfall(reservation, balances).length > 0) {
          return { outcome: 'insufficient-credits', balances };
        }
      }
      // A disabled account (#117) starts nothing. The ConditionCheck below
      // covers a disable that lands after this read; the retry sees it here.
      if (input.ownerSub && (await this.isOwnerDisabled(input.ownerSub))) {
        return { outcome: 'owner-disabled' };
      }

      const job = makeVoiceJob(
        {
          ...input,
          ...(reservation
            ? { credits: { reservedSeconds: reservation.seconds } }
            : {}),
        },
        {
          id: this.idGenerator(),
          ttlMs: this.ttlMs,
          now: input.now,
        }
      );
      recent[job.id] = this.toEpochSeconds(job.createdAt);
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.tableName,
                  Item: this.serializeJob(job, 1),
                  ConditionExpression: 'attribute_not_exists(id)',
                },
              },
              this.jobLimitUpdate(
                input.webSessionId,
                limit,
                limit.active + 1,
                recent
              ),
              ...(input.ownerSub
                ? [
                    {
                      ConditionCheck: {
                        TableName: this.tableName,
                        Key: { id: this.disabledId(input.ownerSub) },
                        ConditionExpression: 'attribute_not_exists(id)',
                      },
                    },
                  ]
                : []),
              ...(reservation
                ? [
                    this.holdPut(job.id, reservation.seconds, reservation.accounts),
                    ...reservation.accounts.map((account, index) =>
                      this.creditReserve(
                        account,
                        reservation.seconds,
                        job.id,
                        balances[index]?.grantedSeconds ?? 0
                      )
                    ),
                  ]
                : []),
            ],
          })
        );
        return { outcome: 'created', job };
      } catch (error) {
        if (this.isConflict(error)) {
          await this.waitBeforeRetry(attempt);
          continue;
        }
        throw error;
      }
    }
    return { outcome: 'active-limit' };
  }

  async reserveDispatch(input: {
    jobId: string;
    maxConcurrent: number;
    maxConcurrentGpu?: number;
    leaseUntil: Date;
    now?: Date;
  }): Promise<DispatchReservation> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(input.jobId);
      if (!record) return { outcome: 'not-found' };
      if (record.job.status !== 'queued') {
        return { outcome: 'already-active', job: record.job };
      }

      const backend = record.job.backend ?? 'cpu';
      const cap =
        backend === 'gpu'
          ? (input.maxConcurrentGpu ?? DEFAULT_VOICE_GPU_MAX_CONCURRENT)
          : input.maxConcurrent;
      const tasks = jobTaskCount(record.job);
      const used = await this.counterValue(backend);
      if (!fitsUnderCap(used, tasks, cap)) {
        return { outcome: 'at-cap', job: record.job };
      }

      const now = input.now ?? new Date();
      const patch: Partial<VoiceJob> = {
        status: 'dispatched',
        dispatchedAt: now,
        leaseUntil: input.leaseUntil,
        updatedAt: now,
      };
      const update = this.jobUpdate(record, patch);
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: { id: input.jobId },
                  UpdateExpression: update.expression,
                  ConditionExpression: this.jobCondition(
                    record,
                    '#status = :queued'
                  ),
                  ExpressionAttributeNames: {
                    ...update.names,
                    '#status': 'status',
                  } as Record<string, string>,
                  ExpressionAttributeValues: {
                    ...update.values,
                    ':queued': 'queued',
                  },
                },
              },
              this.counterReserve(backend, tasks, cap),
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    id: this.slotId(input.jobId),
                    jobId: input.jobId,
                    leaseUntil: input.leaseUntil.toISOString(),
                    backend,
                    tasks,
                    version: 1,
                  },
                  ConditionExpression: 'attribute_not_exists(id)',
                },
              },
            ],
          })
        );
        return {
          outcome: 'reserved',
          job: this.applyPatch(record.job, patch),
        };
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    const fresh = await this.get(input.jobId);
    return {
      outcome: fresh && fresh.status !== 'queued' ? 'already-active' : 'at-cap',
      job: fresh ?? undefined,
    };
  }

  async releaseDispatch(jobId: string): Promise<void> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const slot = await this.getSlot(jobId);
      const record = await this.getJobRecord(jobId);
      if (!slot && record?.job.status !== 'dispatched') return;

      const transactItems: NonNullable<
        TransactWriteCommandInput['TransactItems']
      > = [];
      if (slot) {
        transactItems.push(this.slotDelete(slot));
        transactItems.push(this.counterRelease(slot));
      }

      if (record?.job.status === 'dispatched') {
        const update = this.jobUpdate(record, {
          status: 'queued',
          dispatchedAt: undefined,
          leaseUntil: undefined,
          updatedAt: new Date(),
        });
        transactItems.push({
          Update: {
            TableName: this.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(
              record,
              '#status = :dispatched'
            ),
            ExpressionAttributeNames: {
              ...update.names,
              '#status': 'status',
            } as Record<string, string>,
            ExpressionAttributeValues: {
              ...update.values,
              ':dispatched': 'dispatched',
            },
          },
        });
      }

      if (transactItems.length === 0) return;
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: transactItems,
          })
        );
        return;
      } catch (error) {
        if (!this.isConflict(error)) throw error;
      }
    }
  }

  async rerouteQueuedJob(input: {
    jobId: string;
    estimatedTime: number;
    partTexts?: string[];
    reason: string;
  }): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(input.jobId);
      if (!record || record.job.status !== 'queued' || record.job.backend !== 'gpu') {
        return false;
      }

      const previousFallback = record.job.metadata?.['gpuFallback'];
      const metadata =
        typeof previousFallback === 'object' &&
        previousFallback !== null &&
        !Array.isArray(previousFallback)
          ? (previousFallback as Record<string, unknown>)
          : {};
      const patch: Partial<VoiceJob> = {
        backend: 'cpu',
        estimatedTime: input.estimatedTime,
        partTexts: input.partTexts,
        metadata: {
          ...(record.job.metadata ?? {}),
          gpuFallback: { ...metadata, reason: input.reason, used: true },
        },
        updatedAt: new Date(),
      };
      const update = this.jobUpdate(record, patch);
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { id: input.jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record, '#status = :queued'),
            ExpressionAttributeNames: {
              ...update.names,
              '#status': 'status',
            },
            ExpressionAttributeValues: {
              ...update.values,
              ':queued': 'queued',
            },
          }),
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async failQueuedJob(input: { jobId: string; error: string }): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(input.jobId);
      if (!record || record.job.status !== 'queued') return false;
      const now = new Date();
      const patch: Partial<VoiceJob> = {
        status: 'failed',
        error: input.error,
        completedAt: now,
        updatedAt: now,
      };
      const settlement = await this.creditSettlement(input.jobId, this.applyPatch(record.job, patch));
      const update = this.jobUpdate(record, settlement ? { ...patch, ...settlement.patch } : patch);
      const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
        {
          Update: {
            TableName: this.tableName,
            Key: { id: input.jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record, '#status = :queued'),
            ExpressionAttributeNames: { ...update.names, '#status': 'status' },
            ExpressionAttributeValues: { ...update.values, ':queued': 'queued' },
          },
        },
      ];
      if (record.job.webSessionId) {
        const releaseLimit = await this.releaseJobLimit(record.job.webSessionId, input.jobId);
        if (releaseLimit) transactItems.push(releaseLimit);
      }
      if (settlement) transactItems.push(...settlement.items);
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: transactItems }));
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async applyEvent(event: JobEvent): Promise<EventApplication> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(event.jobId);
      if (!record) return { outcome: 'not-found' };
      const transition = eventTransition(record.job, event);
      if (!transition) {
        let reason: EventApplication['reason'];
        if (isTerminalStatus(record.job.status)) reason = 'terminal';
        else if (record.job.executionName !== event.executionName)
          reason = 'execution-mismatch';
        else reason = 'stale';
        return { outcome: 'ignored', reason, job: record.job };
      }

      const slot = transition.releaseSlot
        ? await this.getSlot(event.jobId)
        : undefined;
      // `completed` charges the reported duration, `failed` refunds (#115).
      const settlement = transition.releaseSlot
        ? await this.creditSettlement(
            event.jobId,
            this.applyPatch(record.job, transition.patch)
          )
        : null;
      const patch = settlement
        ? { ...transition.patch, ...settlement.patch }
        : transition.patch;
      const update = this.jobUpdate(record, patch);
      const transactItems: NonNullable<
        TransactWriteCommandInput['TransactItems']
      > = [
        {
          Update: {
            TableName: this.tableName,
            Key: { id: event.jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record),
            ExpressionAttributeNames: update.names,
            ExpressionAttributeValues: update.values,
          },
        },
      ];
      if (slot) {
        transactItems.push(this.slotDelete(slot, event.executionName));
        transactItems.push(this.counterRelease(slot));
      }
      if (transition.releaseSlot && record.job.webSessionId) {
        const releaseLimit = await this.releaseJobLimit(
          record.job.webSessionId,
          event.jobId
        );
        if (releaseLimit) transactItems.push(releaseLimit);
      }
      if (settlement) transactItems.push(...settlement.items);
      try {
        await this.client.send(
          new TransactWriteCommand({ TransactItems: transactItems })
        );
        return {
          outcome: 'applied',
          job: this.applyPatch(record.job, patch),
        };
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    // Do not report contention as a stale event: that would silently drop a
    // valid worker update. The caller can retry.
    throw new Error(
      `DynamoDB contention applying event ${event.seq} to job ${event.jobId}`
    );
  }

  async findSweepCandidates(cutoffs: SweepCutoffs): Promise<SweepCandidates> {
    const staleRunning: VoiceJob[] = [];
    for (const status of VOICE_JOB_STATUSES) {
      if (!isWorkerActiveStatus(status)) continue;
      const items = await this.queryAll({
        TableName: this.tableName,
        IndexName: 'status-heartbeat-index',
        KeyConditionExpression: '#status = :status AND #heartbeat <= :before',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#heartbeat': '_heartbeatAtEpoch',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':status': status,
          ':before': this.toEpochSeconds(cutoffs.heartbeatBefore),
        },
      });
      staleRunning.push(
        ...this.liveJobs(items).filter((job) => {
          const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
          return heartbeat.getTime() < cutoffs.heartbeatBefore.getTime();
        })
      );
    }

    const expiredDispatched = this.liveJobs(
      await this.queryAll({
        TableName: this.tableName,
        IndexName: 'status-lease-index',
        KeyConditionExpression: '#status = :status AND #lease <= :before',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#lease': '_leaseUntilEpoch',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':status': 'dispatched',
          ':before': this.toEpochSeconds(cutoffs.leaseBefore),
        },
      })
    );

    const staleQueued = this.liveJobs(
      await this.queryAll({
        TableName: this.tableName,
        IndexName: 'status-queued-index',
        KeyConditionExpression: '#status = :status AND #queued <= :before',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#queued': '_queuedAtEpoch',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':status': 'queued',
          ':before': this.toEpochSeconds(cutoffs.queuedBefore),
        },
      })
    );

    // Every running job, for the per-part and hard-limit checks (#132). A
    // Query per status on the status index: only jobs inside the concurrency
    // caps match, so this stays a handful of items a minute. Capped all the
    // same (the index has no sort key, so in no particular order).
    const limit = activeSweepLimit();
    const active: VoiceJob[] = [];
    let read = 0;
    let truncated = false;
    for (const status of VOICE_JOB_STATUSES) {
      if (!isWorkerActiveStatus(status)) continue;
      const page = await this.queryUpTo(
        {
          TableName: this.tableName,
          IndexName: 'status-index',
          KeyConditionExpression: '#status = :status',
          ExpressionAttributeNames: { '#status': 'status' } as Record<string, string>,
          ExpressionAttributeValues: { ':status': status },
        },
        limit - read
      );
      read += page.items.length;
      active.push(...this.liveJobs(page.items));
      if (page.truncated) {
        truncated = true;
        break;
      }
    }
    if (truncated) this.logger.warn(activeSweepLimitWarning(limit));

    return { staleRunning, expiredDispatched, staleQueued, active };
  }

  async failActiveJob(input: FailActiveJobInput): Promise<boolean> {
    const now = input.now ?? new Date();
    const patch: Partial<VoiceJob> = {
      status: 'failed',
      error: input.error,
      completedAt: now,
      updatedAt: now,
    };
    // The version guard in modifyWithSlot means `shouldFail` was true for
    // exactly the record that gets written.
    return this.modifyWithSlot(input.jobId, patch, (record) =>
      isWorkerActiveStatus(record.status) && input.shouldFail(record)
        ? {
            condition:
              '#status IN (:running, :provisioning, :transcribing, :generating, :uploading)',
            names: { '#status': 'status' },
            values: {
              ':running': 'running',
              ':provisioning': 'provisioning',
              ':transcribing': 'transcribing',
              ':generating': 'generating',
              ':uploading': 'uploading',
            },
          }
        : null
    );
  }

  /**
   * One conditional UpdateItem (#120): `notifiedAt` is set only on a
   * finished job that has none. The write also bumps `_version`, so a
   * version-guarded writer that read the job before the claim retries
   * instead of writing over it. It leaves `status` alone, so the stream
   * record it causes never matches the terminal-transition filter.
   */
  async claimNotification(jobId: string, now: Date = new Date()): Promise<boolean> {
    if (jobId.startsWith(INTERNAL_ID_PREFIX)) return false;
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { id: jobId },
          UpdateExpression: 'SET #notified = :now ADD #version :one',
          ConditionExpression:
            'attribute_exists(id) AND attribute_not_exists(#notified) AND #status IN (:completed, :failed)',
          ExpressionAttributeNames: {
            '#notified': 'notifiedAt',
            '#version': '_version',
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':now': now.toISOString(),
            ':one': 1,
            ':completed': 'completed',
            ':failed': 'failed',
          },
        })
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  /** Removes `notifiedAt` only while it is still this claim's value. */
  async releaseNotification(jobId: string, claimedAt: Date): Promise<void> {
    if (jobId.startsWith(INTERNAL_ID_PREFIX)) return;
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { id: jobId },
          UpdateExpression: 'REMOVE #notified ADD #version :one',
          ConditionExpression: 'attribute_exists(id) AND #notified = :claimed',
          ExpressionAttributeNames: {
            '#notified': 'notifiedAt',
            '#version': '_version',
          },
          ExpressionAttributeValues: {
            ':claimed': claimedAt.toISOString(),
            ':one': 1,
          },
        })
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return;
      throw error;
    }
  }

  async failStaleRunning(input: {
    jobId: string;
    heartbeatBefore: Date;
    error: string;
    now?: Date;
  }): Promise<boolean> {
    const now = input.now ?? new Date();
    const patch: Partial<VoiceJob> = {
      status: 'failed',
      error: input.error,
      completedAt: now,
      updatedAt: now,
    };
    return this.modifyWithSlot(input.jobId, patch, (record) => {
      const heartbeat =
        record.heartbeatAt ?? record.startedAt ?? record.updatedAt;
      return isWorkerActiveStatus(record.status) &&
        heartbeat.getTime() < input.heartbeatBefore.getTime()
        ? {
            condition:
              '#status IN (:running, :provisioning, :transcribing, :generating, :uploading) AND #heartbeat < :before',
            names: {
              '#status': 'status',
              '#heartbeat': '_heartbeatAtEpoch',
            },
            values: {
              ':running': 'running',
              ':provisioning': 'provisioning',
              ':transcribing': 'transcribing',
              ':generating': 'generating',
              ':uploading': 'uploading',
              ':before': this.toEpochSeconds(input.heartbeatBefore),
            },
          }
        : null;
    });
  }

  async requeueExpiredDispatch(input: {
    jobId: string;
    leaseBefore: Date;
    now?: Date;
  }): Promise<boolean> {
    const now = input.now ?? new Date();
    const patch: Partial<VoiceJob> = {
      status: 'queued',
      dispatchedAt: undefined,
      leaseUntil: undefined,
      updatedAt: now,
    };
    return this.modifyWithSlot(input.jobId, patch, (record) =>
      record.status === 'dispatched' &&
      record.leaseUntil !== undefined &&
      record.leaseUntil.getTime() <= input.leaseBefore.getTime()
        ? {
            condition: '#status = :dispatched AND #lease <= :before',
            names: { '#status': 'status', '#lease': '_leaseUntilEpoch' },
            values: {
              ':dispatched': 'dispatched',
              ':before': this.toEpochSeconds(input.leaseBefore),
            },
          }
        : null
    );
  }

  async markQueuedPublished(input: {
    jobId: string;
    publishedAt: Date;
    now?: Date;
  }): Promise<boolean> {
    const patch: Partial<VoiceJob> = {
      lastQueuedPublishAt: input.publishedAt,
      updatedAt: input.now ?? new Date(),
    };
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(input.jobId);
      if (!record || record.job.status !== 'queued') return false;
      const update = this.jobUpdate(record, patch);
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { id: input.jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record, '#status = :queued'),
            ExpressionAttributeNames: {
              ...update.names,
              '#status': 'status',
            } as Record<string, string>,
            ExpressionAttributeValues: {
              ...update.values,
              ':queued': 'queued',
            },
          })
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  async releaseTerminalSlots(): Promise<number> {
    const items = await this.scanAll({
      TableName: this.tableName,
      FilterExpression: 'begins_with(#id, :prefix)',
      ExpressionAttributeNames: { '#id': 'id' } as Record<string, string>,
      ExpressionAttributeValues: { ':prefix': SLOT_PREFIX },
    });
    let freed = 0;
    for (const item of items) {
      const slot = this.deserializeSlot(item);
      if (!slot) continue;
      const job = await this.get(slot.jobId);
      if (job && !isTerminalStatus(job.status)) continue;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
        const current = await this.getSlot(slot.jobId);
        if (!current) break;
        try {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                this.slotDelete(current),
                this.counterRelease(current),
              ],
            })
          );
          freed += 1;
          break;
        } catch (error) {
          if (!this.isConflict(error)) throw error;
        }
      }
    }
    return freed;
  }

  async getCreditBalances(ids: string[]): Promise<CreditBalance[]> {
    // Strongly consistent single-item reads: at most two balances per clone.
    return Promise.all(
      ids.map(async (id) => {
        const res = await this.client.send(
          new GetCommand({
            TableName: this.tableName,
            Key: { id: this.creditId(id) },
            ConsistentRead: true,
          })
        );
        return this.deserializeBalance(id, (res.Item ?? {}) as AttributeMap);
      })
    );
  }

  private deserializeBalance(id: string, item: AttributeMap): CreditBalance {
    const claimedBy = this.stringValue(item['claimedBy']);
    const granted = this.numberValue(item['granted']);
    const grants = Array.isArray(item['grants'])
      ? (item['grants'] as unknown[]).flatMap((entry): CreditGrant[] => {
          const grant = entry as Record<string, unknown> | null;
          const seconds = this.numberValue(grant?.['seconds']);
          const grantedBy = this.stringValue(grant?.['grantedBy']);
          const at = this.stringValue(grant?.['at']);
          const note = this.stringValue(grant?.['note']);
          return seconds !== undefined && grantedBy && at
            ? [{ seconds, grantedBy, at, ...(note ? { note } : {}) }]
            : [];
        })
      : [];
    return {
      id,
      usedSeconds: this.numberValue(item['used']) ?? 0,
      ...(claimedBy ? { claimedBy } : {}),
      ...(granted ? { grantedSeconds: granted } : {}),
      ...(grants.length ? { grants } : {}),
    };
  }

  /**
   * One unconditional update on the balance item (#117): `granted` grows by
   * the grant, and the grant joins the `grants` list with its note. The item
   * keeps the TTL of its day, so the grant record lives as long as the
   * balance it raised; the API also logs every grant.
   */
  async grantCredits(input: GrantCreditsInput): Promise<CreditBalance> {
    const grant: CreditGrant = {
      seconds: input.seconds,
      ...(input.note ? { note: input.note } : {}),
      grantedBy: input.grantedBy,
      at: (input.now ?? new Date()).toISOString(),
    };
    let res;
    try {
      res = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { id: this.creditId(input.account.id) },
          UpdateExpression:
            'SET #expiresAt = if_not_exists(#expiresAt, :expiresAt), ' +
            '#grants = list_append(if_not_exists(#grants, :empty), :grant) ' +
            'ADD #granted :seconds',
          // The list stays small: at most MAX_GRANTS_PER_BALANCE a day.
          ConditionExpression:
            'attribute_not_exists(#grants) OR size(#grants) < :maxGrants',
          ExpressionAttributeNames: {
            '#expiresAt': 'expiresAt',
            '#grants': 'grants',
            '#granted': 'granted',
          },
          ExpressionAttributeValues: {
            ':expiresAt': this.toEpochSeconds(input.account.expiresAt),
            ':empty': [],
            ':grant': [grant],
            ':seconds': input.seconds,
            ':maxGrants': MAX_GRANTS_PER_BALANCE,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new GrantLimitError();
      }
      throw error;
    }
    return this.deserializeBalance(
      input.account.id,
      (res.Attributes ?? {}) as AttributeMap
    );
  }

  /**
   * Each day's totals item and its DAILY_USAGE_BUCKETS per-user buckets, read
   * with BatchGetItem (30 days = 510 keys = 6 calls), never a scan.
   */
  async getDailyUsage(days: string[]): Promise<DailyUsage[]> {
    const ids = days.flatMap((day) => [
      this.usageTotalsId(day),
      ...Array.from({ length: DAILY_USAGE_BUCKETS }, (_, bucket) =>
        this.usageBucketId(day, bucket)
      ),
    ]);
    const items = new Map<string, AttributeMap>();
    for (const item of await this.batchGet([...new Set(ids)])) {
      const id = this.stringValue(item['id']);
      if (id) items.set(id, item);
    }
    return days.map((day) => {
      const totals = items.get(this.usageTotalsId(day)) ?? {};
      const users: Record<string, number> = {};
      for (let bucket = 0; bucket < DAILY_USAGE_BUCKETS; bucket += 1) {
        const item = items.get(this.usageBucketId(day, bucket)) ?? {};
        for (const [key, value] of Object.entries(item)) {
          const seconds = this.numberValue(value);
          if (key.startsWith(USAGE_USER_PREFIX) && seconds !== undefined) {
            users[key.slice(USAGE_USER_PREFIX.length)] = seconds;
          }
        }
      }
      const enhanceSeconds = this.numberValue(totals['enhanceSeconds']);
      return {
        day,
        accountSeconds: this.numberValue(totals['accountSeconds']) ?? 0,
        anonymousSeconds: this.numberValue(totals['anonymousSeconds']) ?? 0,
        ...(enhanceSeconds !== undefined ? { enhanceSeconds } : {}),
        users,
      };
    });
  }

  /** BatchGetItem in chunks of 100, retrying unprocessed keys. */
  private async batchGet(ids: string[]): Promise<AttributeMap[]> {
    const found: AttributeMap[] = [];
    for (let start = 0; start < ids.length; start += BATCH_GET_MAX_KEYS) {
      let keys: AttributeMap[] = ids
        .slice(start, start + BATCH_GET_MAX_KEYS)
        .map((id) => ({ id }));
      for (let attempt = 0; keys.length > 0; attempt += 1) {
        if (attempt >= MAX_RETRIES) {
          throw new Error('DynamoDB left usage keys unprocessed after retries');
        }
        if (attempt > 0) await this.waitBeforeRetry(attempt);
        const res = await this.client.send(
          new BatchGetCommand({
            RequestItems: { [this.tableName]: { Keys: keys } },
          })
        );
        found.push(...((res.Responses?.[this.tableName] ?? []) as AttributeMap[]));
        keys = (res.UnprocessedKeys?.[this.tableName]?.Keys ?? []) as AttributeMap[];
      }
    }
    return found;
  }

  /**
   * Remove the user's `u:<sub>` entry from each listed day's bucket (#116).
   * One conditional UpdateItem per day; a day with no bucket item is skipped
   * rather than created.
   */
  async deleteUserUsage(ownerSub: string, days: string[]): Promise<void> {
    const bucket = usageBucketOf(ownerSub);
    await Promise.all(
      days.map(async (day) => {
        try {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { id: this.usageBucketId(day, bucket) },
              UpdateExpression: 'REMOVE #user',
              ConditionExpression: 'attribute_exists(id)',
              ExpressionAttributeNames: {
                '#user': `${USAGE_USER_PREFIX}${ownerSub}`,
              },
            })
          );
        } catch (error) {
          if (error instanceof ConditionalCheckFailedException) return;
          throw error;
        }
      })
    );
  }

  async setOwnerDisabled(ownerSub: string, disabled: boolean): Promise<void> {
    if (disabled) {
      // No TTL: the marker lasts until an admin enables the account.
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            id: this.disabledId(ownerSub),
            disabledAt: new Date().toISOString(),
          },
        })
      );
    } else {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { id: this.disabledId(ownerSub) },
        })
      );
    }
  }

  async isOwnerDisabled(ownerSub: string): Promise<boolean> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: this.disabledId(ownerSub) },
        ConsistentRead: true,
        ProjectionExpression: 'id',
      })
    );
    return Boolean(res.Item);
  }

  /**
   * Fail a job only while it is still queued (#117). The write is guarded by
   * `#status = :queued` and the record's version, and carries the credit
   * refund and the per-tab limit release in the same transaction. A job
   * the dispatcher reserved in the meantime fails the condition: the retry
   * re-reads it, sees it is no longer queued, and leaves it alone.
   */
  async cancelQueuedJob(
    jobId: string,
    error: string,
    now: Date = new Date()
  ): Promise<VoiceJob | null> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record || record.job.status !== 'queued') return null;
      let patch: Partial<VoiceJob> = {
        status: 'failed',
        error,
        completedAt: now,
        updatedAt: now,
      };
      const releaseLimit = record.job.webSessionId
        ? await this.releaseJobLimit(record.job.webSessionId, jobId)
        : null;
      const settlement = await this.creditSettlement(
        jobId,
        this.applyPatch(record.job, patch)
      );
      if (settlement) patch = { ...patch, ...settlement.patch };
      const update = this.jobUpdate(record, patch);
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: { id: jobId },
                  UpdateExpression: update.expression,
                  ConditionExpression: this.jobCondition(
                    record,
                    '#status = :queued'
                  ),
                  ExpressionAttributeNames: {
                    ...update.names,
                    '#status': 'status',
                  } as Record<string, string>,
                  ExpressionAttributeValues: {
                    ...update.values,
                    ':queued': 'queued',
                  },
                },
              },
              ...(releaseLimit ? [releaseLimit] : []),
              ...(settlement?.items ?? []),
            ],
          })
        );
        return this.applyPatch(record.job, patch);
      } catch (caught) {
        if (this.isConflict(caught)) {
          await this.waitBeforeRetry(attempt);
          continue;
        }
        throw caught;
      }
    }
    // Still contended after every retry: report it as not cancelled.
    return null;
  }

  /**
   * Newest jobs across every caller (#117), without a Scan: one Query per
   * job status on `status-queued-index` (range `_queuedAtEpoch`, the
   * creation or last publish time), newest first and limited to `limit`
   * items each, then merged by creation time.
   */
  async listRecentJobs(limit: number): Promise<VoiceJob[]> {
    if (limit <= 0) return [];
    const perStatus = await Promise.all(
      VOICE_JOB_STATUSES.map(async (status) => {
        const res = await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            IndexName: 'status-queued-index',
            KeyConditionExpression: '#status = :status',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':status': status },
            ScanIndexForward: false,
            Limit: limit,
          })
        );
        return this.liveJobs((res.Items ?? []) as AttributeMap[]);
      })
    );
    return perStatus
      .flat()
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
      )
      .slice(0, limit);
  }

  async deleteCreditBalances(ids: string[]): Promise<{ inUse: string[] }> {
    const inUse: string[] = [];
    for (const id of ids) {
      try {
        // A settlement removes its job from `holds`, and DynamoDB drops the
        // attribute once the set is empty: no `holds` means nothing open.
        await this.client.send(
          new DeleteCommand({
            TableName: this.tableName,
            Key: { id: this.creditId(id) },
            ConditionExpression: 'attribute_not_exists(#holds)',
            ExpressionAttributeNames: { '#holds': 'holds' },
          })
        );
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        inUse.push(id);
      }
    }
    return { inUse };
  }

  /**
   * Step one moves the session's spent seconds to the account exactly once:
   * the session balance gains `claimedBy` on the condition that it had none
   * and its `used` and open holds are unchanged since it was read, in the
   * same transaction as the account's `ADD` and the re-pointing of every
   * hold still charged to the session. A reserve racing this either commits
   * first (and fails the claim's condition, which retries) or fails its own
   * `attribute_not_exists(claimedBy)` condition. Step two gives the session's unowned jobs the owner; it is
   * idempotent, so a repeated claim only picks up jobs it missed.
   */
  async claimWebSession(
    input: ClaimWebSessionInput
  ): Promise<ClaimWebSessionResult> {
    let transferredSeconds = 0;
    let transferred = false;
    let alreadyClaimed = false;
    for (let attempt = 0; attempt < MAX_RETRIES && !transferred; attempt += 1) {
      const res = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { id: this.creditId(input.sessionAccountId) },
          ConsistentRead: true,
        })
      );
      const session = res.Item as AttributeMap | undefined;
      const claimedBy = this.stringValue(session?.['claimedBy']);
      if (claimedBy && claimedBy !== input.ownerSub) {
        return { outcome: 'claimed-by-other' };
      }
      if (claimedBy) {
        alreadyClaimed = true;
        break;
      }

      const used = this.numberValue(session?.['used']);
      // Every open reservation on the session, from the strongly read
      // balance item itself: a reserve adds its job ID in the same write as
      // its seconds, and a settlement removes it. The job index is
      // eventually consistent and would miss a clone submitted just now.
      const holdIds = this.stringSet(session?.['holds']);
      const found = await Promise.all(holdIds.map((jobId) => this.getHold(jobId)));
      if (found.some((hold) => hold === null)) {
        // Settled since the balance was read: read both again.
        await this.waitBeforeRetry(attempt);
        continue;
      }
      const holds = (found as HoldRecord[]).filter((hold) =>
        hold.accounts.some((account) => account.id === input.sessionAccountId)
      );
      const owner: HoldAccount = {
        id: input.ownerAccount.id,
        expiresAt: this.toEpochSeconds(input.ownerAccount.expiresAt),
      };
      const seconds = Math.max(0, used ?? 0);
      const unchanged = [
        'attribute_not_exists(#claimed)',
        used === undefined ? 'attribute_not_exists(#used)' : '#used = :used',
        holdIds.length === 0
          ? 'attribute_not_exists(#holds)'
          : 'size(#holds) = :holdCount',
      ].join(' AND ');
      const items: TransactItem[] = [
        {
          Update: {
            TableName: this.tableName,
            Key: { id: this.creditId(input.sessionAccountId) },
            // The session keeps `used`, so its anonymous allowance stays
            // spent; its holds now belong to the account.
            UpdateExpression:
              'SET #claimed = :owner, #expiresAt = if_not_exists(#expiresAt, :expiresAt) REMOVE #holds',
            ConditionExpression: unchanged,
            ExpressionAttributeNames: {
              '#claimed': 'claimedBy',
              '#expiresAt': 'expiresAt',
              '#used': 'used',
              '#holds': 'holds',
            },
            ExpressionAttributeValues: {
              ':owner': input.ownerSub,
              ':expiresAt': this.toEpochSeconds(input.sessionExpiresAt),
              ...(used === undefined ? {} : { ':used': used }),
              ...(holdIds.length === 0 ? {} : { ':holdCount': holdIds.length }),
            },
          },
        },
        ...(seconds > 0 || holds.length > 0
          ? [
              this.creditAdd(owner, seconds, {
                add: holds.map((hold) => hold.jobId),
              }),
            ]
          : []),
        ...holds.map((hold) =>
          this.holdRepoint(hold, input.sessionAccountId, owner)
        ),
      ];
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: items }));
        transferredSeconds = seconds;
        transferred = true;
      } catch (error) {
        if (!this.isConflict(error)) throw error;
        await this.waitBeforeRetry(attempt);
      }
    }
    if (!transferred && !alreadyClaimed) {
      throw new Error(
        `DynamoDB contention claiming web session ${input.webSessionId}`
      );
    }

    // Step two never undoes step one: a job that can't be given the owner now
    // is reported as incomplete instead of failing the claim, and a repeat
    // claim (the web app retries) picks it up.
    let moved = 0;
    let complete = true;
    let jobs: VoiceJob[] = [];
    try {
      jobs = this.liveJobs(await this.queryWebSessionJobs(input.webSessionId));
    } catch (error) {
      this.logger.warn(
        `Listing web session ${input.webSessionId} jobs to claim failed: ${String(error)}`
      );
      complete = false;
    }
    for (const job of jobs) {
      if (job.ownerSub) continue;
      try {
        const result = await this.giveOwner(job.id, input.ownerSub);
        if (result === 'moved') moved += 1;
        if (result === 'contended') complete = false;
      } catch (error) {
        this.logger.warn(
          `Giving job ${job.id} its owner failed: ${String(error)}`
        );
        complete = false;
      }
    }
    return { outcome: 'claimed', jobs: moved, transferredSeconds, complete };
  }

  async settleTerminalCredits(): Promise<number> {
    const holds = await this.queryAll({
      TableName: this.tableName,
      IndexName: 'status-index',
      KeyConditionExpression: '#status = :status',
      ExpressionAttributeNames: { '#status': 'status' } as Record<string, string>,
      ExpressionAttributeValues: { ':status': HOLD_STATUS },
    });
    let settled = 0;
    for (const item of holds) {
      const jobId = this.stringValue(item['jobId']);
      if (jobId && (await this.settleOrphanHold(jobId))) settled += 1;
    }
    return settled;
  }

  /** Claim one part of a split clone; only one task can win each part. */
  async claimPart(
    jobId: string,
    ownerId: string,
    part: number
  ): Promise<boolean> {
    const now = new Date();
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record) return false;
      const job = record.job;
      const claims = { ...(job.partClaims ?? {}) };
      const key = String(part);
      const texts = job.partTexts ?? [];
      if (
        isTerminalStatus(job.status) ||
        part < 0 ||
        part >= texts.length ||
        claims[key] !== undefined ||
        (job.executionName !== undefined && job.executionName !== ownerId) ||
        (job.executionName === undefined &&
          job.status !== 'queued' &&
          job.status !== 'dispatched')
      ) {
        return false;
      }

      claims[key] = now.toISOString();
      const patch: Partial<VoiceJob> = {
        partClaims: claims,
        heartbeatAt: now,
        updatedAt: now,
      };
      if (job.status === 'queued' || job.status === 'dispatched') {
        patch.status = 'running';
        patch.executionName = ownerId;
        if (!job.startedAt) patch.startedAt = now;
      }

      const update = this.jobUpdate(record, patch);
      const condition =
        'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#claims.#part)';
      const names = {
        ...update.names,
        '#claims': 'partClaims',
        '#part': key,
      };
      const slot = await this.getSlot(jobId);
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: { id: jobId },
                  UpdateExpression: update.expression,
                  ConditionExpression: condition,
                  ExpressionAttributeNames: names as Record<string, string>,
                  ExpressionAttributeValues: {
                    ...update.values,
                    ':expected': record.version,
                  },
                },
              },
              ...(slot ? [this.slotOwnerUpdate(slot, ownerId)] : []),
            ],
          })
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  /** Record a finished part; true only for the task elected to join them. */
  async recordPartOutput(
    jobId: string,
    part: number,
    outputFile: string
  ): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record || isTerminalStatus(record.job.status)) return false;
      const job = record.job;
      const outputs = { ...(job.partOutputs ?? {}) };
      const key = String(part);
      if (outputs[key] !== undefined) return false;
      outputs[key] = outputFile;

      const count = job.partTexts?.length ?? Object.keys(outputs).length;
      const elected =
        Object.keys(outputs).length >= count && job.assembledBy === undefined;
      const patch: Partial<VoiceJob> = {
        partOutputs: outputs,
        ...(elected ? { assembledBy: part } : {}),
      };
      const update = this.jobUpdate(record, patch);
      const condition = elected
        ? 'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#outputs.#part) AND attribute_not_exists(#assembled)'
        : 'attribute_exists(id) AND #version = :expected AND attribute_not_exists(#outputs.#part)';
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: condition,
            ExpressionAttributeNames: {
              ...update.names,
              '#outputs': 'partOutputs',
              '#part': key,
              ...(elected ? { '#assembled': 'assembledBy' } : {}),
            },
            ExpressionAttributeValues: {
              ...update.values,
              ':expected': record.version,
            },
          })
        );
        return elected;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  private async modifyWithSlot(
    jobId: string,
    patch: Partial<VoiceJob>,
    decide: (job: VoiceJob) => {
      condition: string;
      names: Record<string, string>;
      values: Record<string, unknown>;
    } | null
  ): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record) return false;
      const extra = decide(record.job);
      if (!extra) return false;
      const settlement =
        patch.status !== undefined &&
        isTerminalStatus(patch.status) &&
        !isTerminalStatus(record.job.status)
          ? await this.creditSettlement(jobId, this.applyPatch(record.job, patch))
          : null;
      const update = this.jobUpdate(
        record,
        settlement ? { ...patch, ...settlement.patch } : patch
      );
      const slot = await this.getSlot(jobId);
      const transactItems: NonNullable<
        TransactWriteCommandInput['TransactItems']
      > = [
        {
          Update: {
            TableName: this.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record, extra.condition),
            ExpressionAttributeNames: {
              ...update.names,
              ...extra.names,
            } as Record<string, string>,
            ExpressionAttributeValues: {
              ...update.values,
              ...extra.values,
            },
          },
        },
      ];
      if (slot) {
        transactItems.push(this.slotDelete(slot));
        transactItems.push(this.counterRelease(slot));
      }
      if (
        patch.status === 'failed' &&
        isWebJobActive(record.job.status) &&
        record.job.webSessionId
      ) {
        const releaseLimit = await this.releaseJobLimit(
          record.job.webSessionId,
          jobId
        );
        if (releaseLimit) transactItems.push(releaseLimit);
      }
      if (settlement) transactItems.push(...settlement.items);
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: transactItems,
          })
        );
        return true;
      } catch (error) {
        if (this.isConflict(error)) continue;
        throw error;
      }
    }
    return false;
  }

  private creditId(accountId: string): string {
    return `${CREDIT_PREFIX}${accountId}`;
  }

  private holdId(jobId: string): string {
    return `${HOLD_PREFIX}${jobId}`;
  }

  private async getHold(jobId: string): Promise<HoldRecord | null> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: this.holdId(jobId) },
        ConsistentRead: true,
      })
    );
    const item = res.Item as AttributeMap | undefined;
    const seconds = this.numberValue(item?.['seconds']);
    if (!item || seconds === undefined) return null;
    const accounts = Array.isArray(item['accounts'])
      ? (item['accounts'] as unknown[]).flatMap((entry) => {
          const account = entry as Record<string, unknown> | null;
          const id = this.stringValue(account?.['id']);
          const expiresAt = this.numberValue(account?.['expiresAt']);
          return id && expiresAt !== undefined ? [{ id, expiresAt }] : [];
        })
      : [];
    return {
      jobId,
      seconds,
      accounts,
      version: this.numberValue(item['version']) ?? 1,
    };
  }

  private holdPut(
    jobId: string,
    seconds: number,
    accounts: CreditAccount[]
  ): TransactItem {
    return {
      Put: {
        TableName: this.tableName,
        Item: {
          id: this.holdId(jobId),
          jobId,
          status: HOLD_STATUS,
          seconds,
          accounts: accounts.map((account) => ({
            id: account.id,
            expiresAt: this.toEpochSeconds(account.expiresAt),
          })),
          version: 1,
          expiresAt: this.toEpochSeconds(new Date(Date.now() + HOLD_TTL_MS)),
        },
        ConditionExpression: 'attribute_not_exists(id)',
      },
    };
  }

  /** Deleting the hold is what makes a settlement happen only once. */
  private holdDelete(hold: HoldRecord): TransactItem {
    return {
      Delete: {
        TableName: this.tableName,
        Key: { id: this.holdId(hold.jobId) },
        ConditionExpression: 'attribute_exists(id) AND #version = :expected',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expected': hold.version },
      },
    };
  }

  private holdRepoint(
    hold: HoldRecord,
    fromId: string,
    to: HoldAccount
  ): TransactItem {
    return {
      Update: {
        TableName: this.tableName,
        Key: { id: this.holdId(hold.jobId) },
        UpdateExpression: 'SET #accounts = :accounts, #version = :next',
        ConditionExpression: 'attribute_exists(id) AND #version = :expected',
        ExpressionAttributeNames: {
          '#accounts': 'accounts',
          '#version': 'version',
        },
        ExpressionAttributeValues: {
          ':accounts': hold.accounts.map((account) =>
            account.id === fromId ? to : account
          ),
          ':next': hold.version + 1,
          ':expected': hold.version,
        },
      },
    };
  }

  /**
   * Reserve `seconds` for `jobId`, refusing if the balance no longer has
   * room for them or was claimed by an account. The job ID joins the
   * balance's `holds` set in the same write, so a claim can find every open
   * reservation with one strongly consistent read.
   */
  private creditReserve(
    account: CreditAccount,
    seconds: number,
    jobId: string,
    /**
     * Seconds granted on the balance (#117) when it was read. Grants only
     * ever grow, so a grant landing after the read can only make this
     * condition stricter than it needs to be (and the caller retries).
     */
    grantedSeconds = 0
  ): TransactItem {
    const limited = account.allowanceSeconds !== undefined;
    return {
      Update: {
        TableName: this.tableName,
        Key: { id: this.creditId(account.id) },
        UpdateExpression:
          'SET #expiresAt = if_not_exists(#expiresAt, :expiresAt) ADD #used :seconds, #holds :hold',
        ConditionExpression: limited
          ? 'attribute_not_exists(#claimed) AND (attribute_not_exists(#used) OR #used <= :max)'
          : 'attribute_not_exists(#claimed)',
        ExpressionAttributeNames: {
          '#used': 'used',
          '#expiresAt': 'expiresAt',
          '#holds': 'holds',
          '#claimed': 'claimedBy',
        },
        ExpressionAttributeValues: {
          ':seconds': seconds,
          ':hold': new Set([jobId]),
          ':expiresAt': this.toEpochSeconds(account.expiresAt),
          ...(limited
            ? {
                ':max':
                  (account.allowanceSeconds ?? 0) + grantedSeconds - seconds,
              }
            : {}),
        },
      },
    };
  }

  /**
   * Unconditional adjustment: settlements, refunds and claim transfers.
   * `holds` adds or removes job IDs from the balance's open-hold set.
   */
  private creditAdd(
    account: HoldAccount,
    seconds: number,
    holds: { add?: string[]; remove?: string[] } = {}
  ): TransactItem {
    const add = [
      ...(seconds !== 0 ? ['#used :seconds'] : []),
      ...(holds.add?.length ? ['#holds :add'] : []),
    ];
    const remove = holds.remove?.length ? ' DELETE #holds :remove' : '';
    const usesHolds = Boolean(holds.add?.length || holds.remove?.length);
    return {
      Update: {
        TableName: this.tableName,
        Key: { id: this.creditId(account.id) },
        UpdateExpression:
          'SET #expiresAt = if_not_exists(#expiresAt, :expiresAt)' +
          (add.length ? ` ADD ${add.join(', ')}` : '') +
          remove,
        ExpressionAttributeNames: {
          '#expiresAt': 'expiresAt',
          ...(seconds !== 0 ? { '#used': 'used' } : {}),
          ...(usesHolds ? { '#holds': 'holds' } : {}),
        },
        ExpressionAttributeValues: {
          ':expiresAt': account.expiresAt,
          ...(seconds !== 0 ? { ':seconds': seconds } : {}),
          ...(holds.add?.length ? { ':add': new Set(holds.add) } : {}),
          ...(holds.remove?.length ? { ':remove': new Set(holds.remove) } : {}),
        },
      },
    };
  }

  /**
   * Delete the hold and adjust every balance it was charged to. Each
   * balance is written even when the charge equals the reservation, to
   * drop the job from its open-hold set.
   */
  private settlementItems(
    hold: HoldRecord,
    charged: number,
    enhance = false
  ): TransactItem[] {
    const delta = charged - hold.seconds;
    return [
      this.holdDelete(hold),
      ...hold.accounts.map((account) =>
        this.creditAdd(account, delta, { remove: [hold.jobId] })
      ),
      ...(charged > 0 ? this.usageAdd(hold, charged, enhance) : []),
    ];
  }

  /**
   * Add a settled charge to today's usage (#117), in the same transaction as
   * the settlement, so it counts exactly once: the day's totals item, and
   * for a signed-in user also their hash bucket. Both items stay bounded
   * (see DAILY_USAGE_BUCKETS), so a settlement never fails on item size.
   * They are written once per finished clone, which the global concurrency
   * caps keep to a handful a minute; a rare conflict just retries.
   */
  private usageAdd(hold: HoldRecord, charged: number, enhance = false): TransactItem[] {
    const now = new Date();
    const day = usageDay(now);
    const { scope, ownerSub } = creditUsageOf(
      hold.accounts.map((account) => account.id)
    );
    const dayStart = Date.parse(`${day}T00:00:00.000Z`);
    const expiresAt = this.toEpochSeconds(
      new Date(dayStart + (1 + DAILY_USAGE_TTL_DAYS) * DAY_MS)
    );
    const items: TransactItem[] = [
      {
        Update: {
          TableName: this.tableName,
          Key: { id: this.usageTotalsId(day) },
          UpdateExpression:
            'SET #day = :day, #expiresAt = if_not_exists(#expiresAt, :expiresAt) ' +
            // Enhancement charges (#162) also count in their own total.
            (enhance ? 'ADD #scope :seconds, #enhance :seconds' : 'ADD #scope :seconds'),
          ExpressionAttributeNames: {
            '#day': 'day',
            '#expiresAt': 'expiresAt',
            '#scope': scope === 'account' ? 'accountSeconds' : 'anonymousSeconds',
            ...(enhance ? { '#enhance': 'enhanceSeconds' } : {}),
          },
          ExpressionAttributeValues: {
            ':day': day,
            ':expiresAt': expiresAt,
            ':seconds': charged,
          },
        },
      },
    ];
    if (ownerSub) {
      items.push({
        Update: {
          TableName: this.tableName,
          Key: { id: this.usageBucketId(day, usageBucketOf(ownerSub)) },
          UpdateExpression:
            'SET #day = :day, #expiresAt = if_not_exists(#expiresAt, :expiresAt) ' +
            'ADD #user :seconds',
          ExpressionAttributeNames: {
            '#day': 'day',
            '#expiresAt': 'expiresAt',
            '#user': `${USAGE_USER_PREFIX}${ownerSub}`,
          },
          ExpressionAttributeValues: {
            ':day': day,
            ':expiresAt': expiresAt,
            ':seconds': charged,
          },
        },
      });
    }
    return items;
  }

  private usageTotalsId(day: string): string {
    return `${USAGE_PREFIX}${day}`;
  }

  private usageBucketId(day: string, bucket: number): string {
    return `${USAGE_PREFIX}${day}:b${String(bucket).padStart(2, '0')}`;
  }

  private disabledId(ownerSub: string): string {
    return `${DISABLED_PREFIX}${ownerSub}`;
  }

  /**
   * The writes that settle a job's reservation, to add to the transaction
   * that makes it terminal or deletes it, and the `credits` field to write
   * on the job. Null when the job holds no credits (or already settled).
   */
  private async creditSettlement(
    jobId: string,
    jobAfter: VoiceJob | null
  ): Promise<CreditSettlement | null> {
    const hold = await this.getHold(jobId);
    if (!hold) return null;
    const charged = creditChargeFor(jobAfter, hold.seconds);
    return {
      items: this.settlementItems(hold, charged, isEnhanceJob(jobAfter)),
      patch: {
        credits: { reservedSeconds: hold.seconds, chargedSeconds: charged },
      },
    };
  }

  /** Settle one hold left behind by a direct worker write or a lost job. */
  private async settleOrphanHold(jobId: string): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const hold = await this.getHold(jobId);
      if (!hold) return false;
      const record = await this.getJobRecord(jobId);
      if (record && !isTerminalStatus(record.job.status)) return false;
      const charged = creditChargeFor(record?.job ?? null, hold.seconds);
      const items = this.settlementItems(hold, charged, isEnhanceJob(record?.job));
      if (record) {
        const update = this.jobUpdate(record, {
          credits: { reservedSeconds: hold.seconds, chargedSeconds: charged },
        });
        items.unshift({
          Update: {
            TableName: this.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(record),
            ExpressionAttributeNames: update.names,
            ExpressionAttributeValues: update.values,
          },
        });
      }
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: items }));
        return true;
      } catch (error) {
        if (!this.isConflict(error)) throw error;
      }
    }
    return false;
  }

  /**
   * Give an unowned job an owner and the owned-job record TTL (#115).
   * `skipped`: gone or already owned. `contended`: the job kept changing
   * (a running clone writes progress), so try again on the next claim.
   */
  private async giveOwner(
    jobId: string,
    ownerSub: string
  ): Promise<'moved' | 'skipped' | 'contended'> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const record = await this.getJobRecord(jobId);
      if (!record || record.job.ownerSub) return 'skipped';
      const update = this.jobUpdate(record, {
        ownerSub,
        expiresAt: new Date(
          record.job.createdAt.getTime() + OWNED_VOICE_JOB_TTL_MS
        ),
        updatedAt: new Date(),
      });
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { id: jobId },
            UpdateExpression: update.expression,
            ConditionExpression: this.jobCondition(
              record,
              'attribute_not_exists(#owner)'
            ),
            ExpressionAttributeNames: {
              ...update.names,
              '#owner': 'ownerSub',
            },
            ExpressionAttributeValues: update.values,
          })
        );
        return 'moved';
      } catch (error) {
        if (!this.isConflict(error)) throw error;
        await this.waitBeforeRetry(attempt);
      }
    }
    return 'contended';
  }

  private slotId(jobId: string): string {
    return `${SLOT_PREFIX}${jobId}`;
  }

  private async getSlot(jobId: string): Promise<SlotRecord | null> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: this.slotId(jobId) },
        ConsistentRead: true,
      })
    );
    return res.Item ? this.deserializeSlot(res.Item as AttributeMap) : null;
  }

  private deserializeSlot(item: AttributeMap): SlotRecord | null {
    const jobId = this.stringValue(item['jobId']);
    const rawLease = item['leaseUntil'];
    if (!jobId || rawLease === undefined) return null;
    const leaseUntil =
      typeof rawLease === 'number'
        ? new Date(rawLease * 1000)
        : new Date(String(rawLease));
    return {
      jobId,
      leaseUntil,
      backend: item['backend'] === 'gpu' ? 'gpu' : 'cpu',
      tasks: this.numberValue(item['tasks']) ?? 1,
      ...(typeof item['executionName'] === 'string'
        ? { executionName: item['executionName'] }
        : {}),
      version: this.numberValue(item['version']) ?? 1,
    };
  }

  private slotDelete(
    slot: SlotRecord,
    owner?: string
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    const names: AttributeMap = { '#version': 'version' };
    const values: AttributeMap = { ':expected': slot.version };
    let condition = 'attribute_exists(id) AND #version = :expected';
    if (owner) {
      names['#owner'] = 'executionName';
      values[':owner'] = owner;
      condition += ' AND (attribute_not_exists(#owner) OR #owner = :owner)';
    }
    return {
      Delete: {
        TableName: this.tableName,
        Key: { id: this.slotId(slot.jobId) },
        ConditionExpression: condition,
        ExpressionAttributeNames: names as Record<string, string>,
        ExpressionAttributeValues: values,
      },
    };
  }

  private slotOwnerUpdate(
    slot: SlotRecord,
    owner: string
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.tableName,
        Key: { id: this.slotId(slot.jobId) },
        UpdateExpression:
          'SET #owner = :owner, #version = :next, leaseUntil = :lease',
        ConditionExpression:
          '#version = :expected AND (attribute_not_exists(#owner) OR #owner = :current)',
        ExpressionAttributeNames: {
          '#owner': 'executionName',
          '#version': 'version',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':owner': owner,
          ':current': owner,
          ':next': slot.version + 1,
          ':expected': slot.version,
          ':lease': slot.leaseUntil.toISOString(),
        },
      },
    };
  }

  private async counterValue(backend: 'cpu' | 'gpu'): Promise<number> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID },
        ConsistentRead: true,
      })
    );
    return this.numberValue(res.Item?.['tasks']) ?? 0;
  }

  private counterReserve(
    backend: 'cpu' | 'gpu',
    tasks: number,
    cap: number
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.tableName,
        Key: {
          id: backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID,
        },
        UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :tasks',
        ConditionExpression: 'attribute_not_exists(#count) OR #count <= :limit',
        ExpressionAttributeNames: { '#count': 'tasks' } as Record<
          string,
          string
        >,
        ExpressionAttributeValues: {
          ':zero': 0,
          ':tasks': tasks,
          // A split clone larger than the cap still runs when nothing else is
          // running; the cap then blocks every further reservation.
          ':limit': Math.max(0, cap - tasks),
        },
      },
    };
  }

  private counterRelease(
    slot: SlotRecord
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.tableName,
        Key: {
          id: slot.backend === 'gpu' ? GPU_COUNTER_ID : CPU_COUNTER_ID,
        },
        UpdateExpression: 'SET #count = #count - :tasks',
        ConditionExpression: 'attribute_exists(#count) AND #count >= :tasks',
        ExpressionAttributeNames: { '#count': 'tasks' } as Record<
          string,
          string
        >,
        ExpressionAttributeValues: { ':tasks': slot.tasks },
      },
    };
  }

  private jobLimitId(webSessionId: string): string {
    return `${LIMIT_PREFIX}tab:${webSessionId}`;
  }

  private ipLimitId(clientIp: string): string {
    return `${LIMIT_PREFIX}ip:${clientIp}`;
  }

  private async getJobLimit(webSessionId: string): Promise<JobLimitRecord> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: this.jobLimitId(webSessionId) },
        ConsistentRead: true,
      })
    );
    const item = (res.Item ?? {}) as AttributeMap;
    return {
      version: this.numberValue(item['_version']) ?? 0,
      active: this.numberValue(item['active']) ?? 0,
      recent: this.numberMap(item['recent']),
    };
  }

  private async getIpLimit(clientIp: string): Promise<IpLimitRecord> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.webSessionsTableName,
        Key: { sessionId: this.ipLimitId(clientIp) },
        ConsistentRead: true,
      })
    );
    const item = (res.Item ?? {}) as AttributeMap;
    return {
      version: this.numberValue(item['_version']) ?? 0,
      recent: this.ipMap(item['recent']),
    };
  }

  private jobLimitUpdate(
    webSessionId: string,
    record: JobLimitRecord,
    active: number,
    recent: Record<string, number>
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.tableName,
        Key: { id: this.jobLimitId(webSessionId) },
        UpdateExpression:
          'SET #active = :active, #recent = :recent, #expiresAt = :expiresAt, #version = :next',
        ConditionExpression:
          'attribute_not_exists(#version) OR #version = :expected',
        ExpressionAttributeNames: {
          '#active': 'active',
          '#recent': 'recent',
          '#expiresAt': 'expiresAt',
          '#version': '_version',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':active': active,
          ':recent': recent,
          ':expiresAt': this.limitExpiresAt(),
          ':next': record.version + 1,
          ':expected': record.version,
        },
      },
    };
  }

  private ipLimitUpdate(
    clientIp: string,
    record: IpLimitRecord,
    recent: Record<string, { createdAt: number; expiresAt: number }>
  ): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.webSessionsTableName,
        Key: { sessionId: this.ipLimitId(clientIp) },
        UpdateExpression:
          'SET #recent = :recent, #expiresAt = :expiresAt, #version = :next',
        ConditionExpression:
          'attribute_not_exists(#version) OR #version = :expected',
        ExpressionAttributeNames: {
          '#recent': 'recent',
          '#expiresAt': 'expiresAt',
          '#version': '_version',
        } as Record<string, string>,
        ExpressionAttributeValues: {
          ':recent': recent,
          ':expiresAt': this.limitExpiresAt(),
          ':next': record.version + 1,
          ':expected': record.version,
        },
      },
    };
  }

  private async releaseJobLimit(
    webSessionId: string,
    jobId: string,
    removeRecent = false,
    decrementActive = true
  ): Promise<
    NonNullable<TransactWriteCommandInput['TransactItems']>[number] | null
  > {
    const record = await this.getJobLimit(webSessionId);
    if (record.version === 0) return null;
    const recent = { ...record.recent };
    if (removeRecent) delete recent[jobId];
    return this.jobLimitUpdate(
      webSessionId,
      record,
      decrementActive ? Math.max(0, record.active - 1) : record.active,
      recent
    );
  }

  private async removeIpLimit(
    clientIp: string,
    sessionId: string
  ): Promise<
    NonNullable<TransactWriteCommandInput['TransactItems']>[number] | null
  > {
    const record = await this.getIpLimit(clientIp);
    if (record.version === 0) return null;
    const recent = { ...record.recent };
    delete recent[sessionId];
    return this.ipLimitUpdate(clientIp, record, recent);
  }

  private async getJobRecord(jobId: string): Promise<JobRecord | null> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { id: jobId },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return null;
    const record = this.deserializeJob(res.Item as AttributeMap);
    if (!this.isExpired(record.job)) return record;

    // TTL can lag, so reading an expired job is also its cleanup point. Release
    // its per-tab active count in the same transaction as the delete.
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      const releaseLimit = record.job.webSessionId
        ? await this.releaseJobLimit(
            record.job.webSessionId,
            jobId,
            true,
            isWebJobActive(record.job.status)
          )
        : null;
      try {
        if (releaseLimit) {
          await this.client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: this.tableName,
                    Key: { id: jobId },
                    ConditionExpression: '#version = :expected',
                    ExpressionAttributeNames: { '#version': '_version' },
                    ExpressionAttributeValues: {
                      ':expected': record.version,
                    },
                  },
                },
                releaseLimit,
              ],
            })
          );
        } else {
          await this.client.send(
            new DeleteCommand({
              TableName: this.tableName,
              Key: { id: jobId },
              ConditionExpression: '#version = :expected',
              ExpressionAttributeNames: { '#version': '_version' },
              ExpressionAttributeValues: { ':expected': record.version },
            })
          );
        }
        return null;
      } catch (error) {
        if (!this.isConflict(error)) throw error;
      }
    }
    return null;
  }

  private async queryWebSessionJobs(
    webSessionId: string
  ): Promise<AttributeMap[]> {
    // Public counts can use the GSI: creation caps use transactional counter
    // items, so this eventual-consistency window only affects reporting.
    return this.queryAll({
      TableName: this.tableName,
      IndexName: 'webSessionId-index',
      KeyConditionExpression: '#session = :session',
      ExpressionAttributeNames: { '#session': 'webSessionId' },
      ExpressionAttributeValues: { ':session': webSessionId },
    });
  }

  private async getWebSessionRecord(
    sessionId: string
  ): Promise<WebSessionRecordWithVersion | null> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.webSessionsTableName,
        Key: { sessionId },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return null;
    const item = res.Item as AttributeMap;
    const createdAt = this.numberValue(item['createdAt']);
    const expiresAt = this.numberValue(item['expiresAt']);
    const clientIp = this.stringValue(item['clientIp']);
    if (createdAt === undefined || expiresAt === undefined || !clientIp) {
      return null;
    }
    const record: WebSessionRecordWithVersion = {
      sessionId,
      clientIp,
      createdAt: new Date(createdAt * 1000),
      expiresAt: new Date(expiresAt * 1000),
      version: this.numberValue(item['_version']) ?? 1,
    };
    if (record.expiresAt.getTime() <= Date.now()) {
      await this.client
        .send(
          new DeleteCommand({
            TableName: this.webSessionsTableName,
            Key: { sessionId },
            ConditionExpression: '#version = :expected',
            ExpressionAttributeNames: { '#version': '_version' } as Record<
              string,
              string
            >,
            ExpressionAttributeValues: { ':expected': record.version },
          })
        )
        .catch(() => undefined);
      return null;
    }
    return record;
  }

  private liveJobs(items: AttributeMap[]): VoiceJob[] {
    return items
      .filter((item) => this.stringValue(item['id']) !== undefined)
      .map((item) => this.deserializeJob(item).job)
      .filter((job) => !this.isExpired(job));
  }

  private async queryAll(params: AttributeMap): Promise<AttributeMap[]> {
    const items: AttributeMap[] = [];
    let key: AttributeMap | undefined;
    do {
      const res = await this.client.send(
        new QueryCommand({ ...params, ExclusiveStartKey: key } as never)
      );
      items.push(...((res.Items ?? []) as AttributeMap[]));
      key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
    } while (key);
    return items;
  }

  /** Up to `max` items in pages of at most 100; `truncated` if more remain. */
  private async queryUpTo(
    params: AttributeMap,
    max: number
  ): Promise<{ items: AttributeMap[]; truncated: boolean }> {
    const items: AttributeMap[] = [];
    let key: AttributeMap | undefined;
    do {
      if (items.length >= max) return { items, truncated: true };
      const res = await this.client.send(
        new QueryCommand({
          ...params,
          Limit: Math.min(100, max - items.length),
          ExclusiveStartKey: key,
        } as never)
      );
      items.push(...((res.Items ?? []) as AttributeMap[]));
      key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
    } while (key);
    return { items, truncated: false };
  }

  private async scanAll(params: AttributeMap): Promise<AttributeMap[]> {
    const items: AttributeMap[] = [];
    let key: AttributeMap | undefined;
    do {
      const res = await this.client.send(
        new ScanCommand({ ...params, ExclusiveStartKey: key } as never)
      );
      items.push(...((res.Items ?? []) as AttributeMap[]));
      key = (res.LastEvaluatedKey ?? undefined) as AttributeMap | undefined;
    } while (key);
    return items;
  }

  private jobCondition(record: JobRecord, extra?: string): string {
    const base = 'attribute_exists(id) AND #version = :expected';
    return extra ? `${base} AND ${extra}` : base;
  }

  private jobUpdate(
    record: JobRecord,
    patch: Partial<VoiceJob>
  ): {
    expression: string;
    names: Record<string, string>;
    values: Record<string, unknown>;
  } {
    const next = record.version + 1;
    const merged = this.applyPatch(record.job, patch);
    const full = this.serializeJob(merged, next);
    const serialized: AttributeMap = {};
    for (const key of Object.keys(patch)) {
      serialized[key] = full[key];
    }
    for (const key of INTERNAL_JOB_FIELDS) {
      serialized[key] = full[key];
    }
    const update = this.updateExpression(serialized);
    return {
      expression: update.expression,
      // Every job write is guarded by the snapshot version. The aliases are
      // used by the caller's ConditionExpression, not by the UpdateExpression.
      names: { ...update.names, '#version': '_version' },
      values: { ...update.values, ':expected': record.version },
    };
  }

  private applyPatch(job: VoiceJob, patch: Partial<VoiceJob>): VoiceJob {
    const merged = { ...job, ...patch, id: job.id } as VoiceJob;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete (merged as unknown as AttributeMap)[key];
      }
    }
    return merged;
  }

  private updateExpression(serialized: AttributeMap): {
    expression: string;
    names: Record<string, string>;
    values: Record<string, unknown>;
  } {
    const sets: string[] = [];
    const removes: string[] = [];
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    let index = 0;
    for (const [key, value] of Object.entries(serialized)) {
      const name = `#f${index}`;
      const valueName = `:f${index}`;
      names[name] = key;
      if (value === undefined) {
        removes.push(name);
      } else {
        values[valueName] = value;
        sets.push(`${name} = ${valueName}`);
      }
      index += 1;
    }
    const clauses: string[] = [];
    if (sets.length > 0) clauses.push(`SET ${sets.join(', ')}`);
    if (removes.length > 0) clauses.push(`REMOVE ${removes.join(', ')}`);
    return { expression: clauses.join(' '), names, values };
  }

  private serializeJob(job: VoiceJob, version: number): AttributeMap {
    const data: AttributeMap = { ...job };
    const heartbeat = job.heartbeatAt ?? job.startedAt ?? job.updatedAt;
    const queuedAt = job.lastQueuedPublishAt ?? job.createdAt;
    data['_version'] = version;
    data['_leaseUntilEpoch'] = job.leaseUntil
      ? this.toEpochSeconds(job.leaseUntil)
      : undefined;
    data['_heartbeatAtEpoch'] = heartbeat
      ? this.toEpochSeconds(new Date(heartbeat))
      : undefined;
    data['_queuedAtEpoch'] = queuedAt
      ? this.toEpochSeconds(new Date(queuedAt))
      : undefined;

    const out: AttributeMap = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (key === 'expiresAt' && value instanceof Date) {
        out[key] = this.toEpochSeconds(value);
      } else if (DATE_FIELDS.has(key) && value instanceof Date) {
        out[key] = value.toISOString();
      } else {
        out[key] = this.stripUndefined(value);
      }
    }
    out['id'] = job.id;
    return out;
  }

  private deserializeJob(item: AttributeMap): JobRecord {
    const data: AttributeMap = { ...item };
    for (const key of INTERNAL_JOB_FIELDS) delete data[key];
    delete data['ttl'];
    for (const key of DATE_FIELDS) {
      const value = data[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'number') {
        // expiresAt is the DynamoDB TTL attribute (epoch seconds). Other
        // numeric dates are legacy writes from the v1 store, also in seconds.
        data[key] = new Date(value * 1000);
      } else if (typeof value === 'string') {
        data[key] = new Date(value);
      }
    }
    return {
      job: data as unknown as VoiceJob,
      version: this.numberValue(item['_version']) ?? 1,
    };
  }

  private stripUndefined(value: unknown): unknown {
    if (value === undefined || value === null) return value;
    if (value instanceof Date) return value;
    if (Array.isArray(value)) {
      return value
        .filter((item) => item !== undefined)
        .map((item) => this.stripUndefined(item));
    }
    if (typeof value === 'object') {
      const result: AttributeMap = {};
      for (const [key, nested] of Object.entries(value)) {
        if (nested !== undefined) result[key] = this.stripUndefined(nested);
      }
      return result;
    }
    return value;
  }

  private isExpired(job: VoiceJob): boolean {
    if (
      !(job.expiresAt instanceof Date) ||
      Number.isNaN(job.expiresAt.getTime())
    ) {
      return false;
    }
    return job.expiresAt.getTime() <= Date.now();
  }

  private toEpochSeconds(date: Date): number {
    return Math.floor(date.getTime() / 1000);
  }

  private numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  }

  private numberMap(value: unknown): Record<string, number> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return {};
    }
    const result: Record<string, number> = {};
    for (const [key, nested] of Object.entries(value)) {
      const number = this.numberValue(nested);
      if (number !== undefined) result[key] = number;
    }
    return result;
  }

  private ipMap(
    value: unknown
  ): Record<string, { createdAt: number; expiresAt: number }> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return {};
    }
    const result: Record<string, { createdAt: number; expiresAt: number }> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (typeof nested !== 'object' || nested === null) continue;
      const entry = nested as Record<string, unknown>;
      const createdAt = this.numberValue(entry['createdAt']);
      const expiresAt = this.numberValue(entry['expiresAt']);
      if (createdAt === undefined || expiresAt === undefined) continue;
      result[key] = { createdAt, expiresAt };
    }
    return result;
  }

  private stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  /** A DynamoDB string set (unmarshalled as a JS Set) as a list. */
  private stringSet(value: unknown): string[] {
    if (!(value instanceof Set)) return [];
    return [...(value as Set<unknown>)].filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0
    );
  }

  private limitExpiresAt(): number {
    return this.toEpochSeconds(new Date(Date.now() + LIMIT_TTL_MS));
  }

  private isConflict(error: unknown): boolean {
    if (
      error instanceof ConditionalCheckFailedException ||
      error instanceof TransactionConflictException
    ) {
      return true;
    }
    if (!(error instanceof TransactionCanceledException)) return false;

    // A canceled transaction is retryable only when another writer won a
    // condition or touched the same item. Validation and throughput errors
    // must surface instead of being reported as an at-cap reservation.
    const reasons = error.CancellationReasons ?? [];
    return reasons.some(
      (reason) =>
        reason.Code === 'ConditionalCheckFailed' ||
        reason.Code === 'TransactionConflict'
    );
  }

  /**
   * Let the winning transaction become visible to the next strongly
   * consistent read. A short backoff keeps local retries from piling on the
   * same snapshot.
   */
  private waitBeforeRetry(attempt: number): Promise<void> {
    const delay = Math.min(50, 2 ** attempt);
    return new Promise((resolve) => setTimeout(resolve, delay));
  }
}
