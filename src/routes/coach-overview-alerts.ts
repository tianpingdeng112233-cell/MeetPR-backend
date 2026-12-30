import { Router } from 'express';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/types';
import { pendingSkipRequests } from '../handlers/day-skips';
import { oneRmOverview } from '../handlers/one-rm-suggestions';
import { buildOverviewAlerts, type OverviewAlertsInput } from '../domain/overview-alerts';
import { requireRole } from '../middleware/auth';
import { utcDate, utcDateOnly } from '../utils/date';
import { route, validationEnvelope } from './http';

const StudentIdParamsSchema = z.object({ studentId: z.string().uuid() });
const AlertStatesSchema = z.object({
  action: z.enum(['shown', 'dismissed']),
  keys: z
    .array(
      z
        .string()
        .min(1)
        .refine((key) => !key.includes('\0'), 'Key cannot contain NUL')
        // Match PostgreSQL char_length for characters outside the BMP.
        .refine((key) => Array.from(key).length <= 200, 'Key exceeds 200 characters'),
    )
    .min(1)
    .max(200),
});

export function coachOverviewAlertsRouter({
  db,
  failedOnly = false,
}: {
  db: Kysely<Database>;
  failedOnly?: boolean;
}): Router {
  const router = Router();
  router.get(
    '/alert-states',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const cutoff = sql<Date>`now() - interval '90 days'`;
      const states = await db
        .selectFrom('coach_alert_states')
        .select(['alert_key as key', 'shown_at', 'dismissed_at'])
        .where('coach_id', '=', req.user.id)
        .where((eb) => eb.or([eb('shown_at', '>=', cutoff), eb('dismissed_at', '>=', cutoff)]))
        .execute();
      res.json({ states });
    }),
  );

  router.post(
    '/alert-states',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const body = AlertStatesSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }
      const coachId = req.user.id;
      const { action, keys } = body.data;
      const column = action === 'shown' ? 'shown_at' : 'dismissed_at';
      const timestamp = { [column]: sql<Date>`now()` };
      // Update each key once and lock overlapping batches in a consistent order.
      const uniqueKeys = [...new Set(keys)].sort();
      await db
        .insertInto('coach_alert_states')
        .values(uniqueKeys.map((alert_key) => ({ coach_id: coachId, alert_key, ...timestamp })))
        .onConflict((oc) =>
          oc
            .columns(['coach_id', 'alert_key'])
            .doUpdateSet(timestamp)
            .where(`coach_alert_states.${column}`, 'is', null),
        )
        .execute();
      res.status(204).end();
    }),
  );

  router.post(
    '/students/:studentId/plan-viewed',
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
      const bound = await db
        .selectFrom('bind_requests')
        .select('id')
        .where('coach_id', '=', req.user.id)
        .where('student_id', '=', params.data.studentId)
        .where('status', '=', 'accepted')
        .executeTakeFirst();
      if (!bound) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }
      await db
        .insertInto('coach_student_plan_views')
        .values({
          coach_id: req.user.id,
          student_id: params.data.studentId,
          seen_at: sql<Date>`now()`,
        })
        .onConflict((oc) =>
          oc.columns(['coach_id', 'student_id']).doUpdateSet({ seen_at: sql<Date>`now()` }),
        )
        .execute();
      res.status(204).end();
    }),
  );

  router.get(
    '/overview-alerts',
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const now = new Date();
      const coachId = req.user.id;
      const students = await db
        .selectFrom('users as student')
        .innerJoin('bind_requests as br', 'br.student_id', 'student.id')
        .leftJoin('student_onboarding_profiles as profile', 'profile.user_id', 'student.id')
        .select([
          'student.id',
          'student.timezone',
          'profile.squat_1rm_kg',
          'profile.bench_1rm_kg',
          'profile.deadlift_1rm_kg',
        ])
        .distinct()
        .where('br.coach_id', '=', coachId)
        .where('br.status', '=', 'accepted')
        .execute();
      const studentIds = students.map((student) => student.id);
      const [oneRm, skip_requests] = await Promise.all([
        oneRmOverview(db, students, now),
        pendingSkipRequests(db, coachId, studentIds),
      ]);
      const alerts = (input: OverviewAlertsInput) => ({
        ...buildOverviewAlerts(input),
        ...oneRm,
        skip_requests,
      });
      const empty = {
        now,
        students,
        views: [],
        plans: [],
        days: [],
        sets: [],
        logs: [],
        completions: [],
        shifts: [],
      };
      if (students.length === 0) {
        res.json(alerts(empty));
        return;
      }
      const earliestPlanEnd = utcDate(now);
      earliestPlanEnd.setUTCDate(earliestPlanEnd.getUTCDate() - 22);
      const cutoff = utcDateOnly(earliestPlanEnd);
      const [plans, views] = await Promise.all([
        db
          .selectFrom('plans as p')
          // Older published plans may still have training scheduled inside the window.
          // Only inspect their calendar here; load prescriptions and logs after pruning.
          .leftJoin('plan_days as d', (join) =>
            join
              .onRef('d.plan_id', '=', 'p.id')
              .on('p.status', '=', 'published')
              .on('p.end_date', '<', cutoff)
              .on('d.is_rest', '=', false)
              .on('d.is_placeholder', '=', false),
          )
          .leftJoin('plan_day_shifts as s', 's.plan_day_id', 'd.id')
          .select(['p.id', 'p.trainee_id', 'p.name', 'p.status', 'p.start_date', 'p.end_date'])
          .distinct()
          .where('p.coach_id', '=', coachId)
          .where('p.imported_history', '=', false)
          .where('p.trainee_id', 'in', studentIds)
          .where((eb) =>
            eb.or([
              eb('p.end_date', '>=', cutoff),
              eb(
                sql<string>`p.start_date + ((d.week_number - 1) * 7 + d.day_of_week - 1)`,
                '>=',
                cutoff,
              ),
              eb('s.shifted_to_date', '>=', cutoff),
            ]),
          )
          .execute(),
        db
          .selectFrom('coach_student_plan_views')
          .select(['student_id', 'seen_at'])
          .where('coach_id', '=', coachId)
          .where('student_id', 'in', studentIds)
          .execute(),
      ]);
      if (plans.length === 0) {
        res.json(alerts({ ...empty, views }));
        return;
      }
      const planIds = plans.map((plan) => plan.id);
      const days = await db
        .selectFrom('plan_days as d')
        .leftJoin('plan_day_skips as s', 's.plan_day_id', 'd.id')
        .where('d.is_rest', '=', false)
        .where('d.is_placeholder', '=', false)
        .select(['d.id', 'd.plan_id', 'd.week_number', 'd.day_of_week', 's.status as skip_status'])
        .where('d.plan_id', 'in', planIds)
        .execute();
      if (days.length === 0) {
        res.json(alerts({ ...empty, plans, views }));
        return;
      }
      const dayIds = days.map((day) => day.id);
      // Retain old logs as completion evidence: dropping them before the policy
      // runs would turn previously completed prescriptions into missing sets.
      const [sets, logs, completions, shifts] = await Promise.all([
        db
          .selectFrom('plan_sets as ps')
          .innerJoin('plan_exercises as pe', 'pe.id', 'ps.plan_exercise_id')
          .select([
            'ps.plan_exercise_id',
            'pe.plan_day_id',
            'pe.exercise_id',
            'ps.set_number',
            'ps.load_mode',
            'ps.target_rpe',
            'ps.rpe_high',
          ])
          .where('pe.plan_day_id', 'in', dayIds)
          .execute(),
        db
          .selectFrom('set_logs as sl')
          .where('sl.is_warmup', '=', false)
          .innerJoin('plan_exercises as pe', 'pe.id', 'sl.plan_exercise_id')
          .select([
            'sl.student_id',
            'sl.plan_exercise_id',
            'sl.set_index',
            'sl.rpe',
            'sl.coach_rpe',
            'sl.completed',
            'sl.failed',
            'sl.filled_by',
            'sl.logged_date',
            'sl.logged_at',
          ])
          .where('pe.plan_day_id', 'in', dayIds)
          .where('sl.student_id', 'in', studentIds)
          .execute(),
        db
          .selectFrom('plan_day_completions')
          .select(['student_id', 'plan_day_id', 'completed_at', 'actual_completion_date'])
          .where('plan_day_id', 'in', dayIds)
          .where('student_id', 'in', studentIds)
          .execute(),
        db
          .selectFrom('plan_day_shifts')
          .select(['id', 'seq', 'plan_day_id', 'batch_id', 'shifted_to_date', 'created_at'])
          .where('plan_day_id', 'in', dayIds)
          .execute(),
      ]);
      res.json(
        alerts({
          failedOnly,
          now,
          students,
          views,
          plans,
          days,
          sets,
          logs,
          completions,
          shifts: shifts.map((shift) => ({ ...shift, seq: Number(shift.seq) })),
        }),
      );
    }),
  );
  return router;
}
