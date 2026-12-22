import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import { z } from 'zod';

import type { Database } from '../../db/types';
import { planDayDates, type CalendarPlanDayShift } from '../../domain/plan-calendar';
import {
  type CalendarChange,
  assertPlanDates,
  availableWeekDates,
  lockPlanCalendarChange,
  lockPlanShiftContext,
} from '../../handlers/plan-dates';
import type { Logger } from '../../logger';
import { normalizeDateOnly } from '../../utils/date';
import { uuidEquals } from '../../utils/uuid';
import { route, validationEnvelope } from '../http';
import { CalendarDateSchema, IdParamSchema } from './schemas';

const Params = IdParamSchema.extend({
  week_number: z
    .string()
    .regex(/^[1-9]\d?$/)
    .transform(Number)
    .pipe(z.number().max(52)),
});
const Move = z
  .object({
    day_id: z.string().uuid().toLowerCase(),
    from_date: CalendarDateSchema,
    to_date: CalendarDateSchema,
  })
  .strict()
  .refine((day) => day.from_date !== day.to_date, 'Expected a changed date');
const Body = z
  .object({
    days: z
      .array(Move)
      .min(1)
      .refine(
        (days) => new Set(days.map((day) => day.day_id)).size === days.length,
        'Duplicate day_id',
      ),
  })
  .strict();

export async function completedDayIds(db: Transaction<Database>, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db
    .selectFrom('plan_day_completions')
    .select('plan_day_id')
    .where('plan_day_id', 'in', ids)
    .execute();
  return new Set(rows.map((row) => row.plan_day_id));
}

// Preview the reset for overlap validation. A returned error commits the
// transaction, so deleteStudentMoves must run only after all checks pass.
export function resetStudentMoves(shifts: CalendarPlanDayShift[], preserve: ReadonlySet<string>) {
  const removed: CalendarPlanDayShift[] = [];
  const kept: CalendarPlanDayShift[] = [];
  for (const row of shifts) {
    if (row.kind === 'student_week' && !preserve.has(row.plan_day_id)) removed.push(row);
    else kept.push(row);
  }
  return { removed, kept };
}

export async function deleteStudentMoves(db: Transaction<Database>, rows: CalendarPlanDayShift[]) {
  if (!rows.length) return;
  const batches = [...new Set(rows.map((row) => row.batch_id))];
  await db
    .deleteFrom('plan_day_shifts')
    .where(
      'id',
      'in',
      rows.map((row) => row.id),
    )
    .execute();
  await db
    .deleteFrom('plan_shift_batches')
    .where('kind', '=', 'student_week')
    .where('id', 'in', batches)
    .where(
      'id',
      'not in',
      db.selectFrom('plan_day_shifts').select('batch_id').where('batch_id', 'in', batches),
    )
    .execute();
}

export async function validateCoachEdit(
  db: Transaction<Database>,
  calendar: CalendarChange,
  plan: CalendarChange['plan'],
  days = calendar.days,
  resetDate = false,
) {
  const resetAll =
    normalizeDateOnly(plan.start_date) !== normalizeDateOnly(calendar.plan.start_date) ||
    plan.anchor_weekday !== calendar.plan.anchor_weekday;
  // The web editor moves a day by deleting and recreating it. Replacing
  // content at the same position must not reset other training days.
  const trainingSlots = (rows: CalendarChange['days']) =>
    new Set(
      rows
        .filter((day) => !day.is_rest && !day.is_placeholder)
        .map((day) => [day.week_number, day.day_of_week].join(':')),
    );
  const before = trainingSlots(calendar.days);
  const after = trainingSlots(days);
  const original = new Map(calendar.days.map((day) => [day.id, day]));
  const positionChanged =
    resetDate ||
    days.some((day) => {
      const old = original.get(day.id);
      return old && (old.week_number !== day.week_number || old.day_of_week !== day.day_of_week);
    }) ||
    ([...before].some((slot) => !after.has(slot)) && [...after].some((slot) => !before.has(slot)));
  const retained = new Set(days.map((day) => day.id));
  const preserve = resetAll
    ? new Set<string>()
    : positionChanged
      ? await completedDayIds(db, [...retained])
      : retained;
  const reset = resetStudentMoves(calendar.shifts, preserve);
  assertPlanDates(calendar, plan, days, reset.kept);
  await deleteStudentMoves(db, reset.removed);
}

