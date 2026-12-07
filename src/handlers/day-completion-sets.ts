import type { Transaction } from 'kysely';
import type { Database } from '../db/types';

export interface CompletionFill {
  plan_exercise_id: string;
  set_index: number;
  weight_kg: string | null;
  reps: number;
  rpe?: string | null | undefined;
}

export function slotKey(exerciseId: string, index: number): string {
  return exerciseId.toLowerCase() + '/' + String(index);
}

// Set indices are positions in the sorted prescription, including when set numbers have gaps.
export async function prescriptionResults(
  db: Transaction<Database>,
  studentId: string,
  dayId: string,
) {
  const sets = await db
    .selectFrom('plan_sets as s')
    .innerJoin('plan_exercises as e', 'e.id', 's.plan_exercise_id')
    .selectAll('s')
    .select('e.exercise_id')
    .where('e.plan_day_id', '=', dayId)
    .orderBy('s.plan_exercise_id')
    .orderBy('s.set_number')
    .execute();
  const logs = await db
    .selectFrom('set_logs as l')
    .innerJoin('plan_exercises as e', 'e.id', 'l.plan_exercise_id')
    .select(['e.id', 'l.set_index'])
    .where('e.plan_day_id', '=', dayId)
    .where('l.student_id', '=', studentId)
    .where((eb) => eb.or([eb('l.completed', '=', true), eb('l.failed', '=', true)]))
    .execute();
  const results = new Set(logs.map((l) => slotKey(l.id, l.set_index)));
  const slots = new Map<string, CompletionFill & { exercise_id: string }>();
  const indices = new Map<string, number>();
  for (const s of sets) {
    const index = indices.get(s.plan_exercise_id) ?? 0;
    indices.set(s.plan_exercise_id, index + 1);
    // Modern prescriptions can pair a concrete load with a percentage or RPE.
    // Legacy projections for other load modes are not actual weights or RPEs.
    const legacy = s.load_mode === null;
    const fixedWeight =
      s.target_weight ?? (legacy && s.intensity_mode === 'weight' ? s.target_value : null);
    const targetRpe =
      s.target_rpe ?? (legacy && s.intensity_mode === 'rpe' ? s.target_value : null);
    slots.set(slotKey(s.plan_exercise_id, index), {
      plan_exercise_id: s.plan_exercise_id,
      exercise_id: s.exercise_id,
      set_index: index,
      reps: s.target_reps,
      weight_kg: fixedWeight,
      rpe: targetRpe,
    });
  }
  return { slots, results };
}

export async function fillDaySets(
  db: Transaction<Database>,
  options: {
    studentId: string;
    dayId: string;
    date: string;
    at: Date;
    source: 'hold' | 'silent';
    fill?: readonly CompletionFill[];
    remaining: boolean;
  },
) {
  const { studentId, dayId, date, at, source, fill = [], remaining } = options;
  const { slots, results } = await prescriptionResults(db, studentId, dayId);
  const overrides = new Map(fill.map((row) => [slotKey(row.plan_exercise_id, row.set_index), row]));
  if ([...overrides.keys()].some((key) => !slots.has(key))) return false;
  const values = [...slots].flatMap(([key, slot]) => {
    const supplied = overrides.get(key);
    if (results.has(key) || (!remaining && !supplied)) return [];
    const result = supplied ?? slot;
    return [
      {
        ...slot,
        weight_kg: result.weight_kg,
        reps: result.reps,
        rpe: result.rpe ?? null,
        actual_rir: null,
        student_id: studentId,
        logged_at: at,
        logged_date: date,
        completed: true,
        failed: false,
        filled_by: source,
        assumed: true,
      },
    ];
  });
  if (values.length)
    await db
      .insertInto('set_logs')
      .values(values)
      .onConflict((oc) =>
        oc
          .columns(['student_id', 'plan_exercise_id', 'set_index'])
          .doUpdateSet((eb) => ({
            reps: eb.ref('excluded.reps'),
            weight_kg: eb.ref('excluded.weight_kg'),
            rpe: eb.ref('excluded.rpe'),
            actual_rir: null,
            logged_at: at,
            logged_date: date,
            completed: true,
            failed: false,
            assumed: true,
            filled_by: source,
          }))
          .where('set_logs.completed', '=', false)
          .where('set_logs.failed', '=', false),
      )
      .execute();
  return true;
}
