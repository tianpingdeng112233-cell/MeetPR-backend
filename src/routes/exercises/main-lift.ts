import { sql, type Transaction } from 'kysely';

import type { Database } from '../../db/types';
import { canonicalAttribute } from './adoption';

// The visibility query also binds the coach. Large import groups must fit
// in one ordered lock statement even above the 65,535 parameter limit.
export function matchesExerciseIds(ids: string[]) {
  return ids.length >= 65535
    ? sql<boolean>`exercises.id = ANY(${ids}::uuid[])`
    : sql<boolean>`exercises.id IN (${sql.join(ids)})`;
}

// Callers hold the catalog rows for new references, or the plan row for an
// unchanged reference. A separate read sees the final link after a lock wait.
export async function mainLiftFlags(trx: Transaction<Database>, ids: string[]) {
  if (!ids.length) return new Map<string, boolean>();
  const rows = await trx
    .selectFrom('exercises')
    .leftJoin('exercises as canonical', 'canonical.id', 'exercises.canonical_exercise_id')
    .select(['exercises.id', canonicalAttribute('exercise_type').as('effective_type')])
    .where(matchesExerciseIds(ids))
    .execute();
  return new Map(rows.map((row) => [row.id, row.effective_type !== 'accessory']));
}

export async function refreshPlanMainLiftFlags(trx: Transaction<Database>, ids: string[]) {
  const flags = await mainLiftFlags(trx, ids);
  // Use the same order as plan tree edits. Wait for any in-flight PATCH before
  // testing which flags differ, including on rows that already have logs.
  await trx
    .selectFrom('plan_exercises')
    .select('id')
    .where('exercise_id', 'in', ids)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();

  for (const flag of [true, false]) {
    const matching = ids.filter((id) => flags.get(id) === flag);
    if (!matching.length) continue;
    await trx
      .updateTable('plan_exercises')
      .set({ is_main_lift: flag })
      .where('exercise_id', 'in', matching)
      .where('is_main_lift', '!=', flag)
      .execute();
  }
}
