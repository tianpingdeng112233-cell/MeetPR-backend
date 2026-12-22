import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import { z } from 'zod';

import type { Database } from '../../db/types';
import {
  planDayDates,
  trainingDateWindow,
  type CalendarPlanDayShift,
  type PlanDayDates,
} from '../../domain/plan-calendar';
import {
  type CalendarChange,
  assertPlanDates,
  availableWeekDates,
  lockPlanCalendarChange,
  lockPlanShiftContext,
  studentDateOptions,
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
    .pipe(z.number().max(52))
    .optional(),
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
  return partitionStudentMoves(shifts, (id) => !preserve.has(id));
}

function partitionStudentMoves(shifts: CalendarPlanDayShift[], remove: (id: string) => boolean) {
  const removed: CalendarPlanDayShift[] = [];
  const kept: CalendarPlanDayShift[] = [];
  for (const row of shifts) {
    if (row.kind === 'student_week' && remove(row.plan_day_id)) removed.push(row);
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

// lockPlanShiftContext supplies plan order. Completed days occupy dates but
// drop out of the sequence. Only the legacy endpoint checks untouched pairs.
function validPlacement(
  days: Iterable<PlanDayDates>,
  completed: ReadonlySet<string>,
  targets: ReadonlyMap<string, string>,
  checkWholeWeek: boolean,
) {
  const targetDates = new Set(targets.values());
  const occupied = new Set<string>();
  let previous: { date: string; moved: boolean } | undefined;
  for (const { day, effectiveDate } of days) {
    const moved = targets.has(day.id);
    const date = targets.get(day.id) ?? effectiveDate;
    if (occupied.has(date) && (checkWholeWeek || targetDates.has(date))) return false;
    occupied.add(date);
    if (completed.has(day.id)) continue;
    if (previous && previous.date >= date && (checkWholeWeek || moved || previous.moved))
      return false;
    previous = { date, moved };
  }
  return true;
}

function proposeMoves(
  shifts: CalendarPlanDayShift[],
  byId: ReadonlyMap<string, PlanDayDates>,
  targets: ReadonlyMap<string, string>,
) {
  const { removed: replaced, kept: proposed } = partitionStudentMoves(shifts, (id) =>
    targets.has(id),
  );
  const batchId = randomUUID();
  const seq = Math.max(0, ...shifts.map((row) => row.seq)) + 1;
  const added = [];
  for (const [plan_day_id, shifted_to_date] of targets) {
    if (shifted_to_date === byId.get(plan_day_id)?.coachDate) continue;
    const row = { id: randomUUID(), plan_day_id, batch_id: batchId, shifted_to_date };
    added.push(row);
    proposed.push({ ...row, seq, kind: 'student_week', created_at: new Date() });
  }
  return { replaced, proposed, added, batchId };
}

async function writeStudentMoves(
  db: Transaction<Database>,
  studentId: string,
  planId: string,
  { replaced, added, batchId }: ReturnType<typeof proposeMoves>,
) {
  await deleteStudentMoves(db, replaced);
  const anchor = added.map((row) => row.shifted_to_date).sort()[0];
  if (!anchor) return;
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
    .values(added.map((row) => ({ ...row, student_id: studentId })))
    .execute();
}

async function adjust(
  db: Transaction<Database>,
  studentId: string,
  planId: string,
  week: number | undefined,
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
  const inScope = (item: PlanDayDates) => week === undefined || item.day.week_number === week;
  const byId = new Map(current.filter(inScope).map((item) => [item.day.id, item]));
  if (moves.some((m) => !byId.has(m.day_id))) return { error: 'DATE_NOT_ALLOWED' } as const;
  const completed = await completedDayIds(
    db,
    training.map((day) => day.id),
  );
  const retry = moves.every((m) => byId.get(m.day_id)?.effectiveDate === m.to_date);
  const targets = new Map(moves.map((m) => [m.day_id, m.to_date]));
  if (!retry) {
    if (moves.some((m) => completed.has(m.day_id))) return { error: 'DAY_COMPLETED' } as const;
    if (moves.some((m) => byId.get(m.day_id)?.effectiveDate !== m.from_date))
      return { error: 'WEEK_DATES_CHANGED' } as const;
    if (week === undefined) {
      const window = trainingDateWindow(plan, current, completed, calendar.siblings);
      if (
        !window ||
        moves.some(
          ({ to_date }) => to_date < window.from || (window.to !== null && to_date > window.to),
        )
      )
        return { error: 'DATE_NOT_ALLOWED' } as const;
    }
    if (!validPlacement(byId.values(), completed, targets, week !== undefined))
      return { error: 'DATE_NOT_ALLOWED' } as const;
    const change = proposeMoves(calendar.shifts, byId, targets);
    if (week !== undefined) {
      assertPlanDates(calendar, plan, calendar.days, change.proposed);
      const options = availableWeekDates(calendar, current, completed).find(
        (option) => option.week_number === week,
      );
      if (moves.some((m) => !options?.dates.includes(m.to_date)))
        return { error: 'DATE_NOT_ALLOWED' } as const;
    }
    await writeStudentMoves(db, studentId, planId, change);
    calendar.shifts = change.proposed;
  }
  const result = planDayDates(plan, training, calendar.shifts);
  return {
    retry,
    weekNumbers: [
      ...new Set(training.filter((day) => targets.has(day.id)).map((day) => day.week_number)),
    ],
    body: {
      ...(week === undefined
        ? studentDateOptions(calendar, result, completed)
        : {
            week_number: week,
            week_date_options: availableWeekDates(calendar, result, completed),
          }),
      days: result.filter(inScope).map(({ day, effectiveDate, coachDate }) => ({
        day_id: day.id,
        date: effectiveDate,
        coach_date: coachDate === effectiveDate ? null : coachDate,
      })),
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
        {
          planId,
          studentId,
          ...(week === undefined ? { weekNumbers: result.weekNumbers } : { weekNumber: week }),
          dayCount: body.data.days.length,
        },
        'student_week_dates_adjusted',
      );
    res.json(result.body);
  });
}
