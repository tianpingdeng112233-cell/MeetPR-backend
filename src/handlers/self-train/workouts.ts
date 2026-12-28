import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Kysely, Selectable, Transaction, Insertable } from 'kysely';
import type { Database, SelfWorkoutsTable, SelfWorkoutSetsTable } from '../../db/types';
import { localCalendarDate, normalizeDateOnly } from '../../utils/date';
import { checkExercises } from './exercises';
import { checkOwner, SelfTrainError, type Profile } from './profile';
import type { Workout } from './schemas';

type Trx = Transaction<Database>;
type Row = Selectable<SelfWorkoutsTable>;
type Exercise = Workout['exercises'][number];

async function loadExercises(db: Kysely<Database>, ids: string[]) {
  const byWorkout = new Map<string, Exercise[]>();
  if (!ids.length) return byWorkout;
  const rows = await db
    .selectFrom('self_workout_exercises as e')
    .innerJoin('self_workout_sets as s', 's.workout_exercise_id', 'e.id')
    .select([
      'e.workout_id',
      'e.exercise_id',
      'e.note',
      's.workout_exercise_id',
      's.is_warmup',
      's.weight_kg',
      's.reps',
      's.rpe',
      's.failed',
      's.completed_at',
    ])
    .where('e.workout_id', 'in', ids)
    .orderBy('e.workout_id')
    .orderBy('e.position')
    .orderBy('s.position')
    .execute();
  const byId = new Map<string, Exercise>();
  for (const row of rows) {
    let exercise = byId.get(row.workout_exercise_id);
    if (!exercise) {
      exercise = { exercise_id: row.exercise_id, note: row.note, sets: [] };
      byId.set(row.workout_exercise_id, exercise);
      const list = byWorkout.get(row.workout_id) ?? [];
      list.push(exercise);
      byWorkout.set(row.workout_id, list);
    }
    exercise.sets.push({
      is_warmup: row.is_warmup,
      weight_kg: row.weight_kg === null ? null : Number(row.weight_kg),
      reps: row.reps,
      rpe: row.rpe === null ? null : Number(row.rpe),
      failed: row.failed,
      completed_at: row.completed_at,
    });
  }
  return byWorkout;
}

function serialize(row: Row, exercises: Map<string, Exercise[]>) {
  const header = { id: row.id, revision: row.revision, sync_seq: Number(row.sync_seq) };
  if (row.deleted_at) return { ...header, deleted: true };
  return {
    ...header,
    workout_date: normalizeDateOnly(row.workout_date),
    name: row.name,
    started_at: row.started_at,
    finished_at: row.finished_at,
    ended_at: row.ended_at,
    paused_seconds: row.paused_seconds,
    backfilled: row.backfilled,
    reflection: row.reflection,
    exercises: exercises.get(row.id) ?? [],
  };
}

export function listWorkouts(
  db: Kysely<Database>,
  user: string,
  { after, limit }: { after: number; limit: number },
) {
  return db.transaction().execute(async (trx) => {
    // Keep headers and sets at the same revision across both reads.
    const profile = await trx
      .selectFrom('self_train_profiles')
      .select('user_id')
      .where('user_id', '=', user)
      .forShare()
      .executeTakeFirst();
    if (!profile) return { workouts: [], next: after, has_more: false };
    const rows = await trx
      .selectFrom('self_workouts')
      .selectAll()
      .where('user_id', '=', user)
      .where('sync_seq', '>', String(after))
      .orderBy('sync_seq')
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);
    const exercises = await loadExercises(
      trx,
      page.map((row) => row.id),
    );
    const workouts = page.map((row) => serialize(row, exercises));
    return { workouts, next: workouts.at(-1)?.sync_seq ?? after, has_more: rows.length > limit };
  });
}

async function replaceExercises(trx: Trx, id: string, exercises: Exercise[]) {
  await trx.deleteFrom('self_workout_exercises').where('workout_id', '=', id).execute();
  if (!exercises.length) return;
  const sets: Insertable<SelfWorkoutSetsTable>[] = [];
  const rows = exercises.map(({ exercise_id, note, sets: items }, position) => {
    const exerciseId = randomUUID();
    items.forEach((set, index) =>
      sets.push({ ...set, workout_exercise_id: exerciseId, position: index }),
    );
    return { id: exerciseId, workout_id: id, position, exercise_id, note };
  });
  await trx.insertInto('self_workout_exercises').values(rows).execute();
  await trx.insertInto('self_workout_sets').values(sets).execute();
}

