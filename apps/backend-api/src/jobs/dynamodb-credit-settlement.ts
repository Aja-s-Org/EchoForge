import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import {
  AttributeMap,
  jobCondition,
  jobUpdate,
  numberValue,
  stringValue,
  toEpochSeconds,
  TransactItem,
} from './dynamodb-job-codec.js';
import {
  DynamoJobDb,
  isConflict,
  MAX_RETRIES,
  queryAll,
} from './dynamodb-job-db.js';
import { getJobRecord } from './dynamodb-job-reads.js';
import {
  CreditAccount,
  creditChargeFor,
  creditUsageOf,
  DAILY_USAGE_TTL_DAYS,
  isEnhanceJob,
  isTerminalStatus,
  usageBucketOf,
  usageDay,
  VoiceJob,
} from './job-store.js';

/**
 * Credit holds and their settlement in the DynamoDB job store (#115), with
 * the daily usage a settlement records (#117).
 */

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
export const USAGE_USER_PREFIX = 'u:';
/** Marker an admin's disable writes and enable deletes (#117). */
const DISABLED_PREFIX = '__disabled:';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface HoldAccount {
  id: string;
  /** Epoch seconds; restores the balance item's TTL if it was already gone. */
  expiresAt: number;
}

export interface HoldRecord {
  jobId: string;
  seconds: number;
  accounts: HoldAccount[];
  version: number;
}

interface CreditSettlement {
  items: TransactItem[];
  patch: Partial<VoiceJob>;
}

export function creditId(accountId: string): string {
  return `${CREDIT_PREFIX}${accountId}`;
}

function holdId(jobId: string): string {
  return `${HOLD_PREFIX}${jobId}`;
}

export async function getHold(
  db: DynamoJobDb,
  jobId: string
): Promise<HoldRecord | null> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: holdId(jobId) },
      ConsistentRead: true,
    })
  );
  const item = res.Item as AttributeMap | undefined;
  const seconds = numberValue(item?.['seconds']);
  if (!item || seconds === undefined) return null;
  const accounts = Array.isArray(item['accounts'])
    ? (item['accounts'] as unknown[]).flatMap((entry) => {
        const account = entry as Record<string, unknown> | null;
        const id = stringValue(account?.['id']);
        const expiresAt = numberValue(account?.['expiresAt']);
        return id && expiresAt !== undefined ? [{ id, expiresAt }] : [];
      })
    : [];
  return {
    jobId,
    seconds,
    accounts,
    version: numberValue(item['version']) ?? 1,
  };
}

export function holdPut(
  db: DynamoJobDb,
  jobId: string,
  seconds: number,
  accounts: CreditAccount[]
): TransactItem {
  return {
    Put: {
      TableName: db.tableName,
      Item: {
        id: holdId(jobId),
        jobId,
        status: HOLD_STATUS,
        seconds,
        accounts: accounts.map((account) => ({
          id: account.id,
          expiresAt: toEpochSeconds(account.expiresAt),
        })),
        version: 1,
        expiresAt: toEpochSeconds(new Date(Date.now() + HOLD_TTL_MS)),
      },
      ConditionExpression: 'attribute_not_exists(id)',
    },
  };
}

/** Deleting the hold is what makes a settlement happen only once. */
function holdDelete(db: DynamoJobDb, hold: HoldRecord): TransactItem {
  return {
    Delete: {
      TableName: db.tableName,
      Key: { id: holdId(hold.jobId) },
      ConditionExpression: 'attribute_exists(id) AND #version = :expected',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':expected': hold.version },
    },
  };
}

