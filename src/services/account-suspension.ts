import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types';
import { readSnapshotRows, snapshotCache } from './snapshot-cache';

export type SuspensionCheck = (userId: string) => Promise<boolean>;

export function createSuspensionCheck(db: Kysely<Database>, pool?: Pool): SuspensionCheck {
  const suspended = snapshotCache(async (signal) => {
    const users = await readSnapshotRows(
      db.selectFrom('users').select('id').where('suspended_at', 'is not', null),
      pool,
      signal,
    );
    return new Set(users.map((user) => user.id));
  }, 30000);
  return async (userId) => (await suspended()).has(userId.toLowerCase());
}
