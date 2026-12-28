import { Router } from 'express';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';
import { assertGroupDates, planDatesErrorHandler } from '../../handlers/plan-dates';
import { requireRole } from '../../middleware/auth';
import { requirePlan } from '../../services/coach-entitlements';
import { draftAccess, draftEnd, insertDraft } from './drafts';
import { utcDate } from '../../utils/date';
import { route, validationEnvelope } from '../http';
import { CreatePlanGroupBodySchema } from './schemas';
import { toPlan, type PlanRow } from './serialization';

type Db = Kysely<Database>;
export interface PlanGroup {
  id: string;
  name: string;
  position: number;
  size: number;
}

export async function planGroups(db: Db, plans: Pick<PlanRow, 'group_id'>[]) {
  const groupIds = [...new Set(plans.flatMap((p) => (p.group_id ? [p.group_id] : [])))];
  const byPlan = new Map<string, PlanGroup>();
  if (!groupIds.length) return byPlan;
  const members = await db
    .selectFrom('plans as p')
    .innerJoin('plan_groups as g', 'g.id', 'p.group_id')
    .select(['p.id as plan_id', 'g.id', 'g.name'])
    .where('g.id', 'in', groupIds)
    .orderBy('g.id')
    .orderBy('p.start_date')
    .orderBy('p.created_at')
    .orderBy('p.id')
    .execute();
  const membersByGroup = new Map<string, typeof members>();
  for (const member of members) {
    const group = membersByGroup.get(member.id);
    if (group) group.push(member);
    else membersByGroup.set(member.id, [member]);
  }
  for (const group of membersByGroup.values()) {
    group.forEach((member, index) =>
      byPlan.set(member.plan_id, {
        id: member.id,
        name: member.name,
        position: index + 1,
        size: group.length,
      }),
    );
  }
  return byPlan;
}

export async function planGroup(db: Db, plan: Pick<PlanRow, 'id' | 'group_id'>) {
  return (await planGroups(db, [plan])).get(plan.id) ?? null;
}

export function planGroupsRouter(db: Db, billingEnforced: boolean) {
  const router = Router();
  router.post(
    '/',
    requireRole('coach'),
    route(async (req, res) => {
      const user = req.user;
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      await requirePlan(db, billingEnforced, user);
      const parsed = CreatePlanGroupBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(validationEnvelope(parsed.error));
        return;
      }
      const { trainee_id, name, plans } = parsed.data;
      const [first, ...remaining] = plans;
      if (!first) throw new Error('Validated plan group has no members');
      let end = draftEnd(first);
      for (const plan of remaining) {
        const gapDays =
          (utcDate(plan.start_date).getTime() - utcDate(end).getTime()) / 86_400_000 - 1;
        if (gapDays < 0 || gapDays > 6) {
          res.status(400).json({ error: 'plan_group_not_contiguous' });
          return;
        }
        end = draftEnd(plan);
      }
      const result = await db.transaction().execute(async (trx) => {
        const denied = await draftAccess(trx, user.id, trainee_id);
        if (denied) return { denied };
        await assertGroupDates(trx, trainee_id, first.start_date, end);
        const group = await trx
          .insertInto('plan_groups')
          .values({ coach_id: user.id, trainee_id, name })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow();
        const rows = [];
        for (const plan of plans) rows.push(await insertDraft(trx, user.id, plan, group.id));
        return {
          body: {
            group,
            plans: rows.map((row, i) => ({
              ...toPlan(row),
              group: { ...group, position: i + 1, size: rows.length },
            })),
          },
        };
      });
      if (result.denied) {
        res.status(result.denied.status).json({ error: result.denied.error });
        return;
      }
      res.status(201).json(result.body);
    }),
  );
  router.use(planDatesErrorHandler);
  return router;
}
