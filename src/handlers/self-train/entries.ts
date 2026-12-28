import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type { Database } from '../../db/types';
import { normalizeDateOnly } from '../../utils/date';
import { checkExercises } from './exercises';
import { checkOwner, SelfTrainError } from './profile';
import type { day, pr } from './schemas';

export async function saveDay(
  trx: Transaction<Database>,
  user: string,
  id: string,
  input: z.infer<typeof day>,
) {
  const existing = await trx
    .selectFrom('self_train_days')
    .select('user_id')
    .where('id', '=', id)
    .executeTakeFirst();
  checkOwner(existing, user);
  if (!existing) {
    const { count } = await trx
      .selectFrom('self_train_days')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('user_id', '=', user)
      .executeTakeFirstOrThrow();
    if (Number(count) >= 50) throw new SelfTrainError(409, 'SELF_DAY_LIMIT');
  }
  await checkExercises(trx, user, input.exercise_ids);
  const saved = await trx
    .insertInto('self_train_days')
    .values({ id, user_id: user, ...input })
    .onConflict((oc) =>
      oc
        .column('id')
        .doUpdateSet({ ...input, updated_at: new Date() })
        .where('self_train_days.user_id', '=', user),
    )
    .returning(['id', 'name', 'exercise_ids', 'position'])
    .executeTakeFirst();
  if (!saved) throw new SelfTrainError(404, 'SELF_NOT_FOUND');
  return saved;
}

export async function deleteDay(trx: Transaction<Database>, user: string, id: string) {
  const day = await trx
    .selectFrom('self_train_days')
    .select('user_id')
    .where('id', '=', id)
    .executeTakeFirst();
  checkOwner(day, user);
  await trx
    .deleteFrom('self_train_days')
    .where('id', '=', id)
    .where('user_id', '=', user)
    .execute();
}

const prFields = ['id', 'lift', 'entry_date', 'weight_kg', 'recorded_at'] as const;
function toPr(row: {
  id: string;
  lift: string;
  entry_date: string;
  weight_kg: string;
  recorded_at: Date;
}) {
  return {
    ...row,
    entry_date: normalizeDateOnly(row.entry_date),
    weight_kg: Number(row.weight_kg),
    recorded_at: row.recorded_at.toISOString(),
  };
}

export async function prEntries(db: Kysely<Database>, user: string) {
  const entries = await db
    .selectFrom('self_pr_entries')
    .select(prFields)
    .where('user_id', '=', user)
    .orderBy('recorded_at')
    .orderBy('id')
    .execute();
  return entries.map(toPr);
}

export async function savePr(
  trx: Transaction<Database>,
  user: string,
  id: string,
  input: z.infer<typeof pr>,
) {
  const existing = await trx
    .selectFrom('self_pr_entries')
    .select('user_id')
    .where('id', '=', id)
    .executeTakeFirst();
  checkOwner(existing, user);
  const saved = await trx
    .insertInto('self_pr_entries')
    .values({ id, user_id: user, ...input })
    .onConflict((oc) =>
      oc
        .column('id')
        .doUpdateSet({ ...input, updated_at: new Date() })
        .where('self_pr_entries.user_id', '=', user),
    )
    .returning(prFields)
    .executeTakeFirst();
  if (!saved) throw new SelfTrainError(404, 'SELF_NOT_FOUND');
  return toPr(saved);
}
