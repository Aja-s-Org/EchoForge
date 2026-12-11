import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { getCreditBalances, isOwnerDisabled } from './dynamodb-credit-balances.js';
import {
  creditAdd,
  creditId,
  creditReserve,
  disabledId,
  getHold,
  HoldAccount,
  holdPut,
  HoldRecord,
  holdRepoint,
} from './dynamodb-credit-settlement.js';
import {
  AttributeMap,
  jobCondition,
  jobUpdate,
  liveJobs,
  numberValue,
  serializeJob,
  stringSet,
  stringValue,
  toEpochSeconds,
  TransactItem,
} from './dynamodb-job-codec.js';
import {
  DynamoJobDb,
  isConflict,
  MAX_RETRIES,
  queryAll,
  waitBeforeRetry,
} from './dynamodb-job-db.js';
import { getJobRecord, queryWebSessionJobs } from './dynamodb-job-reads.js';
import {
  getIpLimit,
  getJobLimit,
  ipLimitUpdate,
  jobLimitUpdate,
  LIMIT_PREFIX,
  removeIpLimit,
} from './dynamodb-web-limits.js';
import {
  AccountAllowanceInput,
  AccountAllowanceResult,
  accountAllowanceWindow,
  ClaimWebSessionInput,
  ClaimWebSessionResult,
  CreateWebSessionInput,
  CreateWebSessionJobInput,
  CreateWebSessionJobResult,
  CreditBalance,
  creditShortfall,
  isWebJobActive,
  makeVoiceJob,
  OWNED_VOICE_JOB_TTL_MS,
  RefreshWebSessionInput,
  VoiceJob,
  WebSessionRecord,
} from './job-store.js';

/**
 * Web sessions in the DynamoDB job store: session records, account
 * allowances, creating a job under the per-tab limits, and claiming a
 * session for an account.
 */

interface WebSessionRecordWithVersion extends WebSessionRecord {
  version: number;
}

export async function countActiveWebSessionJobs(
  db: DynamoJobDb,
  webSessionId: string
): Promise<number> {
  return liveJobs(await queryWebSessionJobs(db, webSessionId)).filter(
    (job) => isWebJobActive(job.status)
  ).length;
}

export async function countWebSessionClones(
  db: DynamoJobDb,
  webSessionId: string,
  since: Date
): Promise<number> {
  return liveJobs(await queryWebSessionJobs(db, webSessionId)).filter(
    (job) => job.createdAt.getTime() >= since.getTime()
  ).length;
}

export async function countWebSessionsByIp(
  db: DynamoJobDb,
  clientIp: string,
  since: Date
): Promise<number> {
  // This is a reporting count; atomic creation uses the versioned IP limit
  // item, so the GSI's eventual consistency cannot let parallel writes pass.
  const items = await queryAll(db, {
    TableName: db.webSessionsTableName,
    IndexName: 'clientIp-index',
    KeyConditionExpression: '#ip = :ip',
    ExpressionAttributeNames: { '#ip': 'clientIp' },
    ExpressionAttributeValues: { ':ip': clientIp },
  });
  const now = toEpochSeconds(new Date());
  return items.filter((item) => {
    const createdAt = numberValue(item['createdAt']);
    const expiresAt = numberValue(item['expiresAt']);
    return (
      createdAt !== undefined &&
      expiresAt !== undefined &&
      expiresAt > now &&
      createdAt >= toEpochSeconds(since)
    );
  }).length;
}

export async function createWebSession(
  db: DynamoJobDb,
  input: CreateWebSessionInput
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const limit = await getIpLimit(db, input.clientIp);
    const since = toEpochSeconds(input.rateLimitSince);
    const now = toEpochSeconds(new Date());
    const recent = Object.fromEntries(
      Object.entries(limit.recent).filter(
        ([, entry]) => entry.createdAt >= since && entry.expiresAt > now
      )
    );
    if (Object.keys(recent).length >= input.maxPerIp) return false;

    recent[input.sessionId] = {
      createdAt: toEpochSeconds(new Date(input.createdAt)),
      expiresAt: toEpochSeconds(new Date(input.expiresAt)),
    };
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: db.webSessionsTableName,
                Item: {
                  sessionId: input.sessionId,
                  clientIp: input.clientIp,
                  createdAt: toEpochSeconds(new Date(input.createdAt)),
                  expiresAt: toEpochSeconds(new Date(input.expiresAt)),
                  _version: 1,
                },
                ConditionExpression: 'attribute_not_exists(sessionId)',
              },
            },
            ipLimitUpdate(db, input.clientIp, limit, recent),
          ],
        })
      );
      return true;
    } catch (error) {
      if (isConflict(error)) {
        await waitBeforeRetry(attempt);
        continue;
      }
      throw error;
    }
  }
  return false;
}

