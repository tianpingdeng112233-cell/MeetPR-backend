import { Router } from 'express';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/types';
import { coachRosterStats } from '../handlers/coach-roster-stats';
import { updateCoachRpe } from '../handlers/coach-rpe';
import {
  listCoachStudents,
  renameCoachStudent,
  setCoachStudentServiceTerm,
  unbindCoachStudent,
} from '../handlers/coach-students';
import type { Logger } from '../logger';
import { tryEnqueuePushOutbox } from '../services/push-outbox';
import { requireRole } from '../middleware/auth';
import { notImplemented } from '../utils/notImplemented';
import { route, validationEnvelope } from './http';
import { ServiceUntilSchema } from './service-term-schema';

interface CoachRouterDeps {
  db: Kysely<Database>;
  logger: Logger;
  pushEnabled?: boolean;
}

const StudentIdParamsSchema = z.object({ id: z.string().uuid() });
const SetLogIdParamsSchema = z.object({ id: z.string().uuid() });
const ServiceTermBodySchema = z.object({ service_until: ServiceUntilSchema }).strict();
const RenameStudentBodySchema = z
  .object({
    alias: z.string().trim().max(100).nullable().optional(),
    display_name: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine((body) => body.alias !== undefined || body.display_name !== undefined, {
    message: 'alias or display_name is required',
  });
const CoachRpeBodySchema = z
  .object({
    coach_rpe: z.number().min(0).max(10).multipleOf(0.5).nullable(),
  })
  .strict();

export function coachRouter(deps: CoachRouterDeps): Router {
  const router = Router();

  router.get('/dashboard', (_req, res) => {
    notImplemented(res, 'GET /coach/dashboard');
  });

  router.get(
    '/tempo-phases',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      // Only plans have an update timestamp. Break ties within a plan by
      // prescription order, keeping unnamed rows out before choosing a winner.
      const count = sql<number>`jsonb_array_length(pe.tempo)`;
      const latest = deps.db
        .selectFrom('plans as p')
        .innerJoin('plan_days as d', 'd.plan_id', 'p.id')
        .innerJoin('plan_exercises as pe', 'pe.plan_day_id', 'd.id')
        .where('p.coach_id', '=', req.user.id)
        .where('p.imported_history', '=', false)
        .where('pe.tempo', 'is not', null)
        .where(
          sql<boolean>`coalesce(pe.tempo -> 0 ->> 'phase', pe.tempo -> 1 ->> 'phase',
          pe.tempo -> 2 ->> 'phase', pe.tempo -> 3 ->> 'phase', pe.tempo -> 4 ->> 'phase') is not null`,
        )
        .select(['pe.exercise_id', 'pe.tempo', 'p.updated_at', count.as('count')])
        .distinctOn(['pe.exercise_id', count])
        .orderBy('pe.exercise_id')
        .orderBy(count)
        .orderBy('p.updated_at', 'desc')
        .orderBy('d.week_number', 'desc')
        .orderBy('d.day_of_week', 'desc')
        .orderBy('pe.sort_order', 'desc')
        .orderBy('pe.id')
        .as('latest');
      const rows = await deps.db
        .selectFrom(latest)
        .selectAll()
        .orderBy('updated_at', 'desc')
        .orderBy('exercise_id')
        .orderBy('count')
        .limit(200)
        .execute();
      res.json({
        items: rows.map(({ exercise_id, count, tempo }) => ({
          exercise_id,
          count,
          phases: tempo?.map((item) => item.phase),
        })),
      });
    }),
  );

  router.get(
    '/roster-stats',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const raw = req.query.months ?? '6';
      const months = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(months) || months < 1 || months > 12) {
        res.status(400).json({ error: 'invalid_months' });
        return;
      }
      res.json(await coachRosterStats(deps.db, req.user.id, months));
    }),
  );

  router.get(
    '/students',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const students = await listCoachStudents(
        deps.db,
        req.user.id,
        req.query.include_ended === '1',
      );
      res.status(200).json({ students });
    }),
  );

  router.put(
    '/students/:id/service-term',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = StudentIdParamsSchema.safeParse(req.params);
      const body = ServiceTermBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }
      const result = await setCoachStudentServiceTerm(
        deps.db,
        req.user.id,
        params.data.id,
        body.data.service_until,
      );
      if (!result) {
        res.status(404).json({ error: 'COACH_STUDENT_NOT_FOUND' });
        return;
      }
      res.status(200).json(result);
    }),
  );

  router.post(
    '/students/:id/unbind',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = StudentIdParamsSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const ended = await unbindCoachStudent(deps.db, req.user.id, params.data.id);
      if (!ended) {
        res.status(404).json({ error: 'COACH_STUDENT_NOT_FOUND' });
        return;
      }
      if (deps.pushEnabled) {
        const coachId = req.user.id;
        await tryEnqueuePushOutbox(deps.db, deps.logger, 'bind_ended', async () => {
          const coach = await deps.db
            .selectFrom('coach_profiles')
            .select('display_name')
            .where('user_id', '=', coachId)
            .executeTakeFirst();
          return {
            aggregateId: ended.id,
            recipientId: ended.student_id,
            payload: {
              coach_name: coach?.display_name ?? null,
              student_id: ended.student_id,
              request_id: ended.id,
            },
          };
        });
      }
      res.status(200).json({});
    }),
  );

  router.patch(
    '/set-logs/:id/coach-rpe',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = SetLogIdParamsSchema.safeParse(req.params);
      const body = CoachRpeBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const result = await updateCoachRpe(
        deps.db,
        req.user.id,
        params.data.id,
        body.data.coach_rpe,
      );
      if (!result) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }

      deps.logger.info(
        {
          set_log_id: result.set_log_id,
          coach_id: req.user.id,
          before: result.before,
          after: result.after,
        },
        'coach_rpe_updated',
      );
      res.status(200).json({
        set_log_id: result.set_log_id,
        coach_rpe: result.after,
      });
    }),
  );

  router.patch(
    '/students/:id',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = StudentIdParamsSchema.safeParse(req.params);
      const body = RenameStudentBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const student = await renameCoachStudent(
        deps.db,
        req.user.id,
        params.data.id,
        body.data.alias !== undefined ? body.data.alias : (body.data.display_name ?? null),
      );
      if (!student) {
        res.status(404).json({ error: 'COACH_STUDENT_NOT_FOUND' });
        return;
      }

      res.status(200).json(student);
    }),
  );

  return router;
}
