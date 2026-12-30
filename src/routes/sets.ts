import { supportsWarmup } from '../handlers/warmups';
import { SetResultFields } from './set-result-fields';
import { hasAcceptedBond } from '../db/bonds';
import { fetchWeightSuggestions } from '../handlers/weight-suggestions';
import { serializeSetLogWeight } from '../handlers/set-log-serialization';
import { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/types';
import { recordSetLogActivity } from '../handlers/activity-ledger';
import { deleteStudentAddedSetLog } from '../handlers/sets-delete';
import { fetchCoachSetLogs, fetchOwnSetLogs } from '../handlers/sets-fetch';
import {
  AdhocDayConflictError,
  PlanDayRestError,
  SetLogValidationError,
  canLogPlanDay,
  exerciseExists,
  isAccessoryExercise,
  resolvePlanExercise,
  upsertAdhocSetLog,
  upsertSetLog,
} from '../handlers/sets-log';
import { requireRole } from '../middleware/auth';
import { isIsoCalendarDate, isoCalendarDateSchemaMessage, trainingDay } from '../utils/date';
import { uuidEquals } from '../utils/uuid';
import { route, validationEnvelope } from './http';
import { reconcileOneRmAfter } from './one-rm-reconcile';

interface SetsRouterDeps {
  db: Kysely<Database>;
  pushEnabled?: boolean;
  oneRmAutoUpdate?: boolean;
  completionEnabled?: boolean;
  silentCompletionLeavesOpen?: boolean;
}

const UuidSchema = z.string().uuid();
const DateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD')
  .refine(isIsoCalendarDate, isoCalendarDateSchemaMessage());
const SetLogCommonFields = {
  ...SetResultFields,
  actual_rir: z.number().int().min(0).max(9).nullable().optional(),
  completed: z.boolean(),
  failed: z.boolean().optional(),
  is_warmup: z.boolean().optional().default(false),
};

interface SetLogCommonShape {
  weight_kg: string | null;
  rpe?: string | null | undefined;
  failed?: boolean | undefined;
}

function normalizeSetLogBody<T extends SetLogCommonShape>(body: T) {
  return {
    ...body,
    failed: body.failed ?? false,
    weight_kg: body.weight_kg === null ? null : Number(body.weight_kg).toFixed(2),
    rpe: body.rpe == null ? null : Number(body.rpe).toFixed(1),
  };
}

// Two mutually exclusive body shapes (spec 010): coached sets point at a plan
// slot (logged_date optional for old-build compatibility); adhoc sets point
// straight at an exercise and must carry the client-local logged_date.
const CoachedSetLogBodySchema = z
  .object({
    plan_exercise_id: UuidSchema,
    logged_date: DateSchema.optional(),
    ...SetLogCommonFields,
  })
  .strict()
  .refine((body) => body.rpe == null || body.actual_rir == null, {
    path: ['actual_rir'],
    message: 'Choose either actual RPE or actual RIR',
  })
  .transform(normalizeSetLogBody);

const AdhocSetLogBodySchema = z
  .object({
    exercise_id: UuidSchema,
    plan_day_id: UuidSchema.optional(),
    logged_date: DateSchema,
    ...SetLogCommonFields,
  })
  .strict()
  .refine((body) => body.rpe == null || body.actual_rir == null, {
    path: ['actual_rir'],
    message: 'Choose either actual RPE or actual RIR',
  })
  .transform(normalizeSetLogBody);

const SetLogBodySchema = z.union([CoachedSetLogBodySchema, AdhocSetLogBodySchema]);

const StudentIdParamSchema = z.object({
  id: UuidSchema,
});

const SetLogQuerySchema = z
  .object({
    from: DateSchema,
    to: DateSchema,
    // plan (default) = pre-0031 behavior for deployed builds; all = adhoc +
    // orphaned + plan rows on training-day (logged_date) windows (spec 010).
    scope: z.enum(['plan', 'all']).default('plan'),
  })
  .strict()
  .refine((query) => query.to >= query.from, {
    path: ['to'],
    message: 'to must be on or after from',
  });

export function setsRouter(deps: SetsRouterDeps): ExpressRouter {
  const router = Router();

  router.post(
    '/log',
    requireRole('coached_student', 'self_train_student'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const warmupShape = z
        .object({
          is_warmup: z.literal(true),
          plan_exercise_id: z.unknown().optional(),
          adhoc: z.unknown().optional(),
        })
        .safeParse(req.body);
      if (
        warmupShape.success &&
        (!warmupShape.data.plan_exercise_id || warmupShape.data.adhoc === true)
      ) {
        res.status(422).json({ error: 'SET_WARMUP_PLAN_REQUIRED' });
        return;
      }
      const body = SetLogBodySchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      if ('plan_exercise_id' in body.data) {
        const resolved = await resolvePlanExercise(
          deps.db,
          body.data.plan_exercise_id,
          req.user.id,
        );
        if (resolved === null) {
          res.status(400).json({ error: 'SETS_PLAN_EXERCISE_NOT_PUBLISHED' });
          return;
        }

        if (
          body.data.actual_rir != null &&
          !(await isAccessoryExercise(deps.db, resolved.exerciseId))
        ) {
          res.status(400).json({ error: 'SETS_RIR_ACCESSORY_ONLY' });
          return;
        }
        let result;
        try {
          result = await upsertSetLog(
            deps.db,
            req.user.id,
            {
              plan_id: resolved.planId,
              plan_day_id: resolved.planDayId,
              plan_exercise_id: body.data.plan_exercise_id,
              exercise_id: resolved.exerciseId,
              logged_date: body.data.logged_date ?? trainingDay(new Date(), resolved.timezone),
              update_logged_date: body.data.logged_date !== undefined,
              set_index: body.data.set_index,
              is_warmup: body.data.is_warmup,
              weight_kg: body.data.weight_kg,
              reps: body.data.reps,
              rpe: body.data.rpe,
              ...(body.data.actual_rir !== undefined ? { actual_rir: body.data.actual_rir } : {}),
              completed: body.data.completed,
              failed: body.data.failed,
            },
            deps.completionEnabled,
            deps.silentCompletionLeavesOpen,
            supportsWarmup(req.get('X-MeetPR-Caps')),
          );
        } catch (error: unknown) {
          if (error instanceof SetLogValidationError) {
            res.status(error.status).json({ error: error.code });
            return;
          }
          if (error instanceof PlanDayRestError) {
            res.status(409).json({ error: 'PLAN_DAY_NOT_ACTIVE' });
            return;
          }
          throw error;
        }
        try {
          await recordSetLogActivity(deps.db, req.user.id, result.id, new Date(), {
            enabled: deps.pushEnabled === true,
            logger: req.log,
            oneRmAutoUpdate: deps.oneRmAutoUpdate === true,
          });
        } catch (error: unknown) {
          req.log.warn(
            { err: error, studentId: req.user.id, setLogId: result.id },
            'activity_ledger_hook_failed',
          );
        }
        res.status(201).json(result);
        return;
      }

      if (
        body.data.plan_day_id !== undefined &&
        !(await canLogPlanDay(deps.db, body.data.plan_day_id, req.user.id))
      ) {
        res.status(400).json({ error: 'SETS_PLAN_DAY_NOT_PUBLISHED' });
        return;
      }

      const known = await exerciseExists(deps.db, body.data.exercise_id);
      if (!known) {
        res.status(400).json({ error: 'SETS_EXERCISE_NOT_FOUND' });
        return;
      }

      if (
        body.data.actual_rir != null &&
        !(await isAccessoryExercise(deps.db, body.data.exercise_id))
      ) {
        res.status(400).json({ error: 'SETS_RIR_ACCESSORY_ONLY' });
        return;
      }
      let result;
      try {
        result = await upsertAdhocSetLog(
          deps.db,
          req.user.id,
          {
            exercise_id: body.data.exercise_id,
            plan_day_id: body.data.plan_day_id ?? null,
            logged_date: body.data.logged_date,
            set_index: body.data.set_index,
            weight_kg: body.data.weight_kg,
            reps: body.data.reps,
            rpe: body.data.rpe,
            ...(body.data.actual_rir !== undefined ? { actual_rir: body.data.actual_rir } : {}),
            completed: body.data.completed,
            failed: body.data.failed,
          },
          deps.completionEnabled,
          deps.silentCompletionLeavesOpen,
          supportsWarmup(req.get('X-MeetPR-Caps')),
        );
      } catch (error: unknown) {
        if (error instanceof PlanDayRestError) {
          res.status(409).json({ error: 'PLAN_DAY_NOT_ACTIVE' });
          return;
        }
        if (error instanceof AdhocDayConflictError) {
          res.status(409).json({ error: 'SETS_ADHOC_DAY_CONFLICT' });
          return;
        }
        throw error;
      }
      try {
        await recordSetLogActivity(deps.db, req.user.id, result.id, new Date(), {
          enabled: deps.pushEnabled === true,
          logger: req.log,
          oneRmAutoUpdate: deps.oneRmAutoUpdate === true,
        });
      } catch (error: unknown) {
        req.log.warn(
          { err: error, studentId: req.user.id, setLogId: result.id },
          'activity_ledger_hook_failed',
        );
      }
      res.status(201).json(result);
    }),
  );

  router.delete(
    '/:id',
    requireRole('coached_student', 'self_train_student'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = StudentIdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const video = UuidSchema.optional().safeParse(req.query.videoId);
      if (!video.success) {
        res.status(400).json(validationEnvelope(video.error));
        return;
      }
      const error = await deleteStudentAddedSetLog(
        deps.db,
        req.user.id,
        params.data.id,
        video.data,
        deps.oneRmAutoUpdate,
      );
      if (error !== null) {
        res.status(error === 'SET_NOT_FOUND' ? 404 : 409).json({ error });
        return;
      }
      await reconcileOneRmAfter(
        deps.db,
        { autoUpdate: deps.oneRmAutoUpdate === true, pushEnabled: deps.pushEnabled === true },
        req,
        req.user.id,
      );
      res.status(204).send();
    }),
  );

  return router;
}

