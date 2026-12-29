import type { Kysely, ExpressionBuilder, Transaction } from 'kysely';
import type { Database } from '../../db/types';
import type { TokenUsage } from './model';

import { currentEntitlement, EntitlementRequired } from '../coach-entitlements';

export const DAILY_LIMIT = 3;
export const BATCH_LIMIT = 60;

/** Calendar midnight in Shanghai, not the training-day cutover used elsewhere. */
export function shanghaiDay(now = new Date()) {
  const date = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const start = new Date(`${date}T00:00:00+08:00`);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

export async function remainingToday(
  db: Kysely<Database>,
  coachId: string,
  traineeId: string | null,
  now = new Date(),
  limit = DAILY_LIMIT,
) {
  const { start, end } = shanghaiDay(now);
  const row = await db
    .selectFrom('plan_import_runs')
    .select((eb) => eb.fn.countAll<string | number>().as('count'))
    .where('coach_id', '=', coachId)
    .where('mode', '=', traineeId === null ? 'batch' : 'single')
    .$if(traineeId !== null, (q) => q.where('trainee_id', '=', traineeId))
    .where('created_at', '>=', start)
    .where('created_at', '<', end)
    .executeTakeFirstOrThrow();
  return Math.max(0, limit - Number(row.count));
}

export async function importQuota(
  db: Kysely<Database>,
  coachId: string,
  traineeId: string | null,
  enforced: boolean,
  now = new Date(),
) {
  const state = enforced ? await currentEntitlement(db, coachId, now) : null;
  const rule = state?.importRule ?? 'per_student_daily';
  if (rule === 'blocked')
    return { rule, limit: 0, remaining: 0, error: new EntitlementRequired('expired', 'expired') };
  const limit = traineeId === null ? BATCH_LIMIT : enforced ? 5 : DAILY_LIMIT;
  return {
    rule,
    limit,
    remaining: await remainingToday(db, coachId, traineeId, now, limit),
    error: null,
  };
}
export async function canStartOutline(
  db: Kysely<Database>,
  coachId: string,
  traineeId: string | null,
  enforced: boolean,
  now = new Date(),
) {
  const quota = await importQuota(db, coachId, traineeId, enforced, now);
  if (quota.error) throw quota.error;
  return quota.remaining > 0;
}

// Serialize import writes per coach. Run the work in a separate statement
// after the lock wait so READ COMMITTED sees the preceding writer's changes.
export function withCoachImportLock<T>(
  db: Kysely<Database>,
  coachId: string,
  work: (tx: Transaction<Database>) => Promise<T>,
) {
  return db.transaction().execute(async (tx) => {
    await tx
      .selectFrom('users')
      .select('id')
      .where('id', '=', coachId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    return work(tx);
  });
}

export async function recordOutline(
  db: Kysely<Database>,
  input: {
    coach_id: string;
    trainee_id: string | null;
    mode: 'batch' | 'single';
    week_call_limit: number;
    source: 'file' | 'paste';
    input_chars: number;
  } & TokenUsage,
  enforced = false,
) {
  // Only the short quota check/insert is serialized. Never hold a lock during inference.
  return withCoachImportLock(db, input.coach_id, async (tx) => {
    const now = new Date();
    if (!(await canStartOutline(tx, input.coach_id, input.trainee_id, enforced, now)))
      return undefined;
    return tx
      .insertInto('plan_import_runs')
      .values({ ...input, created_at: now })
      .returning('id')
      .executeTakeFirstOrThrow();
  });
}

export function activeRun(eb: ExpressionBuilder<Database, 'plan_import_runs'>) {
  const { start, end } = shanghaiDay();
  return eb.and([
    eb('created_at', '<', end),
    eb.or([
      eb('created_at', '>=', start),
      eb.and([
        eb('mode', '=', 'batch'),
        eb('created_at', '>=', new Date(start.getTime() - 6 * 86400000)),
      ]),
    ]),
  ]);
}
export async function claimWeekCall(db: Kysely<Database>, coachId: string, importId: string) {
  return db
    .updateTable('plan_import_runs')
    .set((eb) => ({ week_calls: eb('week_calls', '+', 1) }))
    .where('id', '=', importId)
    .where('coach_id', '=', coachId)
    .where(activeRun)
    .whereRef('week_calls', '<', 'week_call_limit')
    .returning('id')
    .executeTakeFirst();
}
