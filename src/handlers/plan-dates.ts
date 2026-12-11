import type { ErrorRequestHandler } from 'express';
import type { Selectable, Transaction } from 'kysely';
import type { Database, PlansTable, PlanDaysTable } from '../db/types';
import { effectivePlanDays, plannedDate, type CalendarPlanDayShift } from '../domain/plan-calendar';
import { normalizeDateOnly, utcDate } from '../utils/date';

type Plan = Selectable<PlansTable>;
type Day = Selectable<PlanDaysTable>;
interface Range {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
}
interface CalendarRange extends Range {
  occupiedStart: string;
  occupiedEnd: string;
}
interface CalendarChange {
  plan: Plan;
  days: Day[];
  shifts: CalendarPlanDayShift[];
  siblings: CalendarRange[];
}

class PlanEndOutOfRange extends Error {}

export function endDateForWeeks(start: string | Date, weeks: number): string {
  const end = plannedDate(start, weeks, 7);
  if (end.startsWith('+')) throw new PlanEndOutOfRange();
  return end;
}

function range(
  plan: Plan,
  days: readonly Day[],
  shifts: readonly CalendarPlanDayShift[],
): CalendarRange {
  const end = normalizeDateOnly(plan.end_date);
  const trainingDays = effectivePlanDays(
    plan,
    days.filter((day) => !day.is_rest && !day.is_placeholder),
    shifts,
  );
  const start = normalizeDateOnly(plan.start_date);
  let occupiedStart = start;
  let occupiedEnd = start;
  for (const { effectiveDate } of trainingDays) {
    if (effectiveDate < occupiedStart) occupiedStart = effectiveDate;
    if (effectiveDate > occupiedEnd) occupiedEnd = effectiveDate;
  }
  return {
    id: plan.id,
    name: plan.name,
    start_date: start,
    end_date: occupiedEnd > end ? occupiedEnd : end,
    occupiedStart,
    occupiedEnd,
  };
}

function overlap(a: CalendarRange, b: CalendarRange) {
  const start = a.occupiedStart > b.occupiedStart ? a.occupiedStart : b.occupiedStart;
  const end = a.occupiedEnd < b.occupiedEnd ? a.occupiedEnd : b.occupiedEnd;
  return start <= end ? { start, end } : null;
}