export function holdRepoint(
  db: DynamoJobDb,
  hold: HoldRecord,
  fromId: string,
  to: HoldAccount
): TransactItem {
  return {
    Update: {
      TableName: db.tableName,
      Key: { id: holdId(hold.jobId) },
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
export function creditReserve(
  db: DynamoJobDb,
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
      TableName: db.tableName,
      Key: { id: creditId(account.id) },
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
        ':expiresAt': toEpochSeconds(account.expiresAt),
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
export function creditAdd(
  db: DynamoJobDb,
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
      TableName: db.tableName,
      Key: { id: creditId(account.id) },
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
function settlementItems(
  db: DynamoJobDb,
  hold: HoldRecord,
  charged: number,
  enhance = false
): TransactItem[] {
  const delta = charged - hold.seconds;
  return [
    holdDelete(db, hold),
    ...hold.accounts.map((account) =>
      creditAdd(db, account, delta, { remove: [hold.jobId] })
    ),
    ...(charged > 0 ? usageAdd(db, hold, charged, enhance) : []),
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
function usageAdd(
  db: DynamoJobDb,
  hold: HoldRecord,
  charged: number,
  enhance = false
): TransactItem[] {
  const now = new Date();
  const day = usageDay(now);
  const { scope, ownerSub } = creditUsageOf(
    hold.accounts.map((account) => account.id)
  );
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const expiresAt = toEpochSeconds(
    new Date(dayStart + (1 + DAILY_USAGE_TTL_DAYS) * DAY_MS)
  );
  const items: TransactItem[] = [
    {
      Update: {
        TableName: db.tableName,
        Key: { id: usageTotalsId(day) },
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
        TableName: db.tableName,
        Key: { id: usageBucketId(day, usageBucketOf(ownerSub)) },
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

export function usageTotalsId(day: string): string {
  return `${USAGE_PREFIX}${day}`;
}

export function usageBucketId(day: string, bucket: number): string {
  return `${USAGE_PREFIX}${day}:b${String(bucket).padStart(2, '0')}`;
}

export function disabledId(ownerSub: string): string {
  return `${DISABLED_PREFIX}${ownerSub}`;
}

/**
 * The writes that settle a job's reservation, to add to the transaction
 * that makes it terminal or deletes it, and the `credits` field to write
 * on the job. Null when the job holds no credits (or already settled).
 */
export async function creditSettlement(
  db: DynamoJobDb,
  jobId: string,
  jobAfter: VoiceJob | null
): Promise<CreditSettlement | null> {
  const hold = await getHold(db, jobId);
  if (!hold) return null;
  const charged = creditChargeFor(jobAfter, hold.seconds);
  return {
    items: settlementItems(db, hold, charged, isEnhanceJob(jobAfter)),
    patch: {
      credits: { reservedSeconds: hold.seconds, chargedSeconds: charged },
    },
  };
}

/** Settle one hold left behind by a direct worker write or a lost job. */
async function settleOrphanHold(
  db: DynamoJobDb,
  jobId: string
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const hold = await getHold(db, jobId);
    if (!hold) return false;
    const record = await getJobRecord(db, jobId);
    if (record && !isTerminalStatus(record.job.status)) return false;
    const charged = creditChargeFor(record?.job ?? null, hold.seconds);
    const items = settlementItems(db, hold, charged, isEnhanceJob(record?.job));
    if (record) {
      const update = jobUpdate(record, {
        credits: { reservedSeconds: hold.seconds, chargedSeconds: charged },
      });
      items.unshift({
        Update: {
          TableName: db.tableName,
          Key: { id: jobId },
          UpdateExpression: update.expression,
          ConditionExpression: jobCondition(record),
          ExpressionAttributeNames: update.names,
          ExpressionAttributeValues: update.values,
        },
      });
    }
    try {
      await db.client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
  return false;
}

export async function settleTerminalCredits(db: DynamoJobDb): Promise<number> {
  const holds = await queryAll(db, {
    TableName: db.tableName,
    IndexName: 'status-index',
    KeyConditionExpression: '#status = :status',
    ExpressionAttributeNames: { '#status': 'status' } as Record<string, string>,
    ExpressionAttributeValues: { ':status': HOLD_STATUS },
  });
  let settled = 0;
  for (const item of holds) {
    const jobId = stringValue(item['jobId']);
    if (jobId && (await settleOrphanHold(db, jobId))) settled += 1;
  }
  return settled;
}
