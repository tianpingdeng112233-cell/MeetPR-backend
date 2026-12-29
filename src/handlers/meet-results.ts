import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';

import { hasAcceptedBond } from '../db/bonds';
import {
  LIFT_FAMILIES,
  MEET_EVENTS,
  type Database,
  type LiftFamily,
  type MeetEvent,
  type MeetResultsTable,
} from '../db/types';
import {
  attemptGood,
  bestAttempts,
  glPoints,
  includesLift,
  meetResultKg,
  meetWindowStart,
  type MeetBest,
} from '../domain/meet-result';
import type { MeetResultInput } from '../routes/meet-result-input';
import { localCalendarDate, utcDateOnly } from '../utils/date';
import {
  lockAutomaticEligibility,
  reconcileOneRm,
  setStudentOneRm,
  type OneRmPatch,
} from './training-one-rm';
import { dateOnly, decimal } from './serialization';

type Db = Kysely<Database>;
type Meet = Selectable<MeetResultsTable>;

export class InvalidMeetFields extends Error {
  constructor(readonly fields: string[]) {
    super('Invalid meet result');
  }
}

function orderedMeets(db: Db, student: string) {
  return db
    .selectFrom('meet_results')
    .where('student_id', '=', student)
    .orderBy('meet_date', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc');
}
function history(db: Db, student: string) {
  return orderedMeets(db, student).selectAll().execute();
}

// Rows are newest first, so replacing on equality selects the earliest tie.
function bestTotalId(rows: Meet[]) {
  let highest = -Infinity;
  let id: string | undefined;
  for (const row of rows) {
    if (row.event === 'three_lift' && row.total_kg !== null && Number(row.total_kg) >= highest) {
      highest = Number(row.total_kg);
      id = row.id;
    }
  }
  return id;
}

const resultField = {
  three_lift: 'total_kg',
  bench: 'bench_best_kg',
  deadlift: 'deadlift_best_kg',
} as const;

function summary(row: Meet, winner: string | undefined) {
  const threeLift = row.event === 'three_lift';
  const result = decimal(row[resultField[row.event]], 2);
  const gl = row.event === 'deadlift' ? null : decimal(row.gl_points, 2);
  return {
    id: row.id,
    name: row.name,
    meet_date: dateOnly(row.meet_date),
    federation: row.federation,
    weight_class: row.weight_class,
    equipment: row.equipment,
    place: row.place,
    entry_mode: row.entry_mode,
    event: row.event,
    result_kg: result,
    result_gl: gl,
    squat_best_kg: decimal(row.squat_best_kg, 2),
    bench_best_kg: decimal(row.bench_best_kg, 2),
    deadlift_best_kg: decimal(row.deadlift_best_kg, 2),
    total_kg: threeLift ? result : null,
    gl_points: threeLift ? gl : null,
    is_total_pr: row.id === winner,
  };
}

async function detail(db: Db, student: string, id: string) {
  const rows = await history(db, student);
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  const previous = rows.filter(
    (r) => r.event === row.event && dateOnly(r.meet_date) < dateOnly(row.meet_date),
  );
  const field = resultField[row.event];
  const previousResult = previous.find((r) => r[field] !== null)?.[field] ?? null;
  const resultDelta =
    row[field] !== null && previousResult !== null
      ? (Number(row[field]) - Number(previousResult)).toFixed(2)
      : null;
  function newRecord(field: 'total_kg' | 'squat_best_kg' | 'bench_best_kg' | 'deadlift_best_kg') {
    const value = row?.[field];
    return (
      value != null && previous.every((r) => r[field] === null || Number(value) > Number(r[field]))
    );
  }
  const resultRecord = previousResult !== null && newRecord(field);
  const threeLift = row.event === 'three_lift';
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
    result_record: resultRecord,
    previous_result_delta_kg: resultDelta,
    records: {
      total: threeLift && resultRecord,
      squat: threeLift && newRecord('squat_best_kg'),
      bench: threeLift && newRecord('bench_best_kg'),
      deadlift: threeLift && newRecord('deadlift_best_kg'),
    },
    previous_total_delta_kg: threeLift ? resultDelta : null,
  };
}

