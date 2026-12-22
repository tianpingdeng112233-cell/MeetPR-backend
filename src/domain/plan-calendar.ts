import { normalizeDateOnly, utcDate, utcDateOnly } from '../utils/date';

export interface CalendarPlan {
  start_date: string | Date;
}

export interface CalendarPlanDay {
  id: string;
  week_number: number;
  day_of_week: number;
}

export interface CalendarPlanDayShift {
  // Rows from older writers may have no parent batch.
  kind?: 'shift' | 'student_week' | null;
  id: string;
  seq: number;
  plan_day_id: string;
  batch_id: string;
  shifted_to_date: string | Date;
  created_at: Date;
}

export interface EffectivePlanDay<TDay extends CalendarPlanDay = CalendarPlanDay> {
  day: TDay;
  effectiveDate: string;
}

function addDays(value: string | Date, days: number): string {
  const date = utcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return utcDateOnly(date);
}

/**
 * Positional plan-day semantics: day_of_week is an ordinal within the plan
 * week (1 = start_date), not the ISO weekday of start_date.
 */
export function plannedDate(
  startDate: string | Date,
  weekNumber: number,
  dayOfWeek: number,
): string {
  return addDays(startDate, (weekNumber - 1) * 7 + (dayOfWeek - 1));
}

function shiftBatchOrderKeys(shifts: readonly CalendarPlanDayShift[]): Map<string, number> {
  const keys = new Map<string, number>();
  for (const shift of shifts) {
    const current = keys.get(shift.batch_id);
    if (current === undefined || shift.seq < current) {
      keys.set(shift.batch_id, shift.seq);
    }
  }
  return keys;
}

function shiftBatchOrderKey(
  keys: ReadonlyMap<string, number>,
  shift: CalendarPlanDayShift,
): number {
  return keys.get(shift.batch_id) ?? shift.seq;
}

export function latestShiftByDay(
  shifts: readonly CalendarPlanDayShift[],
): Map<string, CalendarPlanDayShift> {
  const batchKeys = shiftBatchOrderKeys(shifts);
  const latest = new Map<string, CalendarPlanDayShift>();
  for (const shift of shifts) {
    const current = latest.get(shift.plan_day_id);
    if (
      current === undefined ||
      shiftBatchOrderKey(batchKeys, shift) > shiftBatchOrderKey(batchKeys, current)
    ) {
      latest.set(shift.plan_day_id, shift);
    }
  }
  return latest;
}

export function effectivePlanDays<TDay extends CalendarPlanDay>(
  plan: CalendarPlan,
  days: readonly TDay[],
  shifts: readonly CalendarPlanDayShift[],
): EffectivePlanDay<TDay>[] {
  const latest = latestShiftByDay(shifts);
  return days.map((day) => {
    const shift = latest.get(day.id);
    return {
      day,
      effectiveDate:
        shift === undefined
          ? plannedDate(plan.start_date, day.week_number, day.day_of_week)
          : normalizeDateOnly(shift.shifted_to_date),
    };
  });
}

export function totalEffectivePlanShiftDays(
  plan: CalendarPlan,
  effectiveDays: readonly EffectivePlanDay[],
): number {
  return Math.max(
    0,
    ...effectiveDays.map((item) => {
      const original = plannedDate(plan.start_date, item.day.week_number, item.day.day_of_week);
      return Math.floor(
        (utcDate(item.effectiveDate).getTime() - utcDate(original).getTime()) / 86_400_000,
      );
    }),
  );
}

export function totalPlanShiftDays(
  plan: CalendarPlan,
  days: readonly CalendarPlanDay[],
  shifts: readonly CalendarPlanDayShift[],
): number {
  return totalEffectivePlanShiftDays(plan, effectivePlanDays(plan, days, shifts));
}

export function latestShiftBatch(shifts: readonly CalendarPlanDayShift[]): CalendarPlanDayShift[] {
  const first = shifts[0];
  if (first === undefined) return [];

  const batchKeys = shiftBatchOrderKeys(shifts);
  let latest = first;
  for (const shift of shifts.slice(1)) {
    if (shiftBatchOrderKey(batchKeys, shift) > shiftBatchOrderKey(batchKeys, latest)) {
      latest = shift;
    }
  }
  return shifts.filter((shift) => shift.batch_id === latest.batch_id);
}

