import { clearDaySkips } from './day-skips';
import { freezeWarmup, pendingWarmup } from './warmups';
import { completeAfterSet, dayHasLoggedSets } from './automatic-day-completion';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';

import type { Database } from '../db/types';
import { uuidEquals } from '../utils/uuid';
import { timestamp } from './serialization';

export interface SetLogInput {
  is_warmup?: boolean;
  plan_id: string;
  plan_day_id: string;
  plan_exercise_id: string;
  exercise_id: string;
  logged_date: string;
  /**
   * True only when the client sent logged_date explicitly. Old builds omit it
   * (the server fills today); their conflict updates must not drag a
   * historical set's logged_date to the server's current day.
   */
  update_logged_date: boolean;
  set_index: number;
  weight_kg: string | null;
  reps: number;
  rpe: string | null;
  actual_rir?: number | null;
  completed: boolean;
  failed: boolean;
}

export interface AdhocSetLogInput {
  plan_day_id?: string | null;
  exercise_id: string;
  logged_date: string;
  set_index: number;
  weight_kg: string | null;
  reps: number;
  rpe: string | null;
  actual_rir?: number | null;
  completed: boolean;
  failed: boolean;
}

export interface SetLogResult {
  id: string;
  logged_at: string;
}

function defaultFailed(value: boolean | undefined): boolean {
  return value ?? false;
}

/**
 * Resolve a plan exercise the student is allowed to log against (published
 * plan they own) and surface its exercise identity for the insert. Replaces
 * the boolean canLogSet (spec 010).
 */
export async function resolvePlanExercise(
  db: Kysely<Database>,
  planExerciseId: string,
  studentId: string,
): Promise<{ exerciseId: string; planDayId: string; planId: string; timezone: string } | null> {
  const row = await db
    .selectFrom('plan_exercises as pe')
    .innerJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
    .innerJoin('plans as p', 'p.id', 'pd.plan_id')
    .innerJoin('users as student', 'student.id', 'p.trainee_id')
    .select([
      'pe.exercise_id as exercise_id',
      'pd.id as plan_day_id',
      'p.id as plan_id',
      'student.timezone as timezone',
    ])
    .where('pe.id', '=', planExerciseId)
    .where('p.trainee_id', '=', studentId)
    .where('p.status', '=', 'published')
    .where('pd.is_rest', '=', false)
    .limit(1)
    .executeTakeFirst();

  return row === undefined
    ? null
    : {
        exerciseId: row.exercise_id,
        planDayId: row.plan_day_id,
        planId: row.plan_id,
        timezone: row.timezone,
      };
}

export async function canLogPlanDay(
  db: Kysely<Database>,
  planDayId: string,
  studentId: string,
): Promise<boolean> {
  const day = await db
    .selectFrom('plan_days as pd')
    .innerJoin('plans as p', 'p.id', 'pd.plan_id')
    .select('pd.id')
    .where('pd.id', '=', planDayId)
    .where('p.trainee_id', '=', studentId)
    .where('p.status', '=', 'published')
    .where('pd.is_rest', '=', false)
    .where('pd.is_placeholder', '=', false)
    .executeTakeFirst();
  return day !== undefined;
}

export async function exerciseExists(db: Kysely<Database>, exerciseId: string): Promise<boolean> {
  const row = await db
    .selectFrom('exercises')
    .select(sql<number>`1`.as('exists'))
    .where('id', '=', exerciseId)
    .limit(1)
    .executeTakeFirst();

  return row !== undefined;
}

export async function isAccessoryExercise(
  db: Kysely<Database>,
  exerciseId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('exercises')
    .select('exercise_type')
    .where('id', '=', exerciseId)
    .executeTakeFirst();
  return row?.exercise_type === 'accessory';
}

export class PlanDayRestError extends Error {}

