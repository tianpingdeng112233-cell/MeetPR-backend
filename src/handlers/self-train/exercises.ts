import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';
import type { PreferredLocale } from '../../i18n/locale';
import { canonicalAttribute } from '../../routes/exercises/adoption';
import { toExercise } from '../../routes/plans/serialization';
import { SelfTrainError } from './profile';

type Db = Kysely<Database>;

// Student half of GET /exercises. A draft or a binding alone grants no access.
function published(db: Db, user: string) {
  return db
    .selectFrom('plan_exercises')
    .innerJoin('plan_days', 'plan_days.id', 'plan_exercises.plan_day_id')
    .innerJoin('plans', 'plans.id', 'plan_days.plan_id')
    .select('plan_exercises.exercise_id')
    .where('plans.trainee_id', '=', user)
    .where('plans.status', '=', 'published');
}

function history(db: Db, user: string) {
  return db
    .selectFrom('set_logs')
    .select('exercise_id')
    .where('student_id', '=', user)
    .where('assumed', '=', false)
    .where((eb) => eb.or([eb('completed', '=', true), eb('failed', '=', true)]))
    .union(db.selectFrom('self_train_exercises').select('exercise_id').where('user_id', '=', user));
}

function catalog(db: Db) {
  return db
    .selectFrom('exercises')
    .leftJoin('exercises as canonical', 'canonical.id', 'exercises.canonical_exercise_id')
    .select([
      'exercises.id',
      'exercises.name',
      'exercises.created_by_coach_id',
      'exercises.created_at',
      'exercises.canonical_exercise_id',
      canonicalAttribute('name_en').as('name_en'),
      canonicalAttribute('exercise_type').as('exercise_type'),
      canonicalAttribute('main_lift_family').as('main_lift_family'),
      canonicalAttribute('is_competition_lift').as('is_competition_lift'),
      canonicalAttribute('competition_stance').as('competition_stance'),
      canonicalAttribute('muscle_groups').as('muscle_groups'),
      canonicalAttribute('equipment').as('equipment'),
      canonicalAttribute('movement_pattern').as('movement_pattern'),
    ]);
}

export async function checkExercises(db: Db, user: string, ids: string[]) {
  if (!ids.length) return [];
  const allowed = await catalog(db)
    .where('exercises.id', 'in', ids)
    .where((eb) =>
      eb.or([
        eb('exercises.created_by_coach_id', 'is', null),
        eb('exercises.id', 'in', published(db, user)),
        eb('exercises.id', 'in', history(db, user)),
      ]),
    )
    .execute();
  const custom = allowed.filter((row) => row.created_by_coach_id).map((row) => toExercise(row));
  if (allowed.length !== ids.length) {
    const missing = ids.filter((id) => !allowed.some((row) => row.id === id));
    const saved = await db
      .selectFrom('self_train_exercises')
      .select('snapshot')
      .where('user_id', '=', user)
      .where('exercise_id', 'in', missing)
      .execute();
    if (saved.length !== missing.length) throw new SelfTrainError(400, 'SELF_EXERCISE_NOT_FOUND');
    custom.push(...saved.map((row) => row.snapshot));
  }
  return custom;
}

export async function hiddenExercises(db: Db, user: string, locale?: PreferredLocale) {
  // PUT mode holds the profile lock. Read all externally mutable catalog and
  // coaching data in one statement so a deletion cannot split the response.
  const rows = await catalog(db)
    .rightJoin(history(db, user).as('h'), 'h.exercise_id', 'exercises.id')
    .leftJoin('self_train_exercises as saved', (join) =>
      join.onRef('saved.exercise_id', '=', 'h.exercise_id').on('saved.user_id', '=', user),
    )
    .select('saved.snapshot')
    .where((eb) =>
      eb.or([eb('exercises.id', 'is', null), eb('exercises.created_by_coach_id', 'is not', null)]),
    )
    .where('h.exercise_id', 'not in', published(db, user))
    .orderBy('h.exercise_id')
    .execute();
  return rows.flatMap((row) => (row.id ? toExercise(row, locale) : (row.snapshot ?? [])));
}