/** Lock the shared student before plan/day locks. NO KEY UPDATE permits FK checks by set-log writers. */
export async function lockPlanCalendarChange(
  db: Transaction<Database>,
  planId: string,
  coachId: string,
): Promise<CalendarChange | null> {
  const owner = await db
    .selectFrom('plans')
    .select('trainee_id')
    .where('id', '=', planId)
    .where('coach_id', '=', coachId)
    .executeTakeFirst();
  if (!owner) return null;
  await db
    .selectFrom('users')
    .select('id')
    .where('id', '=', owner.trainee_id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const plan = await db
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', planId)
    .where('coach_id', '=', coachId)
    .forUpdate()
    .executeTakeFirst();
  if (!plan) return null;
  const siblings = await db
    .selectFrom('plans')
    .selectAll()
    .where('trainee_id', '=', plan.trainee_id)
    .where('coach_id', '=', coachId)
    .where('status', '=', 'published')
    .where('id', '!=', planId)
    .execute();
  const ids = [plan.id, ...siblings.map((item) => item.id)];
  const { daysByPlan, shiftsByPlan } = await calendarRows(db, ids);
  return {
    plan,
    days: daysByPlan.get(plan.id) ?? [],
    shifts: shiftsByPlan.get(plan.id) ?? [],
    siblings: siblings.map((item) =>
      range(item, daysByPlan.get(item.id) ?? [], shiftsByPlan.get(item.id) ?? []),
    ),
  };
}

async function calendarRows(db: Transaction<Database>, ids: string[]) {
  const days = await db.selectFrom('plan_days').selectAll().where('plan_id', 'in', ids).execute();
  const shifts = await db
    .selectFrom('plan_day_shifts as s')
    .innerJoin('plan_days as d', 'd.id', 's.plan_day_id')
    .selectAll('s')
    .select('d.plan_id')
    .where('d.plan_id', 'in', ids)
    .execute();
  const daysByPlan = new Map<string, Day[]>();
  const shiftsByPlan = new Map<string, CalendarPlanDayShift[]>();
  for (const day of days) {
    const group = daysByPlan.get(day.plan_id) ?? [];
    group.push(day);
    daysByPlan.set(day.plan_id, group);
  }
  for (const shift of shifts) {
    const group = shiftsByPlan.get(shift.plan_id) ?? [];
    group.push({ ...shift, seq: Number(shift.seq) });
    shiftsByPlan.set(shift.plan_id, group);
  }
  return { daysByPlan, shiftsByPlan };
}

export async function assertGroupDates(
  db: Transaction<Database>,
  traineeId: string,
  start: string,
  end: string,
) {
  const published = await db
    .selectFrom('plans')
    .selectAll()
    .where('trainee_id', '=', traineeId)
    .where('status', '=', 'published')
    .orderBy('start_date')
    .orderBy('id')
    .execute();
  if (!published.length) return;
  const { daysByPlan, shiftsByPlan } = await calendarRows(
    db,
    published.map((p) => p.id),
  );
  const conflicts: Range[] = [];
  for (const plan of published) {
    const effective = range(plan, daysByPlan.get(plan.id) ?? [], shiftsByPlan.get(plan.id) ?? []);
    // A group reserves its full requested calendar span, including weeks with no days yet.
    if (effective.occupiedStart <= end && effective.end_date >= start) {
      const { id, name, start_date, end_date } = effective;
      conflicts.push({ id, name, start_date, end_date });
    }
  }
  if (conflicts.length) throw new PlanDatesOverlap(conflicts);
}

class PlanDatesOverlap extends Error {
  constructor(
    readonly conflicts: Range[],
    readonly requiredShiftDays?: number,
  ) {
    super('PLAN_DATES_OVERLAP');
  }
}

/** Reject only newly covered overlap dates, leaving existing overlaps editable. Runs before writes. */
export function assertPlanDates(
  change: CalendarChange,
  plan: Plan,
  days = change.days,
  shifts = change.shifts,
  shifting = false,
): void {
  if (plan.status !== 'published') return;
  const before = range(change.plan, change.days, change.shifts);
  const after = range(plan, days, shifts);
  const conflicts = change.siblings
    .filter((other) => {
      const next = overlap(after, other);
      if (!next) return false;
      const previous = change.plan.status === 'published' ? overlap(before, other) : null;
      return !previous || next.start < previous.start || next.end > previous.end;
    })
    .sort((a, b) => a.start_date.localeCompare(b.start_date) || a.id.localeCompare(b.id));
  if (!conflicts.length) return;
  const required = shifting
    ? Math.max(
        0,
        ...conflicts.map(
          (other) =>
            Math.floor(
              (utcDate(after.occupiedEnd).getTime() - utcDate(other.occupiedStart).getTime()) /
                86400000,
            ) + 1,
        ),
      )
    : undefined;
  throw new PlanDatesOverlap(
    conflicts.map(({ id, name, start_date, end_date }) => ({ id, name, start_date, end_date })),
    required,
  );
}

export const planDatesErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof PlanEndOutOfRange) {
    res.status(400).json({
      error: 'VALIDATION_ERROR',
      issues: [{ path: ['end_date'], message: 'end_date must not exceed 9999-12-31' }],
    });
    return;
  }
  if (!(error instanceof PlanDatesOverlap)) {
    next(error);
    return;
  }
  res.status(409).json({
    error: 'PLAN_DATES_OVERLAP',
    conflicts: error.conflicts,
    ...(error.requiredShiftDays === undefined
      ? {}
      : { required_shift_days: error.requiredShiftDays }),
  });
};