async function adjust(
  db: Transaction<Database>,
  studentId: string,
  planId: string,
  week: number,
  moves: z.infer<typeof Move>[],
) {
  const owner = await db
    .selectFrom('plans')
    .select('coach_id')
    .where('id', '=', planId)
    .where('trainee_id', '=', studentId)
    .executeTakeFirst();
  if (owner?.coach_id == null) return { error: 'NOT_PLAN_STUDENT' } as const;
  const calendar = await lockPlanCalendarChange(db, planId, owner.coach_id, 'student');
  if (!calendar || !uuidEquals(calendar.plan.trainee_id, studentId))
    return { error: 'NOT_PLAN_STUDENT' } as const;
  const { plan, days } = await lockPlanShiftContext(db, calendar.plan);
  if (plan.status !== 'published') return { error: 'PLAN_NOT_ACTIVE' } as const;
  const training = days.filter((day) => !day.is_rest);
  const current = planDayDates(plan, training, calendar.shifts);
  const byId = new Map(
    current.filter((item) => item.day.week_number === week).map((item) => [item.day.id, item]),
  );
  if (moves.some((m) => !byId.has(m.day_id))) return { error: 'DATE_NOT_ALLOWED' } as const;
  const completed = await completedDayIds(
    db,
    training.map((day) => day.id),
  );
  const retry = moves.every((m) => byId.get(m.day_id)?.effectiveDate === m.to_date);
  if (!retry) {
    if (moves.some((m) => completed.has(m.day_id))) return { error: 'DAY_COMPLETED' } as const;
    if (moves.some((m) => byId.get(m.day_id)?.effectiveDate !== m.from_date))
      return { error: 'WEEK_DATES_CHANGED' } as const;
    const targets = new Map(moves.map((m) => [m.day_id, m.to_date]));
    // lockPlanShiftContext orders by plan position. Completed days occupy
    // dates, but do not constrain the remaining D sequence.
    const occupied = new Set<string>();
    let previous: string | undefined;
    for (const { day, effectiveDate } of byId.values()) {
      const date = targets.get(day.id) ?? effectiveDate;
      if (occupied.has(date)) return { error: 'DATE_NOT_ALLOWED' } as const;
      occupied.add(date);
      if (completed.has(day.id)) continue;
      if (previous && previous >= date) return { error: 'DATE_NOT_ALLOWED' } as const;
      previous = date;
    }
    const replaced = calendar.shifts.filter(
      (row) => row.kind === 'student_week' && targets.has(row.plan_day_id),
    );
    const pending = moves.filter((m) => m.to_date !== byId.get(m.day_id)?.coachDate);
    const batchId = randomUUID();
    const seq = Math.max(0, ...calendar.shifts.map((row) => row.seq)) + 1;
    const added = pending.map((m) => ({
      id: randomUUID(),
      plan_day_id: m.day_id,
      batch_id: batchId,
      seq,
      kind: 'student_week' as const,
      shifted_to_date: m.to_date,
      created_at: new Date(),
    }));
    const proposed = [...calendar.shifts.filter((row) => !replaced.includes(row)), ...added];
    assertPlanDates(calendar, plan, calendar.days, proposed);
    const options = availableWeekDates(calendar, current, completed).find(
      (option) => option.week_number === week,
    );
    if (moves.some((m) => !options?.dates.includes(m.to_date)))
      return { error: 'DATE_NOT_ALLOWED' } as const;
    await deleteStudentMoves(db, replaced);
    const anchor = pending.map((m) => m.to_date).sort()[0];
    if (anchor) {
      await db
        .insertInto('plan_shift_batches')
        .values({
          id: batchId,
          plan_id: planId,
          actor_id: studentId,
          actor_role: 'coached_student',
          kind: 'student_week',
          anchor_date: anchor,
          offset_days: 1,
        })
        .execute();
      await db
        .insertInto('plan_day_shifts')
        .values(
          added.map(({ id, plan_day_id, batch_id, shifted_to_date }) => ({
            id,
            plan_day_id,
            batch_id,
            shifted_to_date,
            student_id: studentId,
          })),
        )
        .execute();
    }
    calendar.shifts = proposed;
  }
  const result = planDayDates(plan, training, calendar.shifts);
  return {
    retry,
    body: {
      week_number: week,
      days: result
        .filter((item) => item.day.week_number === week)
        .map(({ day, effectiveDate, coachDate }) => ({
          day_id: day.id,
          date: effectiveDate,
          coach_date: coachDate === effectiveDate ? null : coachDate,
        })),
      week_date_options: availableWeekDates(calendar, result, completed),
    },
  };
}

export function studentWeekDates(deps: {
  db: Kysely<Database>;
  logger: Logger;
  studentWeekDatesEnabled?: boolean;
}) {
  return route(async (req, res) => {
    if (!req.user) {
      res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      return;
    }
    if (!deps.studentWeekDatesEnabled) {
      res.status(409).json({ error: 'STUDENT_WEEK_DATES_DISABLED' });
      return;
    }
    const params = Params.safeParse(req.params);
    const body = Body.safeParse(req.body);
    if (!params.success) {
      res.status(400).json(validationEnvelope(params.error));
      return;
    }
    if (!body.success) {
      res.status(400).json(validationEnvelope(body.error));
      return;
    }
    const { id: planId, week_number: week } = params.data;
    const studentId = req.user.id;
    const result = await deps.db
      .transaction()
      .execute((trx) => adjust(trx, studentId, planId, week, body.data.days));
    if (result.error) {
      res.status(result.error === 'NOT_PLAN_STUDENT' ? 403 : 409).json({ error: result.error });
      return;
    }
    if (!result.retry)
      deps.logger.info(
        { planId, studentId, weekNumber: week, dayCount: body.data.days.length },
        'student_week_dates_adjusted',
      );
    res.json(result.body);
  });
}
