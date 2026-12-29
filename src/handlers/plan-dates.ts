import type { ErrorRequestHandler } from 'express';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { Database, PlansTable, PlanDaysTable } from '../db/types';
import {
  effectivePlanDays,
  plannedDate,
  trainingDateWindow,
  weekDateOptions,
  type PlanDayDates,
  type CalendarPlanDayShift,
} from '../domain/plan-calendar';
import { normalizeDateOnly, utcDate } from '../utils/date';

type Plan = Selectable<PlansTable>;
type Day = Selectable<PlanDaysTable>;
// The legacy student /shift endpoint checks effective dates for the same coach only.
type CalendarScope = 'coach' | 'student' | 'student_shift';
interface Range {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
}
interface CalendarRange extends Range {
  coach_id: Plan['coach_id'];
  firstTrainingDate: string | null;
  occupiedStart: string;
  occupiedEnd: string;
}
export interface CalendarChange {
  plan: Plan;
  days: Day[];
  shifts: CalendarPlanDayShift[];
  siblings: CalendarRange[];
}

export async function lockPlanShiftContext(db: Transaction<Database>, plan: Plan) {
  // Calendar validation has already locked this plan after the student scope.
  const days = await db
    .selectFrom('plan_days')
    .selectAll()
    .where('plan_id', '=', plan.id)
    .where('is_placeholder', '=', false)
    .orderBy('week_number', 'asc')
    .orderBy('day_of_week', 'asc')
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  const dayIds = days.map((day) => day.id);
  const rawShifts =
    dayIds.length === 0
      ? []
      : await db
          .selectFrom('plan_day_shifts')
          .select([
            'id',
            'seq',
            'plan_day_id',
            'student_id',
            'batch_id',
            'shifted_to_date',
            'created_at',
          ])
          .where('plan_day_id', 'in', dayIds)
          .orderBy('seq', 'asc')
          .execute();
  const shifts = rawShifts.map((shift) => ({ ...shift, seq: Number(shift.seq) }));
  // Read timezone without locking users after plans (calendar writers lock the student first).
  const student = await db
    .selectFrom('users')
    .select('timezone')
    .where('id', '=', plan.trainee_id)
    .executeTakeFirstOrThrow();
  return { plan, days, shifts, timezone: student.timezone };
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
  let firstTrainingDate: string | null = null;
  let occupiedEnd = start;
  for (const { effectiveDate } of trainingDays) {
    if (!firstTrainingDate || effectiveDate < firstTrainingDate) firstTrainingDate = effectiveDate;
    if (effectiveDate > occupiedEnd) occupiedEnd = effectiveDate;
  }
  return {
    id: plan.id,
    name: plan.name,
    start_date: start,
    end_date: occupiedEnd > end ? occupiedEnd : end,
    coach_id: plan.coach_id,
    firstTrainingDate,
    occupiedStart: firstTrainingDate && firstTrainingDate < start ? firstTrainingDate : start,
    occupiedEnd,
  };
}

type Occupied = Pick<CalendarRange, 'occupiedStart' | 'occupiedEnd'>;

function overlap(a: Occupied, b: Occupied) {
  const start = a.occupiedStart > b.occupiedStart ? a.occupiedStart : b.occupiedStart;
  const end = a.occupiedEnd < b.occupiedEnd ? a.occupiedEnd : b.occupiedEnd;
  return start <= end ? { start, end } : null;
}

function addsOverlap(before: Occupied | null, after: Occupied, other: Occupied) {
  const next = overlap(after, other);
  if (!next) return false;
  const previous = before && overlap(before, other);
  return !previous || next.start < previous.start || next.end > previous.end;
}

export function availableWeekDates(
  calendar: CalendarChange,
  days: readonly PlanDayDates[],
  completed: ReadonlySet<string>,
) {
  const before = range(calendar.plan, calendar.days, calendar.shifts);
  return weekDateOptions(days, completed, (date) => {
    // Adding one date can only extend the occupied interval at either edge.
    const after = {
      occupiedStart: date < before.occupiedStart ? date : before.occupiedStart,
      occupiedEnd: date > before.occupiedEnd ? date : before.occupiedEnd,
    };
    return !calendar.siblings.some((other) => addsOverlap(before, after, other));
  });
}

export function studentDateOptions(
  calendar: CalendarChange,
  days: readonly PlanDayDates[],
  completed: ReadonlySet<string>,
) {
  const window = trainingDateWindow(calendar.plan, days, completed, calendar.siblings);
  return {
    week_date_options: availableWeekDates(calendar, days, completed),
    ...(window && { date_window: window }),
  };
}

/** Lock the shared student before plan/day locks. NO KEY UPDATE permits FK checks by set-log writers. */
export async function lockPlanCalendarChange(
  db: Transaction<Database>,
  planId: string,
  coachId: string,
  scope: CalendarScope = 'coach',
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
  if (!plan || (scope !== 'coach' && plan.imported_history)) return null;
  return readCalendar(db, plan, scope);
}

export async function readCalendar(
  db: Kysely<Database>,
  plan: Plan,
  scope: CalendarScope,
  current?: Pick<CalendarChange, 'days' | 'shifts'>,
): Promise<CalendarChange> {
  const siblings = await db
    .selectFrom('plans')
    .selectAll()
    .where('trainee_id', '=', plan.trainee_id)
    .$if(scope !== 'student', (q) => q.where('coach_id', '=', plan.coach_id))
    .where('status', '=', 'published')
    .where('id', '!=', plan.id)
    .execute();
  if (current && !siblings.length) return { plan, ...current, siblings: [] };
  const ids = siblings.map((item) => item.id);
  if (!current) ids.push(plan.id);
  const rows = await calendarRows(db, ids);
  return {
    plan,
    days: current?.days ?? rows.daysByPlan.get(plan.id) ?? [],
    shifts: current?.shifts ?? rows.shiftsByPlan.get(plan.id) ?? [],
    siblings: siblings.map((item) => siblingRange(item, rows, scope)),
  };
}

function siblingRange(
  plan: Plan,
  rows: Awaited<ReturnType<typeof calendarRows>>,
  scope: CalendarScope,
) {
  const shifts = rows.shiftsByPlan.get(plan.id) ?? [];
  return range(
    plan,
    rows.daysByPlan.get(plan.id) ?? [],
    scope === 'coach' ? shifts.filter((row) => row.kind !== 'student_week') : shifts,
  );
}

async function calendarRows(db: Kysely<Database>, ids: string[]) {
  const days = await db.selectFrom('plan_days').selectAll().where('plan_id', 'in', ids).execute();
  const shifts = await db
    .selectFrom('plan_day_shifts as s')
    .innerJoin('plan_days as d', 'd.id', 's.plan_day_id')
    .leftJoin('plan_shift_batches as b', 'b.id', 's.batch_id')
    .select('b.kind')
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
  const rows = await calendarRows(
    db,
    published.map((p) => p.id),
  );
  const conflicts: Range[] = [];
  for (const plan of published) {
    const effective = siblingRange(plan, rows, 'coach');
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
    .filter((other) =>
      addsOverlap(change.plan.status === 'published' ? before : null, after, other),
    )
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
