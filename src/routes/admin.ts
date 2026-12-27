import { adminReferralRouter } from './admin-referral';
import { targetsVersion } from './plans/target-compatibility';
import { requestIdOf } from '../middleware/requestId';
import { adminVipRouter } from './admin-vip';
import { adminEntitlementRouter } from './coach-entitlements';
import { adminContentReportsRouter } from './admin-content-reports';
import type { OssService } from '../services/oss';
import { adminCoachReviewsRouter } from './admin-coach-reviews';
import { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/types';
import {
  getAdminOverview,
  getAdminPlan,
  getAdminUser,
  listAdminExerciseUsage,
  listAdminBindings,
  listAdminPlans,
  listAdminUsers,
} from '../handlers/admin';
import { requireRole } from '../middleware/auth';
import { adminCustomExercisesRouter } from './admin-custom-exercises';
import { adminCoachApplicationsRouter } from './admin-coach-applications';
import type { CoachApplicationDeps } from './coach-applications';
import { route, validationEnvelope } from './http';

interface AdminRouterDeps {
  db: Kysely<Database>;
  onboarding?: CoachApplicationDeps;
  oss?: OssService | undefined;
}

const IdParamSchema = z.object({ id: z.string().uuid() });

export function adminRouter(deps: AdminRouterDeps): ExpressRouter {
  const router = Router();

  router.use(requireRole('admin'));
  // Access tokens are stateless (≤ JWT_ACCESS_TTL residual after any role
  // change, consistent app-wide). The admin surface additionally re-verifies
  // the live DB role so a token minted before a demotion/removal — or with a
  // stale admin claim — can never read platform-wide data.
  router.use((req, res, next) => {
    void (async () => {
      const userId = req.user?.id;
      const row = userId
        ? await deps.db
            .selectFrom('users')
            .select('role')
            .where('id', '=', userId)
            .executeTakeFirst()
        : undefined;
      if (row?.role !== 'admin') {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }
      next();
    })().catch(next);
  });

  router.use(
    '/referral',
    adminReferralRouter(deps.db, deps.oss, deps.onboarding?.config.REFERRAL_QUOTA ?? 20),
  );
  router.use('/vip', adminVipRouter(deps.db));
  router.use(adminEntitlementRouter(deps.db));
  if (deps.onboarding?.config.COACH_REVIEWS_ENABLED === true) {
    router.use('/coach-reviews', adminCoachReviewsRouter(deps.db));
  }
  router.use('/reports', adminContentReportsRouter(deps.db, deps.oss));
  router.use('/custom-exercises', adminCustomExercisesRouter(deps.db));

  if (deps.onboarding?.config.COACH_ONBOARDING_ENABLED === true) {
    router.use('/coach-applications', adminCoachApplicationsRouter(deps.onboarding));
  }

  for (const action of ['suspend', 'restore'] as const) {
    router.post(
      '/users/:id/' + action,
      route(async (req, res) => {
        const params = IdParamSchema.safeParse(req.params);
        if (!params.success) {
          res.status(400).json(validationEnvelope(params.error));
          return;
        }
        const body = z
          .object({ reason: z.string().trim().max(500).nullish() })
          .safeParse(req.body ?? {});
        if (!body.success) {
          res.status(422).json(validationEnvelope(body.error));
          return;
        }
        const id = params.data.id;
        if (!req.user) {
          res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
          return;
        }
        const by = req.user.id;
        const result = await deps.db.transaction().execute(async (trx) => {
          const user = await trx
            .selectFrom('users')
            .select(['role', 'suspended_at'])
            .where('id', '=', id)
            .forUpdate()
            .executeTakeFirst();
          if (!user) return { status: 404, error: 'USER_NOT_FOUND' };
          if (user.role === 'admin' || id === by)
            return { status: 403, error: 'AUTHORIZATION_FORBIDDEN' };
          const suspend = action === 'suspend';
          if (suspend !== Boolean(user.suspended_at)) {
            await trx
              .updateTable('users')
              .set({ suspended_at: suspend ? new Date() : null, suspended_by: suspend ? by : null })
              .where('id', '=', id)
              .execute();
            await trx
              .insertInto('account_action_history')
              .values({
                actor_id: by,
                target_user_id: id,
                action,
                reason: body.data.reason ?? null,
                request_id: requestIdOf(req),
              })
              .execute();
          }
          return undefined;
        });
        if (result) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({});
      }),
    );
  }

  router.get(
    '/exercise-usage',
    route(async (req, res) => {
      res.status(200).json(await listAdminExerciseUsage(deps.db, req.locale));
    }),
  );

  router.get(
    '/overview',
    route(async (_req, res) => {
      res.status(200).json(await getAdminOverview(deps.db));
    }),
  );

  router.get(
    '/users',
    route(async (_req, res) => {
      res.status(200).json(await listAdminUsers(deps.db));
    }),
  );

  router.get(
    '/users/:id',
    route(async (req, res) => {
      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const result = await getAdminUser(deps.db, params.data.id);
      if (!result) {
        res.status(404).json({ error: 'ADMIN_USER_NOT_FOUND' });
        return;
      }
      res.status(200).json(result);
    }),
  );

  router.get(
    '/bindings',
    route(async (_req, res) => {
      res.status(200).json(await listAdminBindings(deps.db));
    }),
  );

  router.get(
    '/plans',
    route(async (_req, res) => {
      res.status(200).json(await listAdminPlans(deps.db));
    }),
  );

  router.get(
    '/plans/:id',
    route(async (req, res) => {
      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      res.vary('X-MeetPR-Targets');
      const plan = await getAdminPlan(deps.db, params.data.id, req.locale, targetsVersion(req));
      if (!plan) {
        res.status(404).json({ error: 'ADMIN_PLAN_NOT_FOUND' });
        return;
      }
      res.status(200).json(plan);
    }),
  );

  return router;
}
