import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Database } from '../../db/types';
import { hasAcceptedBond } from '../../db/bonds';
import { endDateForWeeks } from '../../handlers/plan-dates';
import { calculateTrainingMaxKg, formatTrainingMaxKg } from '../../services/trainingMax';
import type { CreatePlanBodySchema } from './schemas';

type Draft = z.infer<typeof CreatePlanBodySchema>;

export function trainingMaxWrite(oneRmKg: number | undefined): Record<string, unknown> {
  if (oneRmKg === undefined) return {};
  return {
    training_max: formatTrainingMaxKg(calculateTrainingMaxKg(oneRmKg)),
    tm_set_at: sql<Date>`now()`,
  };
}

export async function draftAccess(db: Transaction<Database>, coachId: string, traineeId: string) {
  const trainee = await db
    .selectFrom('users')
    .select('id')
    .where('id', '=', traineeId)
    .where('role', 'in', ['coached_student', 'self_train_student'])
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!trainee) return { status: 400, error: 'TRAINEE_NOT_FOUND' };
  if (!(await hasAcceptedBond(db, coachId, traineeId, 'for share')))
    return { status: 403, error: 'AUTHORIZATION_FORBIDDEN' };
  return null;
}

export function draftEnd(plan: Draft) {
  return plan.end_date ?? endDateForWeeks(plan.start_date, plan.plan_weeks);
}

export function insertPlan(
  db: Transaction<Database>,
  coachId: string,
  plan: Draft,
  groupId?: string,
  imported?: { imported_history: boolean; date_estimated: boolean },
) {
  return db
    .insertInto('plans')
    .values({
      coach_id: coachId,
      trainee_id: plan.trainee_id,
      name: plan.name,
      start_date: plan.start_date,
      end_date: draftEnd(plan),
      plan_weeks: plan.plan_weeks,
      source: plan.source,
      source_template_id: plan.source_template_id ?? null,
      kind: plan.kind ?? 'regular',
      anchor_weekday: plan.anchor_weekday ?? null,
      ...trainingMaxWrite(plan.one_rm_kg),
      ...(groupId && { group_id: groupId }),
      ...imported,
      ...(imported?.imported_history && { status: 'completed' as const }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