export class SetLogValidationError extends Error {
  constructor(
    readonly code:
      | 'SETS_PLAN_EXERCISE_NOT_PUBLISHED'
      | 'SETS_RIR_ACCESSORY_ONLY'
      | 'SET_WARMUP_PLAN_REQUIRED'
      | 'SET_WARMUP_INDEX'
      | 'SET_WARMUP_LIMIT'
      | 'SET_WARMUP_CONFLICT'
      | 'SET_EXTRA_LIMIT',
    readonly status: 400 | 409 | 422,
  ) {
    super(code);
  }
}

async function withWritablePlanDay<T extends { id: string } | null>(
  db: Kysely<Database>,
  studentId: string,
  dayId: string | null,
  write: (db: Kysely<Database>) => Promise<T>,
  options: {
    warmupCapable: boolean;
    requireCoach?: boolean;
    completionEnabled: boolean;
    silentCompletionLeavesOpen: boolean;
  },
): Promise<T> {
  if (!dayId) return write(db);
  return db.transaction().execute(async (trx) => {
    // Legacy and offline writes must take the same locks as skip decisions.
    const owner = await trx
      .selectFrom('users')
      .select('timezone')
      .where('id', '=', studentId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const student = options.completionEnabled ? owner : null;
    const ref = await trx
      .selectFrom('plan_days')
      .select('plan_id')
      .where('id', '=', dayId)
      .executeTakeFirst();
    if (!ref) throw new PlanDayRestError('PLAN_DAY_NOT_ACTIVE');
    const plan = await trx
      .selectFrom('plans')
      .select(['id', 'status', 'trainee_id', 'coach_id'])
      .where('id', '=', ref.plan_id)
      .forUpdate()
      .executeTakeFirst();
    const day = await trx
      .selectFrom('plan_days')
      .select(['id', 'is_rest', 'is_placeholder'])
      .where('is_placeholder', '=', false)
      .where('id', '=', dayId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !plan ||
      !uuidEquals(plan.trainee_id, studentId) ||
      plan.status !== 'published' ||
      !day ||
      day.is_rest
    )
      throw new PlanDayRestError('PLAN_DAY_NOT_ACTIVE');
    if (options.requireCoach && plan.coach_id === null) {
      throw new SetLogValidationError('SET_WARMUP_PLAN_REQUIRED', 422);
    }
    const coachId = plan.coach_id;
    const first =
      student !== null && coachId !== null && !(await dayHasLoggedSets(trx, studentId, day.id));
    // Automatic completion follows this write. Any silent completions
    // concern earlier days which already have logs and cannot be backfilled.
    const snapshot =
      options.warmupCapable && (!student || first)
        ? await pendingWarmup(trx, coachId, day)
        : undefined;
    const saved = await write(trx);
    if (saved) await clearDaySkips(trx, [day.id]);
    if (saved && snapshot) await freezeWarmup(trx, day.id, snapshot);
    if (student && saved !== null)
      await completeAfterSet(
        trx,
        studentId,
        coachId,
        day.id,
        student.timezone,
        first,
        options.silentCompletionLeavesOpen,
      );
    return saved;
  });
}

export async function upsertSetLog(
  db: Kysely<Database>,
  studentId: string,
  input: SetLogInput,
  completionEnabled = false,
  silentCompletionLeavesOpen = false,
  warmupCapable = false,
): Promise<SetLogResult> {
  const failed = defaultFailed(input.failed);

  const saved = await withWritablePlanDay(
    db,
    studentId,
    input.plan_day_id,
    async (lockedDb) => {
      // The route resolved the exercise before taking the plan/day locks. A coach
      // may have replaced it while we waited. Take the FK lock before reading
      // the slot, even on the ON CONFLICT path that only updates an existing log.
      const current = await lockedDb
        .selectFrom('plan_exercises')
        .select('exercise_id')
        .where('id', '=', input.plan_exercise_id)
        .where('plan_day_id', '=', input.plan_day_id)
        .forKeyShare()
        .executeTakeFirst();
      if (!current) throw new SetLogValidationError('SETS_PLAN_EXERCISE_NOT_PUBLISHED', 400);
      if (
        input.actual_rir != null &&
        !uuidEquals(current.exercise_id, input.exercise_id) &&
        !(await isAccessoryExercise(lockedDb, current.exercise_id))
      ) {
        throw new SetLogValidationError('SETS_RIR_ACCESSORY_ONLY', 400);
      }
      const warmup = input.is_warmup ?? false;
      const existing = await lockedDb
        .selectFrom('set_logs')
        .select('is_warmup')
        .where('student_id', '=', studentId)
        .where('plan_exercise_id', '=', input.plan_exercise_id)
        .where('set_index', '=', input.set_index)
        .executeTakeFirst();
      if (existing && existing.is_warmup !== warmup) {
        throw new SetLogValidationError('SET_WARMUP_CONFLICT', 409);
      }
      const prescribed = await lockedDb
        .selectFrom('plan_sets')
        .select((eb) => eb.fn.countAll<string | number>().as('count'))
        .where('plan_exercise_id', '=', input.plan_exercise_id)
        .executeTakeFirstOrThrow();
      const prescribedCount = Number(prescribed.count);
      if (warmup && input.set_index < prescribedCount) {
        throw new SetLogValidationError('SET_WARMUP_INDEX', 422);
      }
      if (!existing && input.set_index >= prescribedCount) {
        const count = await lockedDb
          .selectFrom('set_logs')
          .select((eb) => eb.fn.countAll<string | number>().as('count'))
          .where('student_id', '=', studentId)
          .where('plan_exercise_id', '=', input.plan_exercise_id)
          .where('is_warmup', '=', warmup)
          .$if(!warmup, (query) => query.where('set_index', '>=', prescribedCount))
          .executeTakeFirstOrThrow();
        if (Number(count.count) >= (warmup ? 5 : 10)) {
          throw new SetLogValidationError(warmup ? 'SET_WARMUP_LIMIT' : 'SET_EXTRA_LIMIT', 422);
        }
      }
      return lockedDb
        .insertInto('set_logs')
        .values({
          student_id: studentId,
          plan_exercise_id: input.plan_exercise_id,
          exercise_id: current.exercise_id,
          logged_date: input.logged_date,
          set_index: input.set_index,
          weight_kg: input.weight_kg,
          reps: input.reps,
          rpe: input.rpe,
          actual_rir: input.actual_rir ?? null,
          completed: input.completed,
          failed,
          filled_by: null,
          assumed: false,
          is_warmup: input.is_warmup ?? false,
        })
        .onConflict((oc) =>
          input.update_logged_date
            ? oc.columns(['student_id', 'plan_exercise_id', 'set_index']).doUpdateSet({
                weight_kg: (eb) => eb.ref('excluded.weight_kg'),
                reps: (eb) => eb.ref('excluded.reps'),
                rpe: (eb) => eb.ref('excluded.rpe'),
                ...(input.actual_rir !== undefined || input.rpe !== null
                  ? { actual_rir: input.actual_rir ?? null }
                  : {}),
                completed: (eb) => eb.ref('excluded.completed'),
                failed: (eb) => eb.ref('excluded.failed'),
                filled_by: null,
                assumed: false,
                logged_date: (eb) => eb.ref('excluded.logged_date'),
                logged_at: sql<Date>`now()`,
              })
            : oc.columns(['student_id', 'plan_exercise_id', 'set_index']).doUpdateSet({
                weight_kg: (eb) => eb.ref('excluded.weight_kg'),
                reps: (eb) => eb.ref('excluded.reps'),
                rpe: (eb) => eb.ref('excluded.rpe'),
                ...(input.actual_rir !== undefined || input.rpe !== null
                  ? { actual_rir: input.actual_rir ?? null }
                  : {}),
                completed: (eb) => eb.ref('excluded.completed'),
                failed: (eb) => eb.ref('excluded.failed'),
                filled_by: null,
                assumed: false,
                logged_at: sql<Date>`now()`,
              }),
        )
        .returning(['id', 'logged_at'])
        .executeTakeFirstOrThrow();
    },
    {
      requireCoach: input.is_warmup ?? false,
      completionEnabled,
      silentCompletionLeavesOpen,
      warmupCapable,
    },
  );

  return {
    id: saved.id,
    logged_at: timestamp(saved.logged_at),
  };
}

export class AdhocDayConflictError extends Error {}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

async function updateAdhocSetLog(
  db: Kysely<Database>,
  studentId: string,
  input: AdhocSetLogInput,
): Promise<SetLogResult | null> {
  const row = await db
    .updateTable('set_logs')
    .set({
      weight_kg: input.weight_kg,
      reps: input.reps,
      rpe: input.rpe,
      ...(input.actual_rir !== undefined || input.rpe !== null
        ? { actual_rir: input.actual_rir ?? null }
        : {}),
      completed: input.completed,
      failed: input.failed,
      filled_by: null,
      assumed: false,
      logged_at: sql<Date>`now()`,
    })
    .where('student_id', '=', studentId)
    .where('exercise_id', '=', input.exercise_id)
    .where('logged_date', '=', input.logged_date)
    .where('set_index', '=', input.set_index)
    .where('adhoc', '=', true)
    .where('plan_day_id', input.plan_day_id == null ? 'is' : '=', input.plan_day_id ?? null)
    .returning(['id', 'logged_at'])
    .executeTakeFirst();

  return row === undefined ? null : { id: row.id, logged_at: timestamp(row.logged_at) };
}

// Day-linked writes share the plan lock. A unique-key race with another day or a
// free-standing write is resolved after the losing statement/transaction rolls back.
export async function upsertAdhocSetLog(
  db: Kysely<Database>,
  studentId: string,
  input: AdhocSetLogInput,
  completionEnabled = false,
  silentCompletionLeavesOpen = false,
  warmupCapable = false,
): Promise<SetLogResult> {
  const dayId = input.plan_day_id ?? null;
  const options = { completionEnabled, silentCompletionLeavesOpen, warmupCapable };
  try {
    return await withWritablePlanDay(
      db,
      studentId,
      dayId,
      async (lockedDb) => {
        const existing = await updateAdhocSetLog(lockedDb, studentId, input);
        if (existing) return existing;
        const row = await lockedDb
          .insertInto('set_logs')
          .values({
            student_id: studentId,
            plan_exercise_id: null,
            plan_day_id: dayId,
            exercise_id: input.exercise_id,
            logged_date: input.logged_date,
            adhoc: true,
            set_index: input.set_index,
            weight_kg: input.weight_kg,
            reps: input.reps,
            rpe: input.rpe,
            actual_rir: input.actual_rir ?? null,
            completed: input.completed,
            failed: input.failed,
            assumed: false,
          })
          .returning(['id', 'logged_at'])
          .executeTakeFirstOrThrow();
        return { id: row.id, logged_at: timestamp(row.logged_at) };
      },
      options,
    );
  } catch (error: unknown) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const raced = await withWritablePlanDay(
      db,
      studentId,
      input.plan_day_id ?? null,
      (lockedDb) => updateAdhocSetLog(lockedDb, studentId, input),
      options,
    );
    if (raced === null) {
      const existing = await db
        .selectFrom('set_logs')
        .select('plan_day_id')
        .where('student_id', '=', studentId)
        .where('exercise_id', '=', input.exercise_id)
        .where('logged_date', '=', input.logged_date)
        .where('set_index', '=', input.set_index)
        .where('adhoc', '=', true)
        .executeTakeFirst();
      if (
        existing &&
        !(existing.plan_day_id === null && input.plan_day_id == null) &&
        !uuidEquals(existing.plan_day_id, input.plan_day_id)
      ) {
        throw new AdhocDayConflictError('SETS_ADHOC_DAY_CONFLICT');
      }
      throw error;
    }
    return raced;
  }
}
