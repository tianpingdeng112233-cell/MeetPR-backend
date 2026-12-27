import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../../db/types';
import { copy } from '../../i18n/copy';
import type { PreferredLocale } from '../../i18n/locale';
import type { Logger } from '../../logger';
import { prEntries } from './entries';
import { hiddenExercises } from './exercises';
import type { Profile } from './profile';

async function needsChoice(db: Kysely<Database>, user: string) {
  const bond = await db
    .selectFrom('bind_requests')
    .select('status')
    .where('student_id', '=', user)
    .where('status', 'in', ['accepted', 'pending'])
    .limit(1)
    .executeTakeFirst();
  if (bond) return false;
  const plan = await db
    .selectFrom('plans')
    .select('id')
    .where('trainee_id', '=', user)
    .where('status', '=', 'published')
    .limit(1)
    .executeTakeFirst();
  return !plan;
}

export function state(db: Kysely<Database>, user: string, locale?: PreferredLocale) {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute((trx) => readState(trx, user, locale));
}

async function readState(db: Transaction<Database>, user: string, locale?: PreferredLocale) {
  const profile = await db
    .selectFrom('self_train_profiles')
    .select('training_mode')
    .where('user_id', '=', user)
    .executeTakeFirst();
  return {
    training_mode: profile?.training_mode ?? 'coached',
    needs_choice: profile?.training_mode == null && (await needsChoice(db, user)),
    days: await db
      .selectFrom('self_train_days')
      .select(['id', 'name', 'position', 'exercise_ids'])
      .where('user_id', '=', user)
      .orderBy('position')
      .orderBy('id')
      .execute(),
    pr_entries: await prEntries(db, user),
    exercises: await hiddenExercises(db, user, locale),
  };
}

async function seedDays(
  trx: Transaction<Database>,
  user: string,
  logger: Logger,
  locale?: PreferredLocale,
) {
  const day = await trx
    .selectFrom('self_train_days')
    .select('id')
    .where('user_id', '=', user)
    .limit(1)
    .executeTakeFirst();
  if (day) return;
  const logged = await trx
    .selectFrom('set_logs')
    .select('exercise_id')
    .where('student_id', '=', user)
    .where('assumed', '=', false)
    .where((eb) => eb.or([eb('completed', '=', true), eb('failed', '=', true)]))
    .limit(1)
    .executeTakeFirst();
  if (logged) return;
  const own = await trx
    .selectFrom('self_workouts')
    .innerJoin('self_workout_exercises as e', 'e.workout_id', 'self_workouts.id')
    .innerJoin('self_workout_sets as s', 's.workout_exercise_id', 'e.id')
    .select('s.id')
    .where('self_workouts.user_id', '=', user)
    .limit(1)
    .executeTakeFirst();
  if (own) return;
  const defaults = [
    {
      name: locale === 'en' ? 'Squat & Bench Day' : `深蹲${copy(locale, '卧推')}日`,
      lifts: ['竞技深蹲', '竞技卧推'],
    },
    { name: locale === 'en' ? 'Deadlift Day' : '硬拉日', lifts: ['传统硬拉'] },
  ];
  const rows = await trx
    .selectFrom('exercises')
    .select(['id', 'name'])
    .where('created_by_coach_id', 'is', null)
    .where(
      'name',
      'in',
      defaults.flatMap((day) => day.lifts),
    )
    .orderBy('id')
    .execute();
  for (const [position, { name, lifts }] of defaults.entries()) {
    const exercise_ids: string[] = [];
    for (const lift of lifts) {
      const exercise = rows.find((row) => row.name === lift);
      if (exercise) exercise_ids.push(exercise.id);
      else logger.warn({ lift }, 'self_train_default_exercise_missing');
    }
    if (exercise_ids.length === lifts.length)
      await trx
        .insertInto('self_train_days')
        .values({ id: randomUUID(), user_id: user, name, position, exercise_ids })
        .execute();
  }
}

export async function changeMode(
  trx: Transaction<Database>,
  profile: Profile,
  mode: 'self' | 'coached',
  logger: Logger,
  locale?: PreferredLocale,
) {
  const first = mode === 'self' && profile.defaults_seeded_at === null;
  if (first) await seedDays(trx, profile.user_id, logger, locale);
  await trx
    .updateTable('self_train_profiles')
    .set({
      training_mode: mode,
      updated_at: new Date(),
      ...(first && { defaults_seeded_at: new Date() }),
    })
    .where('user_id', '=', profile.user_id)
    .execute();
  return readState(trx, profile.user_id, locale);
}