export function studentSetsRouter(deps: SetsRouterDeps): ExpressRouter {
  const router = Router();
  router.get(
    '/:id/plan-days/:planDayId/weight-suggestions',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = z.object({ id: UuidSchema, planDayId: UuidSchema }).safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (
        !uuidEquals(req.user.id, params.data.id) &&
        !(
          req.user.role === 'coach' && (await hasAcceptedBond(deps.db, req.user.id, params.data.id))
        )
      ) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }
      const suggestions = await fetchWeightSuggestions(
        deps.db,
        params.data.id,
        params.data.planDayId,
      );
      if (suggestions === null) {
        res.status(404).json({ error: 'PLAN_DAY_NOT_FOUND' });
        return;
      }
      res.status(200).json({ suggestions });
    }),
  );

  router.get(
    '/:id/sets',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = StudentIdParamSchema.safeParse(req.params);
      const query = SetLogQuerySchema.safeParse(req.query);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!query.success) {
        res.status(400).json(validationEnvelope(query.error));
        return;
      }

      if (uuidEquals(req.user.id, params.data.id)) {
        const logs = await fetchOwnSetLogs(
          deps.db,
          req.user.id,
          query.data.from,
          query.data.to,
          query.data.scope,
          req.user.role,
        );
        res.status(200).json({
          logs: logs.map((log) => serializeSetLogWeight(log, req.headers['x-meetpr-caps'])),
        });
        return;
      }

      if (req.user.role !== 'coach') {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }

      const logs = await fetchCoachSetLogs(
        deps.db,
        req.user.id,
        params.data.id,
        query.data.from,
        query.data.to,
        query.data.scope,
      );
      res.status(200).json({
        logs: logs.map((log) => serializeSetLogWeight(log, req.headers['x-meetpr-caps'])),
      });
    }),
  );

  return router;
}