function userRow(trx: Transaction<Database>, student: string) {
  return trx.selectFrom('users').select('timezone').where('id', '=', student);
}

function submittedBest(
  event: MeetEvent,
  best: Extract<MeetResultInput, { entry_mode: 'best' }>['best'],
): MeetBest {
  const missing = LIFT_FAMILIES.filter(
    (lift) => includesLift(event, lift) && best[lift] === undefined,
  );
  if (LIFT_FAMILIES.some((lift) => !includesLift(event, lift) && best[lift] != null))
    throw new InvalidMeetFields(['best']);
  if (missing.length) throw new InvalidMeetFields(missing.map((lift) => `best.${lift}`));
  return { squat: best.squat ?? null, bench: best.bench ?? null, deadlift: best.deadlift ?? null };
}

function submittedAttempts(
  event: MeetEvent,
  input: Extract<MeetResultInput, { entry_mode: 'attempts' }>,
) {
  // Check the effective event first, then report verdict errors using the
  // original slot indices even when the client sent six padding slots.
  const verdict = input.lights_recorded ? 'lights' : 'good';
  const unused = input.lights_recorded ? 'good' : 'lights';
  const fields: string[] = [];
  const slots = input.attempts.filter((a, index) => {
    if (!includesLift(event, a.lift)) {
      if (a.weight_kg !== null) throw new InvalidMeetFields(['attempts']);
      return false;
    }
    if (a[unused] != null) fields.push(`attempts.${String(index)}.${unused}`);
    if (a.weight_kg !== null && a[verdict] == null)
      fields.push(`attempts.${String(index)}.${verdict}`);
    return true;
  });
  // The schema already guarantees unique (lift, attempt_no) pairs.
  if (slots.length !== (event === 'three_lift' ? 9 : 3)) throw new InvalidMeetFields(['attempts']);
  if (fields.length) throw new InvalidMeetFields(fields);
  return slots.map((a) => {
    const lights = input.lights_recorded && a.weight_kg !== null ? (a.lights ?? null) : null;
    return {
      lift: a.lift,
      attempt_no: a.attempt_no,
      weight_kg: a.weight_kg,
      lights,
      good: attemptGood(a.weight_kg, lights, a.good ?? null),
    };
  });
}

function scoreEntry(input: MeetResultInput, event: MeetEvent) {
  const attempts = input.entry_mode === 'best' ? [] : submittedAttempts(event, input);
  const best =
    input.entry_mode === 'best' ? submittedBest(event, input.best) : bestAttempts(attempts);
  const result = meetResultKg(event, best);
  const values = {
    event,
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
    total_kg: event === 'three_lift' ? result : null,
  };
  return { values, attempts, result };
}

