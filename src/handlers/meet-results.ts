import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';

import { hasAcceptedBond } from '../db/bonds';
import {
  LIFT_FAMILIES,
  type Database,
  type Gender,
  type LiftFamily,
  type MeetResultsTable,
} from '../db/types';
import { attemptGood, bestAttempts, glPoints, meetTotal } from '../domain/meet-result';
import type { MeetResultInput } from '../routes/meet-result-input';
import { localCalendarDate, utcDateOnly } from '../utils/date';
import { setStudentOneRm, type OneRmPatch } from './onboarding';
import { dateOnly, decimal } from './serialization';

type Db = Kysely<Database>;
type Meet = Selectable<MeetResultsTable>;

export class InvalidMeetFields extends Error {
  constructor(readonly fields: string[]) {
    super('Invalid meet result');
  }
}

function history(db: Db, student: string) {
  return db
    .selectFrom('meet_results')
    .selectAll()
    .where('student_id', '=', student)
    .orderBy('meet_date', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
}

// Rows are newest first, so replacing on equality selects the earliest tie.
function bestTotalId(rows: Meet[]) {
  let highest = -Infinity;
  let id: string | undefined;
  for (const row of rows) {
    if (row.total_kg !== null && Number(row.total_kg) >= highest) {
      highest = Number(row.total_kg);
      id = row.id;
    }
  }
  return id;
}

function summary(row: Meet, winner: string | undefined) {
  return {
    id: row.id,
    name: row.name,
    meet_date: dateOnly(row.meet_date),
    federation: row.federation,
    weight_class: row.weight_class,
    equipment: row.equipment,
    place: row.place,
    entry_mode: row.entry_mode,
    squat_best_kg: decimal(row.squat_best_kg, 2),
    bench_best_kg: decimal(row.bench_best_kg, 2),
    deadlift_best_kg: decimal(row.deadlift_best_kg, 2),
    total_kg: decimal(row.total_kg, 2),
    gl_points: decimal(row.gl_points, 2),
    is_total_pr: row.id === winner,
  };
}

async function detail(db: Db, student: string, id: string) {
  const rows = await history(db, student);
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  const previous = rows.filter((r) => dateOnly(r.meet_date) < dateOnly(row.meet_date));
  const previousTotal = previous.find((r) => r.total_kg !== null)?.total_kg ?? null;
  function newRecord(field: 'total_kg' | 'squat_best_kg' | 'bench_best_kg' | 'deadlift_best_kg') {
    const value = row?.[field];
    return (
      value != null && previous.every((r) => r[field] === null || Number(value) > Number(r[field]))
    );
  }
  const attempts =
    row.entry_mode === 'attempts'
      ? await db
          .selectFrom('meet_result_attempts')
          .select(['lift', 'attempt_no', 'weight_kg', 'lights', 'good'])
          .where('meet_result_id', '=', id)
          .orderBy(sql`CASE lift WHEN 'squat' THEN 1 WHEN 'bench' THEN 2 ELSE 3 END`)
          .orderBy('attempt_no')
          .execute()
      : [];
  return {
    ...summary(row, bestTotalId(rows)),
    bodyweight_kg: decimal(row.bodyweight_kg, 2),
    lights_recorded: row.lights_recorded,
    from_target: row.from_target,
    attempts: attempts.map((a) => ({ ...a, weight_kg: decimal(a.weight_kg, 2) })),
    records: {
      total: previousTotal !== null && newRecord('total_kg'),
      squat: newRecord('squat_best_kg'),
      bench: newRecord('bench_best_kg'),
      deadlift: newRecord('deadlift_best_kg'),
    },
    previous_total_delta_kg:
      row.total_kg !== null && previousTotal !== null
        ? (Number(row.total_kg) - Number(previousTotal)).toFixed(2)
        : null,
  };
}

function userRow(trx: Transaction<Database>, student: string) {
  return trx.selectFrom('users').select('timezone').where('id', '=', student);
}

function scoreEntry(input: MeetResultInput, gender: Gender | null) {
  const attempts =
    input.entry_mode === 'best'
      ? []
      : input.attempts.map((a) => {
          const lights = input.lights_recorded && a.weight_kg !== null ? (a.lights ?? null) : null;
          return {
            lift: a.lift,
            attempt_no: a.attempt_no,
            weight_kg: a.weight_kg,
            lights,
            good: attemptGood(a.weight_kg, lights, a.good ?? null),
          };
        });
  const best = input.entry_mode === 'best' ? input.best : bestAttempts(attempts);
  const total = meetTotal(best);
  const points = glPoints(total, input.bodyweight_kg, gender, input.equipment);
  if (points !== null && Math.abs(Number(points)) >= 10000)
    throw new InvalidMeetFields(['bodyweight_kg']);
  const values = {
    name: input.name,
    meet_date: input.meet_date,
    federation: input.federation,
    weight_class: input.weight_class,
    equipment: input.equipment,
    bodyweight_kg: input.bodyweight_kg,
    place: input.place ?? null,
    entry_mode: input.entry_mode,
    lights_recorded: input.entry_mode === 'attempts' && input.lights_recorded,
    squat_best_kg: best.squat,
    bench_best_kg: best.bench,
    deadlift_best_kg: best.deadlift,
    total_kg: total,
    gl_points: points,
  };
  return { values, attempts };
}

export async function saveMeet(db: Db, student: string, input: MeetResultInput, id?: string) {
  return db.transaction().execute(async (trx) => {
    const { timezone } = await userRow(trx, student).forUpdate().executeTakeFirstOrThrow();
    if (
      id &&
      !(await trx
        .selectFrom('meet_results')
        .select('id')
        .where('id', '=', id)
        .where('student_id', '=', student)
        .executeTakeFirst())
    )
      return null;
    const now = new Date();
    let today: string;
    try {
      today = localCalendarDate(now, timezone);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      today = utcDateOnly(now);
    }
    if (input.meet_date > today) throw new InvalidMeetFields(['meet_date']);

    // Lock the profile even on first use. Onboarding may independently edit
    // gender or the target while a student is saving this meet.
    await trx
      .insertInto('student_onboarding_profiles')
      .values({ user_id: student })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .execute();
    const profile = await trx
      .selectFrom('student_onboarding_profiles')
      .select(['gender', 'is_competing', 'competition_date'])
      .where('user_id', '=', student)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (profile.gender === null && input.gender !== 'male' && input.gender !== 'female') {
      throw new InvalidMeetFields(['gender']);
    }
    const gender = profile.gender ?? input.gender ?? null;
    const clearTarget = id === undefined && input.from_target;
    // A pending form may outlive its target when a second device sets the next meet.
    if (
      clearTarget &&
      profile.is_competing &&
      profile.competition_date &&
      dateOnly(profile.competition_date) !== input.meet_date
    ) {
      throw new InvalidMeetFields(['from_target']);
    }

    const { values, attempts } = scoreEntry(input, gender);
    if (profile.gender === null || clearTarget) {
      await trx
        .updateTable('student_onboarding_profiles')
        .set({
          ...(profile.gender === null && { gender }),
          ...(clearTarget && {
            is_competing: false,
            competition_date: null,
            target_weight_class: null,
          }),
          updated_at: now,
        })
        .where('user_id', '=', student)
        .execute();
    }
    const saved = id
      ? await trx
          .updateTable('meet_results')
          .set({ ...values, updated_at: now })
          .where('student_id', '=', student)
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirstOrThrow()
      : await trx
          .insertInto('meet_results')
          .values({ ...values, student_id: student, from_target: input.from_target })
          .returning('id')
          .executeTakeFirstOrThrow();
    if (id) await trx.deleteFrom('meet_result_attempts').where('meet_result_id', '=', id).execute();
    if (attempts.length)
      await trx
        .insertInto('meet_result_attempts')
        .values(attempts.map((a) => ({ ...a, meet_result_id: saved.id })))
        .execute();
    return detail(trx, student, saved.id);
  });
}

export function getMeet(db: Db, student: string, id: string) {
  return db.transaction().execute(async (trx) => {
    // Keep the parent row, its attempts and comparison history on the same revision.
    await userRow(trx, student).forShare().executeTakeFirstOrThrow();
    return detail(trx, student, id);
  });
}

function summaries(rows: Meet[]) {
  const winner = bestTotalId(rows);
  return rows.map((row) => summary(row, winner));
}

export function studentMeetList(db: Db, student: string) {
  return db.transaction().execute(async (trx) => {
    await userRow(trx, student).forShare().executeTakeFirstOrThrow();
    const rows = await history(trx, student);
    const profile = await trx
      .selectFrom('student_onboarding_profiles')
      .select(['is_competing', 'competition_date', 'target_weight_class'])
      .where('user_id', '=', student)
      .executeTakeFirst();
    let target = null;
    if (profile?.is_competing && profile.competition_date) {
      const date = dateOnly(profile.competition_date);
      target = {
        competition_date: date,
        target_weight_class: profile.target_weight_class,
        recorded: rows.some((row) => row.from_target && dateOnly(row.meet_date) === date),
      };
    }
    return { items: summaries(rows), target };
  });
}

export class MeetAccessDenied extends Error {}

function oneRmRow(db: Db, student: string) {
  return db
    .selectFrom('student_onboarding_profiles')
    .select(['squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'])
    .where('user_id', '=', student);
}

type TrainingOneRm = Record<`${LiftFamily}_1rm_kg`, string | null>;
function trainingOneRm(row: TrainingOneRm | undefined): TrainingOneRm {
  return {
    squat_1rm_kg: decimal(row?.squat_1rm_kg ?? null, 2),
    bench_1rm_kg: decimal(row?.bench_1rm_kg ?? null, 2),
    deadlift_1rm_kg: decimal(row?.deadlift_1rm_kg ?? null, 2),
  };
}

function coachPrompt(row: Meet | undefined, oneRm: TrainingOneRm) {
  if (row?.one_rm_prompt_resolved_at !== null) return null;
  const lifts = LIFT_FAMILIES.flatMap((lift) => {
    const meetKg = row[`${lift}_best_kg`];
    const current = oneRm[`${lift}_1rm_kg`];
    return meetKg !== null && current !== null && Number(meetKg) > Number(current)
      ? [{ lift, meet_kg: Number(meetKg).toFixed(2), current_one_rm_kg: current }]
      : [];
  });
  return lifts.length
    ? { meet_result_id: row.id, meet_date: dateOnly(row.meet_date), name: row.name, lifts }
    : null;
}

export async function overviewMeetPrompts(db: Db, studentIds: string[]) {
  if (!studentIds.length) return [];
  const latest = await db
    .selectFrom('meet_results as m')
    .leftJoin('student_onboarding_profiles as profile', 'profile.user_id', 'm.student_id')
    .selectAll('m')
    .select(['profile.squat_1rm_kg', 'profile.bench_1rm_kg', 'profile.deadlift_1rm_kg'])
    .where('m.student_id', 'in', studentIds)
    .distinctOn('m.student_id')
    .orderBy('m.student_id')
    .orderBy('m.meet_date', 'desc')
    .orderBy('m.created_at', 'desc')
    .orderBy('m.id', 'desc')
    .execute();
  return latest
    .flatMap((row) => {
      const prompt = coachPrompt(row, trainingOneRm(row));
      if (!prompt) return [];
      const { meet_result_id, meet_date, name } = prompt;
      return [{ student_id: row.student_id, meet_result_id, meet_date, name }];
    })
    .sort((a, b) => b.meet_date.localeCompare(a.meet_date));
}

export function coachMeetList(db: Db, student: string, coach: string) {
  return db.transaction().execute(async (trx) => {
    if (!(await hasAcceptedBond(trx, coach, student, 'for share'))) throw new MeetAccessDenied();
    await userRow(trx, student).forShare().executeTakeFirstOrThrow();
    const rows = await history(trx, student);
    const current = trainingOneRm(await oneRmRow(trx, student).executeTakeFirst());
    return { items: summaries(rows), one_rm_prompt: coachPrompt(rows[0], current) };
  });
}

export type PromptDecision = { action: 'adopt'; one_rm: OneRmPatch } | { action: 'dismiss' };
export function resolveMeetPrompt(
  db: Db,
  student: string,
  coach: string,
  id: string,
  decision: PromptDecision,
) {
  return db.transaction().execute(async (trx) => {
    if (!(await hasAcceptedBond(trx, coach, student, 'for share'))) throw new MeetAccessDenied();
    await userRow(trx, student).forUpdate().executeTakeFirstOrThrow();
    const rows = await history(trx, student);
    const row = rows.find((r) => r.id === id);
    if (!row) return null;
    if (decision.action === 'dismiss' && row.one_rm_prompt_resolved_at !== null)
      return { one_rm: null };
    let oneRm = null;
    if (decision.action === 'adopt') {
      const current = trainingOneRm(await oneRmRow(trx, student).forUpdate().executeTakeFirst());
      if (row.one_rm_prompt_resolved_at !== null) return { one_rm: current };
      const prompt = coachPrompt(rows[0], current);
      if (prompt?.meet_result_id !== id) throw new InvalidMeetFields(['meet_result_id']);
      const eligible = prompt.lifts.map(({ lift }) => `${lift}_1rm_kg`);
      if (Object.keys(decision.one_rm).some((field) => !eligible.includes(field)))
        throw new InvalidMeetFields(['one_rm']);
      oneRm = trainingOneRm(await setStudentOneRm(trx, student, decision.one_rm));
    }
    await trx
      .updateTable('meet_results')
      .set({ one_rm_prompt_resolved_at: sql<Date>`now()` })
      .where('student_id', '=', student)
      .where('meet_date', '<=', dateOnly(row.meet_date))
      .where('one_rm_prompt_resolved_at', 'is', null)
      .execute();
    return { one_rm: oneRm };
  });
}
