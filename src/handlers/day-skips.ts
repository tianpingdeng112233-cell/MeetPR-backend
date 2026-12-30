import { isDeepStrictEqual } from 'node:util';
import type { Kysely, Transaction, Selectable } from 'kysely';
import { resolveCanonicalAcceptedBonds } from '../db/bonds';
import { uuidEquals } from '../utils/uuid';
import type { Database, PlanDaySkipsTable } from '../db/types';
import { latestShiftByDay, plannedDate } from '../domain/plan-calendar';
import { normalizeDateOnly } from '../utils/date';
import { timestamp } from './serialization';

export function toSkip(row: Selectable<PlanDaySkipsTable>) {
  return {
    id: row.id,
    status: row.status,
    reason: row.reason,
    requested_at: timestamp(row.requested_at),
    decided_at: row.decided_at === null ? null : timestamp(row.decided_at),
  };
}

export async function daySkips(db: Kysely<Database>, dayIds: string[]) {
  const rows = dayIds.length
    ? await db.selectFrom('plan_day_skips').selectAll().where('plan_day_id', 'in', dayIds).execute()
    : [];
  return new Map(rows.map((row) => [row.plan_day_id, toSkip(row)]));
}

export interface SkipDay {
  date: string;
  week_number: number;
  day_number: number;
}

// Number the entire plan week before filtering to the requested days. Date moves
// change the label, never the ordinal or the order of the training cursor.
export async function skipCalendar(db: Kysely<Database>, planIds: string[]) {
  const days = await db
    .selectFrom('plan_days as d')
    .innerJoin('plans as p', 'p.id', 'd.plan_id')
    .select(['d.id', 'd.plan_id', 'p.start_date', 'd.week_number', 'd.day_of_week'])
    .where('d.plan_id', 'in', planIds)
    .where('d.is_rest', '=', false)
    .where('d.is_placeholder', '=', false)
    .orderBy('d.plan_id')
    .orderBy('d.week_number')
    .orderBy('d.day_of_week')
    .orderBy('d.sort_order')
    .orderBy('d.id')
    .execute();
  const shifts = days.length
    ? await db
        .selectFrom('plan_day_shifts')
        .selectAll()
        .where(
          'plan_day_id',
          'in',
          days.map((d) => d.id),
        )
        .execute()
    : [];
  const latest = latestShiftByDay(shifts.map((s) => ({ ...s, seq: Number(s.seq) })));
  const calendar = new Map<string, SkipDay>();
  let previousWeek = '';
  let number = 0;
  for (const day of days) {
    const week = day.plan_id + '/' + String(day.week_number);
    if (week !== previousWeek) {
      previousWeek = week;
      number = 0;
    }
    const shift = latest.get(day.id);
    const date = shift
      ? normalizeDateOnly(shift.shifted_to_date)
      : plannedDate(day.start_date, day.week_number, day.day_of_week);
    calendar.set(day.id, { week_number: day.week_number, day_number: ++number, date });
  }
  return calendar;
}

export async function pendingSkipRequests(
  db: Kysely<Database>,
  coachId: string,
  studentIds: string[],
) {
  if (!studentIds.length) return [];
  const candidates = await db
    .selectFrom('plan_day_skips as s')
    .innerJoin('plan_days as d', 'd.id', 's.plan_day_id')
    .innerJoin('plans as p', 'p.id', 'd.plan_id')
    .where('p.coach_id', '=', coachId)
    .where('p.status', '=', 'published')
    .whereRef('p.trainee_id', '=', 's.student_id')
    .where('s.student_id', 'in', studentIds)
    .where('s.status', '=', 'pending')
    .select([
      's.id as request_id',
      's.message_id',
      's.student_id',
      'd.plan_id',
      's.plan_day_id',
      's.reason',
      's.requested_at',
    ])
    .orderBy('s.requested_at', 'desc')
    .orderBy('s.id', 'desc')
    .execute();
  const bonds = await resolveCanonicalAcceptedBonds(db, [
    ...new Set(candidates.map((r) => r.student_id)),
  ]);
  const eligible = new Set(
    bonds.filter((b) => uuidEquals(coachId, b.coach_id)).map((b) => b.student_id),
  );
  const requests = candidates.filter((r) => eligible.has(r.student_id));
  if (!requests.length) return [];
  const calendar = await skipCalendar(db, [...new Set(requests.map((r) => r.plan_id))]);
  const exercises = await db
    .selectFrom('plan_exercises')
    .select(['plan_day_id', 'exercise_id'])
    .where(
      'plan_day_id',
      'in',
      requests.map((r) => r.plan_day_id),
    )
    .orderBy('sort_order')
    .orderBy('id')
    .execute();
  const summary = new Map<string, { first_exercise_id: string; exercise_count: number }>();
  for (const row of exercises) {
    const count = summary.get(row.plan_day_id);
    if (count) count.exercise_count++;
    else summary.set(row.plan_day_id, { first_exercise_id: row.exercise_id, exercise_count: 1 });
  }
  return requests.flatMap((row) => {
    const label = calendar.get(row.plan_day_id);
    return label
      ? [
          {
            ...row,
            ...label,
            requested_at: timestamp(row.requested_at),
            ...(summary.get(row.plan_day_id) ?? { first_exercise_id: null, exercise_count: 0 }),
          },
        ]
      : [];
  });
}

