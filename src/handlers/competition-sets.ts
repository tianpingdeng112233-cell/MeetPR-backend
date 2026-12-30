import type { Kysely } from 'kysely';
import type { Database, LiftFamily } from '../db/types';
import { resolveCompetitionFamily } from '../domain/e1rm';
import { dateOnly } from './serialization';

// Spec 053: imported sets raise only the PR comparison baseline. They cannot
// trigger a PR or contribute to any training 1RM calculation.
export function competitionSets(
  db: Kysely<Database>,
  studentId: string,
  scope: 'actual' | 'pr-trigger' | 'pr-history' = 'actual',
) {
  const query = db
    .selectFrom('set_logs as sl')
    .innerJoin('exercises as e', 'e.id', 'sl.exercise_id')
    .select(['sl.weight_kg', 'e.main_lift_family', 'e.is_competition_lift', 'e.competition_stance'])
    .where('sl.student_id', '=', studentId)
    .where('sl.is_warmup', '=', false)
    .where('sl.completed', '=', true)
    .where('sl.failed', '=', false)
    .$if(scope !== 'pr-trigger', (q) => q.where('sl.filled_by', 'is', null))
    .where('sl.weight_kg', 'is not', null);
  return scope !== 'pr-history' ? query.where('sl.assumed', '=', false) : query;
}

type Stance = Parameters<typeof resolveCompetitionFamily>[1];
export function competitionLift(
  row: Parameters<typeof resolveCompetitionFamily>[0] & { weight_kg: string | null },
  stance: Stance,
) {
  const family = resolveCompetitionFamily(row, stance);
  const kg = Number(row.weight_kg);
  return family && Number.isFinite(kg) && kg > 0 ? { family, kg } : null;
}

export interface TrainingLog {
  id: string;
  /** The lift family whatever the athlete's stance or style. */
  lift: LiftFamily;
  kg: number;
  date: string;
  /** Counts toward the training 1RM under the athlete's current stance and style. */
  counts: boolean;
}

const ANY_STANCE: Stance = { squat_stance: null, deadlift_style: null };

/**
 * Every completed set of a competition lift with at least one rep, oldest
 * first, in any stance or style. Weights are not capped.
 */
export async function trainingLogs(
  db: Kysely<Database>,
  studentId: string,
  stance: Stance,
): Promise<TrainingLog[]> {
  const rows = await competitionSets(db, studentId)
    .select(['sl.id', 'sl.logged_date'])
    .where('sl.reps', '>=', 1)
    .orderBy('sl.logged_date')
    .orderBy('sl.id')
    .execute();
  return rows.flatMap((row) => {
    const lift = competitionLift(row, ANY_STANCE);
    return lift
      ? [
          {
            id: row.id,
            lift: lift.family,
            kg: lift.kg,
            date: dateOnly(row.logged_date),
            counts: competitionLift(row, stance) !== null,
          },
        ]
      : [];
  });
}