export async function saveMeet(
  db: Db,
  student: string,
  input: MeetResultInput,
  id?: string,
  oneRmAutoUpdate = false,
) {
  return db.transaction().execute(async (trx) => {
    const { timezone } = await userRow(trx, student).forNoKeyUpdate().executeTakeFirstOrThrow();
    const existing = id
      ? await trx
          .selectFrom('meet_results')
          .select('event')
          .where('id', '=', id)
          .where('student_id', '=', student)
          .executeTakeFirst()
      : undefined;
    if (id && !existing) return null;
    const event = input.event ?? existing?.event ?? 'three_lift';
    const { values, attempts, result } = scoreEntry(input, event);
    const now = new Date();
    let today: string;
    try {
      today = localCalendarDate(now, timezone);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      today = utcDateOnly(now);
    }
    if (input.meet_date > today) throw new InvalidMeetFields(['meet_date']);

    const automatic = oneRmAutoUpdate && (await lockAutomaticEligibility(trx, student));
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

    // Persist the event's score at weigh-in. Only three-lift GL uses the legacy API field.
    const gl_points = glPoints(result, input.bodyweight_kg, gender, input.equipment, event);
    if (gl_points !== null && Math.abs(Number(gl_points)) >= 10000)
      throw new InvalidMeetFields(['bodyweight_kg']);
    if (profile.gender === null || clearTarget) {
      await trx
        .updateTable('student_onboarding_profiles')
        .set({
          ...(profile.gender === null && { gender }),
          ...(clearTarget && {
            is_competing: false,
            competition_event: 'three_lift',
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
          .set({ ...values, gl_points, updated_at: now })
          .where('student_id', '=', student)
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirstOrThrow()
      : await trx
          .insertInto('meet_results')
          .values({ ...values, gl_points, student_id: student, from_target: input.from_target })
          .returning('id')
          .executeTakeFirstOrThrow();
    if (id) await trx.deleteFrom('meet_result_attempts').where('meet_result_id', '=', id).execute();
    if (attempts.length)
      await trx
        .insertInto('meet_result_attempts')
        .values(attempts.map((a) => ({ ...a, meet_result_id: saved.id })))
        .execute();
    if (automatic) {
      // A new meet is evidence from its creation on. Edits only correct what
      // an earlier save put there. The coach is told afterwards, never asked.
      const created = id
        ? null
        : await trx
            .selectFrom('meet_results')
            .select('created_at')
            .where('id', '=', saved.id)
            .executeTakeFirstOrThrow();
      await reconcileOneRm(trx, student, created ? { asOf: created.created_at } : {});
      // Only this meet has been dealt with. Older unanswered prompts stay
      // pending for the legacy prompt and the backfill.
      await trx
        .updateTable('meet_results')
        .set({ one_rm_prompt_resolved_at: sql<Date>`now()` })
        .where('id', '=', saved.id)
        .where('one_rm_prompt_resolved_at', 'is', null)
        .execute();
    }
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
      .select(['is_competing', 'competition_event', 'competition_date', 'target_weight_class'])
      .where('user_id', '=', student)
      .executeTakeFirst();
    let target = null;
    if (profile?.is_competing && profile.competition_date) {
      const date = dateOnly(profile.competition_date);
      target = {
        event: profile.competition_event,
        competition_date: date,
        target_weight_class: profile.target_weight_class,
        recorded: rows.some((row) => row.from_target && dateOnly(row.meet_date) === date),
      };
    }
    return { items: summaries(rows), target, events: MEET_EVENTS };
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

type PromptMeet = Pick<
  Meet,
  'id' | 'meet_date' | 'event' | 'one_rm_prompt_resolved_at' | `${LiftFamily}_best_kg`
>;

// Newest first. Even a resolved meet or a miss anchors the lift's window.
function coachPrompt(rows: (PromptMeet & { name?: string })[], oneRm: TrainingOneRm) {
  let titleIndex = rows.length;
  const lifts = LIFT_FAMILIES.flatMap((lift) => {
    const current = oneRm[`${lift}_1rm_kg`];
    if (current === null) return [];
    let start: string | undefined;
    let latestUnresolved = rows.length;
    let highest = Number(current);
    let best: PromptMeet | undefined;
    for (const [index, row] of rows.entries()) {
      if (!includesLift(row.event, lift)) continue;
      const date = dateOnly(row.meet_date);
      start ??= meetWindowStart(date);
      if (date < start) break;
      if (row.one_rm_prompt_resolved_at !== null) continue;

      // Resolve through the latest unhandled meet, even when an earlier one was heavier.
      latestUnresolved = Math.min(latestUnresolved, index);
      const kg = row[`${lift}_best_kg`];
      if (kg !== null && Number(kg) > highest) {
        highest = Number(kg);
        best = row;
      }
    }
    if (!best) return [];
    titleIndex = Math.min(titleIndex, latestUnresolved);
    return [
      {
        lift,
        meet_kg: highest.toFixed(2),
        current_one_rm_kg: current,
        meet_date: dateOnly(best.meet_date),
        sourceId: best.id,
      },
    ];
  });
  const row = rows[titleIndex];
  return row
    ? { meet_result_id: row.id, meet_date: dateOnly(row.meet_date), name: row.name, lifts }
    : null;
}

export async function overviewMeetPrompts(db: Db, studentIds: string[]) {
  if (!studentIds.length) return [];
  // Keep every meet in the same order as history(), including resolved window anchors.
  const meets = await db
    .selectFrom('meet_results as m')
    .leftJoin('student_onboarding_profiles as profile', 'profile.user_id', 'm.student_id')
    .select([
      'm.student_id',
      'm.id',
      'm.name',
      'm.meet_date',
      'm.event',
      'm.one_rm_prompt_resolved_at',
      'm.squat_best_kg',
      'm.bench_best_kg',
      'm.deadlift_best_kg',
      'profile.squat_1rm_kg',
      'profile.bench_1rm_kg',
      'profile.deadlift_1rm_kg',
    ])
    .where('m.student_id', 'in', studentIds)
    .orderBy('m.student_id')
    .orderBy('m.meet_date', 'desc')
    .orderBy('m.created_at', 'desc')
    .orderBy('m.id', 'desc')
    .execute();
  const byStudent = new Map<string, typeof meets>();
  for (const row of meets) {
    const group = byStudent.get(row.student_id);
    if (group) group.push(row);
    else byStudent.set(row.student_id, [row]);
  }
  return [...byStudent]
    .flatMap(([student_id, rows]) => {
      const prompt = coachPrompt(rows, trainingOneRm(rows[0]));
      if (!prompt) return [];
      const { meet_result_id, meet_date, name } = prompt;
      return [{ student_id, meet_result_id, meet_date, name }];
    })
    .sort((a, b) => b.meet_date.localeCompare(a.meet_date));
}

export function coachMeetList(db: Db, student: string, coach: string) {
  return db.transaction().execute(async (trx) => {
    if (!(await userRow(trx, student).forShare().executeTakeFirst())) throw new MeetAccessDenied();
    if (!(await hasAcceptedBond(trx, coach, student, 'for share'))) throw new MeetAccessDenied();
    const rows = await history(trx, student);
    const current = trainingOneRm(await oneRmRow(trx, student).executeTakeFirst());
    const prompt = coachPrompt(rows, current);
    const one_rm_prompt = prompt && {
      ...prompt,
      lifts: prompt.lifts.map(({ sourceId: _sourceId, ...item }) => item),
    };
    return { items: summaries(rows), one_rm_prompt };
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
    if (!(await userRow(trx, student).forNoKeyUpdate().executeTakeFirst()))
      throw new MeetAccessDenied();
    if (!(await hasAcceptedBond(trx, coach, student, 'for share'))) throw new MeetAccessDenied();
    const rows = await history(trx, student);
    const row = rows.find((r) => r.id === id);
    if (!row) return null;
    if (decision.action === 'dismiss' && row.one_rm_prompt_resolved_at !== null)
      return { one_rm: null };
    let oneRm = null;
    if (decision.action === 'adopt') {
      const current = trainingOneRm(await oneRmRow(trx, student).forUpdate().executeTakeFirst());
      if (row.one_rm_prompt_resolved_at !== null) return { one_rm: current };
      const prompt = coachPrompt(rows, current);
      if (prompt?.meet_result_id !== id) throw new InvalidMeetFields(['meet_result_id']);
      const eligible = prompt.lifts.map(({ lift }) => `${lift}_1rm_kg`);
      if (Object.keys(decision.one_rm).some((field) => !eligible.includes(field)))
        throw new InvalidMeetFields(['one_rm']);
      oneRm = trainingOneRm(
        await setStudentOneRm(trx, student, decision.one_rm, { source: 'coach', actor_id: coach }),
      );
    }
    await resolveThrough(trx, student, dateOnly(row.meet_date));
    return { one_rm: oneRm };
  });
}

function resolveThrough(trx: Transaction<Database>, student: string, through: string) {
  return trx
    .updateTable('meet_results')
    .set({ one_rm_prompt_resolved_at: sql<Date>`now()` })
    .where('student_id', '=', student)
    .where('meet_date', '<=', through)
    .where('one_rm_prompt_resolved_at', 'is', null)
    .execute();
}

// Only select scoring inputs. Also used by the name-free backfill.
export async function pendingMeetRaises(db: Db, student: string) {
  const rows = await orderedMeets(db, student)
    .select([
      'id',
      'meet_date',
      'event',
      'one_rm_prompt_resolved_at',
      'squat_best_kg',
      'bench_best_kg',
      'deadlift_best_kg',
    ])
    .execute();
  return coachPrompt(rows, trainingOneRm(await oneRmRow(db, student).executeTakeFirst()));
}