export function approvedDayIds(db: Kysely<Database>, students: string[]) {
  return db
    .selectFrom('plan_day_skips')
    .select('plan_day_id')
    .where('student_id', 'in', students)
    .where('status', '=', 'approved')
    .where(
      'plan_day_id',
      'not in',
      db
        .selectFrom('plan_day_completions')
        .select('plan_day_id')
        .where('student_id', 'in', students),
    );
}

export async function clearDaySkips(db: Kysely<Database>, ids: string[], pendingOnly = false) {
  if (ids.length)
    await db
      .deleteFrom('plan_day_skips')
      .where('plan_day_id', 'in', ids)
      .$if(pendingOnly, (q) => q.where('status', '=', 'pending'))
      .execute();
}

// Exercise UUIDs change on every batch save. Within a tied sort order,
// match each prescription once so duplicate exercises retain their multiplicity.
function sameContent(before: Map<number, unknown[]>, after: Map<number, unknown[]>) {
  if (before.size !== after.size) return false;
  for (const [order, group] of before) {
    const remaining = [...(after.get(order) ?? [])];
    if (group.length !== remaining.length) return false;
    for (const exercise of group) {
      const index = remaining.findIndex((candidate) => isDeepStrictEqual(exercise, candidate));
      if (index < 0) return false;
      remaining.splice(index, 1);
    }
  }
  return true;
}

// Same-slot batch saves recreate the physical rows. Compare stored prescriptions
// after legacy normalization, ignoring generated identities and free-form notes.
export async function transferDaySkips(
  db: Transaction<Database>,
  replacements: Map<string, { id: string; resetDate: boolean }>,
) {
  if (!replacements.size) return;
  const skips = await db
    .selectFrom('plan_day_skips')
    .select(['plan_day_id', 'status'])
    .where('plan_day_id', 'in', [...replacements.keys()])
    .execute();
  if (!skips.length) return;
  const compare = skips
    .filter((s) => s.status === 'pending' || replacements.get(s.plan_day_id)?.resetDate)
    .flatMap((s) => {
      const target = replacements.get(s.plan_day_id);
      return target ? [s.plan_day_id, target.id] : [];
    });
  const content = new Map<string, Map<number, unknown[]>>();
  if (compare.length) {
    const exercises = await db
      .selectFrom('plan_exercises')
      .select(['plan_day_id', 'id', 'exercise_id', 'sort_order', 'target', 'tempo'])
      .where('plan_day_id', 'in', compare)
      .execute();
    const sets = exercises.length
      ? await db
          .selectFrom('plan_sets')
          .selectAll()
          .where(
            'plan_exercise_id',
            'in',
            exercises.map((e) => e.id),
          )
          .orderBy('set_number')
          .execute()
      : [];
    const prescriptions = new Map<string, unknown[]>();
    for (const set of sets) {
      const list = prescriptions.get(set.plan_exercise_id) ?? [];
      list.push({
        ...set,
        ...(set.load_mode === 'bodyweight' ? { intensity_mode: null, target_value: null } : {}),
        id: null,
        plan_exercise_id: null,
        created_at: null,
        coach_note: null,
      });
      prescriptions.set(set.plan_exercise_id, list);
    }
    for (const row of exercises) {
      const groups = content.get(row.plan_day_id) ?? new Map<number, unknown[]>();
      const list = groups.get(row.sort_order) ?? [];
      list.push({
        exercise: row.exercise_id,
        tempo: row.tempo,
        target: row.target,
        sets: prescriptions.get(row.id) ?? [],
      });
      groups.set(row.sort_order, list);
      content.set(row.plan_day_id, groups);
    }
  }
  for (const skip of skips) {
    const source = skip.plan_day_id;
    const target = replacements.get(source);
    if (!target) continue;
    if (
      (skip.status === 'pending' || target.resetDate) &&
      !sameContent(
        content.get(source) ?? new Map<number, unknown[]>(),
        content.get(target.id) ?? new Map<number, unknown[]>(),
      )
    )
      continue;
    await db
      .updateTable('plan_day_skips')
      .set({ plan_day_id: target.id })
      .where('plan_day_id', '=', source)
      .execute();
  }
}