export async function getWebSession(
  db: DynamoJobDb,
  sessionId: string
): Promise<WebSessionRecord | null> {
  const record = await getWebSessionRecord(db, sessionId);
  return record
    ? {
        sessionId: record.sessionId,
        clientIp: record.clientIp,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      }
    : null;
}

export async function refreshWebSession(
  db: DynamoJobDb,
  input: RefreshWebSessionInput
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getWebSessionRecord(db, input.sessionId);
    if (!record) return false;
    if (record.expiresAt.getTime() < input.notBefore.getTime()) return false;

    const ipLimit = await getIpLimit(db, record.clientIp);
    const recent = { ...ipLimit.recent };
    if (recent[input.sessionId]) {
      recent[input.sessionId] = {
        ...recent[input.sessionId],
        expiresAt: toEpochSeconds(new Date(input.expiresAt)),
      };
    }
    const sessionUpdate = {
      Update: {
        TableName: db.webSessionsTableName,
        Key: { sessionId: input.sessionId },
        UpdateExpression: 'SET expiresAt = :expires, #version = :next',
        ConditionExpression:
          '#version = :expected AND expiresAt >= :notBefore',
        ExpressionAttributeNames: { '#version': '_version' },
        ExpressionAttributeValues: {
          ':expires': toEpochSeconds(new Date(input.expiresAt)),
          ':next': record.version + 1,
          ':expected': record.version,
          ':notBefore': toEpochSeconds(input.notBefore),
        },
      },
    };

    try {
      if (ipLimit.version === 0) {
        await db.client.send(new UpdateCommand(sessionUpdate.Update));
      } else {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              sessionUpdate,
              ipLimitUpdate(db, record.clientIp, ipLimit, recent),
            ],
          })
        );
      }
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  return false;
}