export function effectiveDateBeforeBatch(
  plan: CalendarPlan,
  day: CalendarPlanDay,
  shifts: readonly CalendarPlanDayShift[],
  batchId: string,
): string {
  const batchKeys = shiftBatchOrderKeys(shifts);
  const targetKey = batchKeys.get(batchId);
  let previous: CalendarPlanDayShift | undefined;
  for (const shift of shifts) {
    if (shift.plan_day_id !== day.id || shift.batch_id === batchId) continue;
    const shiftKey = shiftBatchOrderKey(batchKeys, shift);
    if (targetKey !== undefined && shiftKey >= targetKey) continue;
    if (previous === undefined || shiftKey > shiftBatchOrderKey(batchKeys, previous)) {
      previous = shift;
    }
  }
  return previous === undefined
    ? plannedDate(plan.start_date, day.week_number, day.day_of_week)
    : normalizeDateOnly(previous.shifted_to_date);
}

export interface PlanDayDates<
  T extends CalendarPlanDay = CalendarPlanDay,
> extends EffectivePlanDay<T> {
  coachDate: string;
}

export function planDayDates<T extends CalendarPlanDay>(
  plan: CalendarPlan,
  days: readonly T[],
  shifts: readonly CalendarPlanDayShift[],
): PlanDayDates<T>[] {
  const effective = effectivePlanDays(plan, days, shifts);
  const coachShifts = shifts.filter((row) => row.kind !== 'student_week');
  const coach =
    coachShifts.length === shifts.length ? effective : effectivePlanDays(plan, days, coachShifts);
  return effective.map((item, index) => ({
    ...item,
    coachDate: coach[index]?.effectiveDate ?? item.effectiveDate,
  }));
}

/** Training days arrive in plan order, even after their dates have changed. */
export function trainingDateWindow(
  plan: CalendarPlan & { coach_id: string | null },
  training: readonly PlanDayDates[],
  completed: ReadonlySet<string>,
  siblings: readonly { coach_id: string | null; firstTrainingDate: string | null }[],
) {
  const start = normalizeDateOnly(plan.start_date);
  let latestCompleted = '';
  let lastCoachDate = '';
  let hasUnfinished = false;
  for (const { day, effectiveDate, coachDate } of training) {
    if (!completed.has(day.id)) hasUnfinished = true;
    if (!hasUnfinished && effectiveDate > latestCompleted) latestCompleted = effectiveDate;
    if (coachDate > lastCoachDate) lastCoachDate = coachDate;
  }
  // No YYYY-MM-DD target exists after a completion on the last API date.
  if (!hasUnfinished || latestCompleted === '9999-12-31') return undefined;

  let next: string | null = null;
  for (const { coach_id, firstTrainingDate } of siblings) {
    if (coach_id !== plan.coach_id || !firstTrainingDate || firstTrainingDate <= lastCoachDate)
      continue;
    if (!next || firstTrainingDate < next) next = firstTrainingDate;
  }
  return {
    from: latestCompleted >= start ? addDays(latestCompleted, 1) : start,
    to: next ? addDays(next, -1) : null,
  };
}

export function weekDateOptions(
  training: readonly PlanDayDates[],
  completed: ReadonlySet<string>,
  allowedByOtherPlans: (date: string) => boolean,
): { week_number: number; dates: string[] }[] {
  const weeks = new Map<number, PlanDayDates[]>();
  for (const item of training) {
    const week = item.day.week_number;
    const group = weeks.get(week) ?? [];
    group.push(item);
    weeks.set(week, group);
  }
  const ordered = [...weeks]
    .sort(([a], [b]) => a - b)
    .map(([week_number, days]) => ({
      week_number,
      days,
      occupied: days.map((item) => item.effectiveDate).sort(),
    }));
  return ordered.flatMap(({ week_number, days, occupied }, index) => {
    if (days.every((item) => completed.has(item.day.id))) return [];
    const previous = ordered[index - 1]?.occupied.at(-1);
    const next = ordered[index + 1]?.occupied[0];
    const coach = days.map((item) => item.coachDate).sort();
    const start = coach[0];
    const last = coach.at(-1);
    if (!start || !last) return [];
    const dates = new Set(occupied);
    for (let i = 1; ; i++) {
      const date = plannedDate(start, 1, i);
      if (date.startsWith('+') || (i > 7 && date > last) || (next && date >= next)) break;
      if ((!previous || date > previous) && allowedByOtherPlans(date)) dates.add(date);
    }
    return [{ week_number, dates: [...dates].sort() }];
  });
}