async function nextSeq(trx: Trx, profile: Profile) {
  const sync_seq = String(BigInt(profile.sync_seq) + 1n);
  await trx
    .updateTable('self_train_profiles')
    .set({ sync_seq, updated_at: new Date() })
    .where('user_id', '=', profile.user_id)
    .execute();
  return sync_seq;
}

async function findWorkout(trx: Trx, user: string, id: string) {
  const row = await trx
    .selectFrom('self_workouts')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  checkOwner(row, user);
  return row;
}

async function writeHeader(
  trx: Trx,
  user: string,
  id: string,
  row: Row | undefined,
  values: Omit<Insertable<SelfWorkoutsTable>, 'id' | 'user_id'>,
) {
  if (row) {
    await trx
      .updateTable('self_workouts')
      .set(values)
      .where('id', '=', id)
      .where('user_id', '=', user)
      .execute();
  } else {
    // Different users lock different profiles and could race for the same client UUID.
    const inserted = await trx
      .insertInto('self_workouts')
      .values({ ...values, user_id: user, id })
      .onConflict((oc) => oc.column('id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) throw new SelfTrainError(404, 'SELF_NOT_FOUND');
  }
}

export async function saveWorkout(trx: Trx, profile: Profile, id: string, input: Workout) {
  const user = profile.user_id;
  const row = await findWorkout(trx, user, id);
  if (row && input.revision <= row.revision) {
    const current = serialize(row, await loadExercises(trx, [id]));
    if (isDeepStrictEqual(current, { ...input, id, sync_seq: current.sync_seq })) return current;
    throw new SelfTrainError(409, 'SELF_WORKOUT_STALE', current);
  }
  const { exercises, ...fields } = input;
  if (fields.finished_at && !exercises.length) throw new SelfTrainError(422, 'SELF_WORKOUT_EMPTY');
  // UTC+14 is the earliest local midnight, regardless of account timezone.
  if (fields.workout_date > localCalendarDate(new Date(), 'Pacific/Kiritimati'))
    throw new SelfTrainError(400, 'VALIDATION_ERROR');
  const snapshots = await checkExercises(
    trx,
    user,
    exercises.map((e) => e.exercise_id),
  );
  const sync_seq = await nextSeq(trx, profile);
  const values = { ...fields, sync_seq, deleted_at: null, updated_at: new Date() };
  await writeHeader(trx, user, id, row, values);
  if (snapshots.length)
    await trx
      .insertInto('self_train_exercises')
      .values(snapshots.map((snapshot) => ({ user_id: user, exercise_id: snapshot.id, snapshot })))
      .onConflict((oc) =>
        oc.columns(['user_id', 'exercise_id']).doUpdateSet({
          snapshot: (eb) => eb.ref('excluded.snapshot'),
          updated_at: new Date(),
        }),
      )
      .execute();
  await replaceExercises(trx, id, exercises);
  return { ...input, id, sync_seq: Number(sync_seq) };
}

export async function deleteWorkout(trx: Trx, profile: Profile, id: string, revision: number) {
  const row = await findWorkout(trx, profile.user_id, id);
  if (row && revision <= row.revision) {
    if (row.deleted_at) return;
    const current = serialize(row, await loadExercises(trx, [id]));
    throw new SelfTrainError(409, 'SELF_WORKOUT_STALE', current);
  }
  const sync_seq = await nextSeq(trx, profile);
  const now = new Date();
  // A delete can arrive before the first save. Supply the required timestamps
  // without exposing them on the wire or retaining the original session times.
  await writeHeader(trx, profile.user_id, id, row, {
    revision,
    sync_seq,
    deleted_at: now,
    updated_at: now,
    workout_date: now.toISOString().slice(0, 10),
    started_at: now,
    name: null,
    reflection: null,
    finished_at: null,
    ended_at: null,
    paused_seconds: 0,
    backfilled: false,
  });
  if (row && !row.deleted_at) await replaceExercises(trx, id, []);
}