export async function deleteWebSession(
  db: DynamoJobDb,
  sessionId: string
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getWebSessionRecord(db, sessionId);
    if (!record) return false;
    const removeLimit = await removeIpLimit(db, record.clientIp, sessionId);
    try {
      if (removeLimit) {
        await db.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: db.webSessionsTableName,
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
        await db.client.send(
          new DeleteCommand({
            TableName: db.webSessionsTableName,
            Key: { sessionId },
            ConditionExpression: '#version = :expected',
            ExpressionAttributeNames: { '#version': '_version' },
            ExpressionAttributeValues: { ':expected': record.version },
          })
        );
      }
      return true;
    } catch (error) {
      if (isConflict(error)) continue;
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
export async function takeAccountAllowance(
  db: DynamoJobDb,
  input: AccountAllowanceInput
): Promise<AccountAllowanceResult> {
  const { bucket, endsAt, retryAfterSeconds } = accountAllowanceWindow(input);
  const sessionId = `${LIMIT_PREFIX}${bucket}`;
  try {
    await db.client.send(
      new UpdateCommand({
        TableName: db.webSessionsTableName,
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

export async function returnAccountAllowance(
  db: DynamoJobDb,
  bucket: string
): Promise<void> {
  try {
    await db.client.send(
      new UpdateCommand({
        TableName: db.webSessionsTableName,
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

export async function createWebSessionJob(
  db: DynamoJobDb,
  input: CreateWebSessionJobInput
): Promise<CreateWebSessionJobResult> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const limit = await getJobLimit(db, input.webSessionId);
    const since = toEpochSeconds(input.clonesSince);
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
      balances = await getCreditBalances(
        db,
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
    if (input.ownerSub && (await isOwnerDisabled(db, input.ownerSub))) {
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
        id: db.idGenerator(),
        ttlMs: db.ttlMs,
        now: input.now,
      }
    );
    recent[job.id] = toEpochSeconds(job.createdAt);
    try {
      await db.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: db.tableName,
                Item: serializeJob(job, 1),
                ConditionExpression: 'attribute_not_exists(id)',
              },
            },
            jobLimitUpdate(
              db,
              input.webSessionId,
              limit,
              limit.active + 1,
              recent
            ),
            ...(input.ownerSub
              ? [
                  {
                    ConditionCheck: {
                      TableName: db.tableName,
                      Key: { id: disabledId(input.ownerSub) },
                      ConditionExpression: 'attribute_not_exists(id)',
                    },
                  },
                ]
              : []),
            ...(reservation
              ? [
                  holdPut(db, job.id, reservation.seconds, reservation.accounts),
                  ...reservation.accounts.map((account, index) =>
                    creditReserve(
                      db,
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
      if (isConflict(error)) {
        await waitBeforeRetry(attempt);
        continue;
      }
      throw error;
    }
  }
  return { outcome: 'active-limit' };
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
export async function claimWebSession(
  db: DynamoJobDb,
  input: ClaimWebSessionInput
): Promise<ClaimWebSessionResult> {
  let transferredSeconds = 0;
  let transferred = false;
  let alreadyClaimed = false;
  for (let attempt = 0; attempt < MAX_RETRIES && !transferred; attempt += 1) {
    const res = await db.client.send(
      new GetCommand({
        TableName: db.tableName,
        Key: { id: creditId(input.sessionAccountId) },
        ConsistentRead: true,
      })
    );
    const session = res.Item as AttributeMap | undefined;
    const claimedBy = stringValue(session?.['claimedBy']);
    if (claimedBy && claimedBy !== input.ownerSub) {
      return { outcome: 'claimed-by-other' };
    }
    if (claimedBy) {
      alreadyClaimed = true;
      break;
    }

    const used = numberValue(session?.['used']);
    // Every open reservation on the session, from the strongly read
    // balance item itself: a reserve adds its job ID in the same write as
    // its seconds, and a settlement removes it. The job index is
    // eventually consistent and would miss a clone submitted just now.
    const holdIds = stringSet(session?.['holds']);
    const found = await Promise.all(holdIds.map((jobId) => getHold(db, jobId)));
    if (found.some((hold) => hold === null)) {
      // Settled since the balance was read: read both again.
      await waitBeforeRetry(attempt);
      continue;
    }
    const holds = (found as HoldRecord[]).filter((hold) =>
      hold.accounts.some((account) => account.id === input.sessionAccountId)
    );
    const owner: HoldAccount = {
      id: input.ownerAccount.id,
      expiresAt: toEpochSeconds(input.ownerAccount.expiresAt),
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
          TableName: db.tableName,
          Key: { id: creditId(input.sessionAccountId) },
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
            ':expiresAt': toEpochSeconds(input.sessionExpiresAt),
            ...(used === undefined ? {} : { ':used': used }),
            ...(holdIds.length === 0 ? {} : { ':holdCount': holdIds.length }),
          },
        },
      },
      ...(seconds > 0 || holds.length > 0
        ? [
            creditAdd(db, owner, seconds, {
              add: holds.map((hold) => hold.jobId),
            }),
          ]
        : []),
      ...holds.map((hold) =>
        holdRepoint(db, hold, input.sessionAccountId, owner)
      ),
    ];
    try {
      await db.client.send(new TransactWriteCommand({ TransactItems: items }));
      transferredSeconds = seconds;
      transferred = true;
    } catch (error) {
      if (!isConflict(error)) throw error;
      await waitBeforeRetry(attempt);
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
    jobs = liveJobs(await queryWebSessionJobs(db, input.webSessionId));
  } catch (error) {
    db.logger.warn(
      `Listing web session ${input.webSessionId} jobs to claim failed: ${String(error)}`
    );
    complete = false;
  }
  for (const job of jobs) {
    if (job.ownerSub) continue;
    try {
      const result = await giveOwner(db, job.id, input.ownerSub);
      if (result === 'moved') moved += 1;
      if (result === 'contended') complete = false;
    } catch (error) {
      db.logger.warn(
        `Giving job ${job.id} its owner failed: ${String(error)}`
      );
      complete = false;
    }
  }
  return { outcome: 'claimed', jobs: moved, transferredSeconds, complete };
}

/**
 * Give an unowned job an owner and the owned-job record TTL (#115).
 * `skipped`: gone or already owned. `contended`: the job kept changing
 * (a running clone writes progress), so try again on the next claim.
 */
async function giveOwner(
  db: DynamoJobDb,
  jobId: string,
  ownerSub: string
): Promise<'moved' | 'skipped' | 'contended'> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const record = await getJobRecord(db, jobId);
    if (!record || record.job.ownerSub) return 'skipped';
    const update = jobUpdate(record, {
      ownerSub,
      expiresAt: new Date(
        record.job.createdAt.getTime() + OWNED_VOICE_JOB_TTL_MS
      ),
      updatedAt: new Date(),
    });
    try {
      await db.client.send(
        new UpdateCommand({
          TableName: db.tableName,
          Key: { id: jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(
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
      if (!isConflict(error)) throw error;
      await waitBeforeRetry(attempt);
    }
  }
  return 'contended';
}

async function getWebSessionRecord(
  db: DynamoJobDb,
  sessionId: string
): Promise<WebSessionRecordWithVersion | null> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.webSessionsTableName,
      Key: { sessionId },
      ConsistentRead: true,
    })
  );
  if (!res.Item) return null;
  const item = res.Item as AttributeMap;
  const createdAt = numberValue(item['createdAt']);
  const expiresAt = numberValue(item['expiresAt']);
  const clientIp = stringValue(item['clientIp']);
  if (createdAt === undefined || expiresAt === undefined || !clientIp) {
    return null;
  }
  const record: WebSessionRecordWithVersion = {
    sessionId,
    clientIp,
    createdAt: new Date(createdAt * 1000),
    expiresAt: new Date(expiresAt * 1000),
    version: numberValue(item['_version']) ?? 1,
  };
  if (record.expiresAt.getTime() <= Date.now()) {
    await db.client
      .send(
        new DeleteCommand({
          TableName: db.webSessionsTableName,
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
