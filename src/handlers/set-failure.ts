import type { Kysely } from 'kysely';
import type { Database, SetType } from '../db/types';

// set_index is zero-based in set_number order, even with gaps. Extra sets repeat the last type.
export function isToFailure(sets: readonly { set_type: SetType }[] | undefined, index: number) {
  return (sets?.[index] ?? sets?.at(-1))?.set_type === 'failed';
}

export async function loadFailureLookup(db: Kysely<Database>, planExerciseIds: (string | null)[]) {
  const ids = [...new Set(planExerciseIds.filter((id) => id !== null))];
  const byPlanExercise = new Map<string, { set_type: SetType }[]>();
  if (ids.length) {
    const rows = await db
      .selectFrom('plan_sets')
      .select(['plan_exercise_id', 'set_type'])
      .where('plan_exercise_id', 'in', ids)
      .orderBy('plan_exercise_id')
      .orderBy('set_number')
      .execute();
    for (const row of rows) {
      const sets = byPlanExercise.get(row.plan_exercise_id) ?? [];
      sets.push(row);
      byPlanExercise.set(row.plan_exercise_id, sets);
    }
  }
  return (id: string | null, index: number | null) =>
    id !== null && index !== null && isToFailure(byPlanExercise.get(id), index);
}
