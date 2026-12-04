import { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types';
import { requireRole } from '../middleware/auth';
import {
  billingDay,
  TRIAL_IMPORT_LIMIT,
  boundStudents,
  changeEntitlement,
  entitlementRow,
  importCount,
  lockCoach,
  resolveEntitlement,
} from '../services/coach-entitlements';
import { isIsoCalendarDate } from '../utils/date';
import { route } from './http';

const day = z.string().refine(isIsoCalendarDate).nullable().optional();
const changes = z
  .object({
    note: z.string().trim().min(1),
    trial_until: day,
    legacy_free_until: day,
    vip_until: day,
    vip_tier: z.enum(['starter', 'growth', 'senior', 'custom']).nullable().optional(),
    vip_student_limit: z.number().int().min(51).max(500).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 1);
const limits = { starter: 10, growth: 25, senior: 50 };

export function coachEntitlementRouter(
  db: Kysely<Database>,
  billingEnforced: boolean,
): ExpressRouter {
  const router = Router();
  router.get(
    '/',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const id = req.user.id;
      const bound = await boundStudents(db, id);
      const row = await entitlementRow(db, id);
      const { status, tier, studentLimit, until, graceUntil, daysLeft, importRule } =
        resolveEntitlement(row, billingDay(), bound);
      res.json({
        billingEnforced,
        status,
        tier,
        studentLimit,
        until,
        graceUntil,
        daysLeft,
        boundStudents: bound,
        lastDates: {
          trialUntil: row?.trial_until ?? null,
          vipUntil: row?.vip_until ?? null,
          legacyFreeUntil: row?.legacy_free_until ?? null,
        },
        lastTier: row?.vip_tier ?? null,
        trialImports:
          importRule === 'trial_total'
            ? { used: await importCount(db, id), limit: TRIAL_IMPORT_LIMIT }
            : null,
      });
    }),
  );
  return router;
}
export function adminEntitlementRouter(db: Kysely<Database>): ExpressRouter {
  const router = Router();
  router.get(
    '/coaches/:id/entitlement',
    route(async (req, res) => {
      const id = z.string().uuid().safeParse(req.params.id);
      if (!id.success) {
        res.status(422).json({ error: 'VALIDATION_ERROR' });
        return;
      }
      const coach = await db
        .selectFrom('users')
        .select('id')
        .where('id', '=', id.data)
        .where('role', '=', 'coach')
        .executeTakeFirst();
      if (!coach) {
        res.status(404).json({ error: 'COACH_NOT_FOUND' });
        return;
      }
      const entitlement = await entitlementRow(db, coach.id);
      const resolved = resolveEntitlement(
        entitlement,
        billingDay(),
        await boundStudents(db, coach.id),
      );
      const events = await db
        .selectFrom('coach_entitlement_events')
        .selectAll()
        .where('coach_user_id', '=', coach.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(50)
        .execute();
      res.json({ entitlement: entitlement ?? null, resolved, events });
    }),
  );
  router.put(
    '/coaches/:id/entitlement',
    route(async (req, res) => {
      const id = z.string().uuid().safeParse(req.params.id);
      const actor = req.user;
      if (!actor) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const body = changes.safeParse(req.body);
      if (!id.success || !body.success) {
        res.status(422).json({ error: 'VALIDATION_ERROR' });
        return;
      }
      const result = await db.transaction().execute(async (trx) => {
        if (!(await lockCoach(trx, id.data)))
          return { status: 404, body: { error: 'COACH_NOT_FOUND' } };
        const before = await entitlementRow(trx, id.data);
        const { note, vip_student_limit, ...fields } = body.data;
        const tier = fields.vip_tier === undefined ? before?.vip_tier : fields.vip_tier;
        if (
          (fields.vip_tier === 'custom' && vip_student_limit === undefined) ||
          (vip_student_limit !== undefined && tier !== 'custom') ||
          ((fields.vip_until === undefined ? before?.vip_until : fields.vip_until) && !tier)
        )
          return { status: 422, body: { error: 'VALIDATION_ERROR' } };
        let limit = before?.vip_student_limit ?? null;
        if (vip_student_limit !== undefined) limit = vip_student_limit;
        else if (tier !== before?.vip_tier) limit = tier && tier !== 'custom' ? limits[tier] : null;
        const entitlement = await changeEntitlement(
          trx,
          id.data,
          before,
          {
            vip_tier: tier ?? null,
            vip_student_limit: limit ?? null,
            vip_until:
              fields.vip_until === undefined ? (before?.vip_until ?? null) : fields.vip_until,
            legacy_free_until:
              fields.legacy_free_until === undefined
                ? (before?.legacy_free_until ?? null)
                : fields.legacy_free_until,
            trial_until:
              fields.trial_until === undefined ? (before?.trial_until ?? null) : fields.trial_until,
          },
          'admin_set',
          actor.id,
          note,
        );
        return { status: 200, body: { entitlement } };
      });
      res.status(result.status).json(result.body);
    }),
  );
  return router;
}
