import { clearDaySkips } from './day-skips';
import type { Transaction } from 'kysely';
import type { Database } from '../db/types';
import { hasAcceptedBond } from '../db/bonds';
import { trainingDayOrder } from '../domain/plan-handoff';
import { normalizeDateOnly, trainingDay } from '../utils/date';
import { lockCompletionContext } from './plan-day-completions';
import { fillDaySets, prescriptionResults } from './day-completion-sets';

type Db = Transaction<Database>;

// Coached rows hang from a plan exercise; student-added exercises hang directly from the day.
export async function lastLoggedTimes(db: Db, studentId: string, dayIds: string[]) {
  const base = db.selectFrom('set_logs as l').where('l.student_id', '=', studentId);
  const planned = await base
    .innerJoin('plan_exercises as e', 'e.id', 'l.plan_exercise_id')
    .select('e.plan_day_id')
    .select((eb) => eb.fn.max<Date>('l.logged_at').as('at'))
    .where('e.plan_day_id', 'in', dayIds)
    .groupBy('e.plan_day_id')
    .execute();
  const added = await base
    .select('l.plan_day_id')
    .select((eb) => eb.fn.max<Date>('l.logged_at').as('at'))
    .where('l.plan_day_id', 'in', dayIds)
    .groupBy('l.plan_day_id')
    .execute();
  const last = new Map<string, Date>();
  for (const row of [...planned, ...added]) {
    if (!row.plan_day_id) continue;
    const previous = last.get(row.plan_day_id);
    if (!previous || previous < row.at) last.set(row.plan_day_id, row.at);
  }
  return last;
}

export async function dayHasLoggedSets(db: Db, studentId: string, dayId: string) {
  return (await lastLoggedTimes(db, studentId, [dayId])).has(dayId);
}

async function completeEarlierDays(
  db: Db,
  studentId: string,
  coachId: string,
  dayId: string,
  timezone: string,
  silentCompletionLeavesOpen: boolean,
) {
  const rows = await db
    .selectFrom('plan_days as d')
    .innerJoin('plans as p', 'p.id', 'd.plan_id')
    .leftJoin('plan_day_completions as c', 'c.plan_day_id', 'd.id')
    .select([
      'd.id',
      'd.plan_id',
      'd.week_number',
      'd.day_of_week',
      'd.sort_order',
      'p.start_date',
      'p.created_at',
      'c.id as completion',
    ])
    .where('p.coach_id', '=', coachId)
    .where('p.trainee_id', '=', studentId)
    .where('p.status', '=', 'published')
    .where('d.is_rest', '=', false)
    .where('d.is_placeholder', '=', false)
    .execute();
  const days = rows.map((d) => ({
    ...d,
    plan: {
      id: d.plan_id,
      start_date: normalizeDateOnly(d.start_date),
      created_at: d.created_at.toISOString(),
    },
  }));
  const current = days.find((d) => d.id === dayId);
  if (!current) return;
  const earlier = days.filter((d) => !d.completion && trainingDayOrder(d, current) < 0);
  if (!earlier.length) return;
  const last = await lastLoggedTimes(
    db,
    studentId,
    earlier.map((d) => d.id),
  );
  for (const day of earlier) {
    const at = last.get(day.id);
    if (!at) continue;
    const date = trainingDay(at, timezone);
    // Import and legacy writers also take plan/day locks.
    const context = await lockCompletionContext(db, day.id, studentId);
    if (context.type === 'error') continue;
    await clearDaySkips(db, [day.id]);
    const inserted = await db
      .insertInto('plan_day_completions')
      .values({
        plan_day_id: day.id,
        student_id: studentId,
        source: 'silent',
        completed_at: at,
        actual_completion_date: date,
      })
      .onConflict((oc) => oc.column('plan_day_id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted && !silentCompletionLeavesOpen)
      await fillDaySets(db, {
        studentId,
        dayId: day.id,
        date,
        at,
        source: 'silent',
        remaining: true,
      });
  }
}

// Runs inside the real set writer's student-scoped transaction, never for a system fill.
export async function completeAfterSet(
  db: Db,
  studentId: string,
  coachId: string | null,
  dayId: string,
  timezone: string,
  first: boolean,
  silentCompletionLeavesOpen: boolean,
) {
  if (first && coachId && (await hasAcceptedBond(db, coachId, studentId))) {
    await completeEarlierDays(db, studentId, coachId, dayId, timezone, silentCompletionLeavesOpen);
  }
  const existing = await db
    .selectFrom('plan_day_completions')
    .select('id')
    .where('plan_day_id', '=', dayId)
    .executeTakeFirst();
  if (existing) return;
  const { slots, results } = await prescriptionResults(db, studentId, dayId);
  if (!slots.size || ![...slots.keys()].every((key) => results.has(key))) return;
  const at = (await lastLoggedTimes(db, studentId, [dayId])).get(dayId);
  if (at)
    await db
      .insertInto('plan_day_completions')
      .values({
        plan_day_id: dayId,
        student_id: studentId,
        source: 'auto',
        actual_completion_date: trainingDay(at, timezone),
      })
      .onConflict((oc) => oc.column('plan_day_id').doNothing())
      .execute();
}
