import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  creditId,
  disabledId,
  USAGE_USER_PREFIX,
  usageBucketId,
  usageTotalsId,
} from './dynamodb-credit-settlement.js';
import {
  AttributeMap,
  numberValue,
  stringValue,
  toEpochSeconds,
} from './dynamodb-job-codec.js';
import { batchGet, DynamoJobDb } from './dynamodb-job-db.js';
import {
  CreditBalance,
  CreditGrant,
  DAILY_USAGE_BUCKETS,
  DailyUsage,
  GrantCreditsInput,
  GrantLimitError,
  MAX_GRANTS_PER_BALANCE,
  usageBucketOf,
} from './job-store.js';

/**
 * Credit-balance items of the DynamoDB job store: balances and grants, daily
 * usage reads, and the disabled-account marker (#115, #117).
 */

export async function getCreditBalances(
  db: DynamoJobDb,
  ids: string[]
): Promise<CreditBalance[]> {
  // Strongly consistent single-item reads: at most two balances per clone.
  return Promise.all(
    ids.map(async (id) => {
      const res = await db.client.send(
        new GetCommand({
          TableName: db.tableName,
          Key: { id: creditId(id) },
          ConsistentRead: true,
        })
      );
      return deserializeBalance(id, (res.Item ?? {}) as AttributeMap);
    })
  );
}

function deserializeBalance(
  id: string,
  item: AttributeMap
): CreditBalance {
  const claimedBy = stringValue(item['claimedBy']);
  const granted = numberValue(item['granted']);
  const grants = Array.isArray(item['grants'])
    ? (item['grants'] as unknown[]).flatMap((entry): CreditGrant[] => {
        const grant = entry as Record<string, unknown> | null;
        const seconds = numberValue(grant?.['seconds']);
        const grantedBy = stringValue(grant?.['grantedBy']);
        const at = stringValue(grant?.['at']);
        const note = stringValue(grant?.['note']);
        return seconds !== undefined && grantedBy && at
          ? [{ seconds, grantedBy, at, ...(note ? { note } : {}) }]
          : [];
      })
    : [];
  return {
    id,
    usedSeconds: numberValue(item['used']) ?? 0,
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
export async function grantCredits(
  db: DynamoJobDb,
  input: GrantCreditsInput
): Promise<CreditBalance> {
  const grant: CreditGrant = {
    seconds: input.seconds,
    ...(input.note ? { note: input.note } : {}),
    grantedBy: input.grantedBy,
    at: (input.now ?? new Date()).toISOString(),
  };
  let res;
  try {
    res = await db.client.send(
      new UpdateCommand({
        TableName: db.tableName,
        Key: { id: creditId(input.account.id) },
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
          ':expiresAt': toEpochSeconds(input.account.expiresAt),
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
  return deserializeBalance(
    input.account.id,
    (res.Attributes ?? {}) as AttributeMap
  );
}

/**
 * Each day's totals item and its DAILY_USAGE_BUCKETS per-user buckets, read
 * with BatchGetItem (30 days = 510 keys = 6 calls), never a scan.
 */
export async function getDailyUsage(
  db: DynamoJobDb,
  days: string[]
): Promise<DailyUsage[]> {
  const ids = days.flatMap((day) => [
    usageTotalsId(day),
    ...Array.from({ length: DAILY_USAGE_BUCKETS }, (_, bucket) =>
      usageBucketId(day, bucket)
    ),
  ]);
  const items = new Map<string, AttributeMap>();
  for (const item of await batchGet(db, [...new Set(ids)])) {
    const id = stringValue(item['id']);
    if (id) items.set(id, item);
  }
  return days.map((day) => {
    const totals = items.get(usageTotalsId(day)) ?? {};
    const users: Record<string, number> = {};
    for (let bucket = 0; bucket < DAILY_USAGE_BUCKETS; bucket += 1) {
      const item = items.get(usageBucketId(day, bucket)) ?? {};
      for (const [key, value] of Object.entries(item)) {
        const seconds = numberValue(value);
        if (key.startsWith(USAGE_USER_PREFIX) && seconds !== undefined) {
          users[key.slice(USAGE_USER_PREFIX.length)] = seconds;
        }
      }
    }
    const enhanceSeconds = numberValue(totals['enhanceSeconds']);
    return {
      day,
      accountSeconds: numberValue(totals['accountSeconds']) ?? 0,
      anonymousSeconds: numberValue(totals['anonymousSeconds']) ?? 0,
      ...(enhanceSeconds !== undefined ? { enhanceSeconds } : {}),
      users,
    };
  });
}

/**
 * Remove the user's `u:<sub>` entry from each listed day's bucket (#116).
 * One conditional UpdateItem per day; a day with no bucket item is skipped
 * rather than created.
 */
export async function deleteUserUsage(
  db: DynamoJobDb,
  ownerSub: string,
  days: string[]
): Promise<void> {
  const bucket = usageBucketOf(ownerSub);
  await Promise.all(
    days.map(async (day) => {
      try {
        await db.client.send(
          new UpdateCommand({
            TableName: db.tableName,
            Key: { id: usageBucketId(day, bucket) },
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

export async function setOwnerDisabled(
  db: DynamoJobDb,
  ownerSub: string,
  disabled: boolean
): Promise<void> {
  if (disabled) {
    // No TTL: the marker lasts until an admin enables the account.
    await db.client.send(
      new PutCommand({
        TableName: db.tableName,
        Item: {
          id: disabledId(ownerSub),
          disabledAt: new Date().toISOString(),
        },
      })
    );
  } else {
    await db.client.send(
      new DeleteCommand({
        TableName: db.tableName,
        Key: { id: disabledId(ownerSub) },
      })
    );
  }
}

export async function isOwnerDisabled(
  db: DynamoJobDb,
  ownerSub: string
): Promise<boolean> {
  const res = await db.client.send(
    new GetCommand({
      TableName: db.tableName,
      Key: { id: disabledId(ownerSub) },
      ConsistentRead: true,
      ProjectionExpression: 'id',
    })
  );
  return Boolean(res.Item);
}

export async function deleteCreditBalances(
  db: DynamoJobDb,
  ids: string[]
): Promise<{ inUse: string[] }> {
  const inUse: string[] = [];
  for (const id of ids) {
    try {
      // A settlement removes its job from `holds`, and DynamoDB drops the
      // attribute once the set is empty: no `holds` means nothing open.
      await db.client.send(
        new DeleteCommand({
          TableName: db.tableName,
          Key: { id: creditId(id) },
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
