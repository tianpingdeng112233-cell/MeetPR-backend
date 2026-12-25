import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';
import { requireRole } from '../../middleware/auth';
import { visibleExercisesForCoach } from '../exercises';
import { route } from '../http';
import { hasReferences, supportsReferences } from './target-compatibility';
import {
  restoreOmittedTempos,
  IdParamSchema,
  PlanTemplateBodySchema,
  ReplacePlanTemplateBodySchema,
  type PlanTemplateContent,
} from './schemas';

const detailColumns = ['id', 'name', 'weeks_count', 'content', 'created_at', 'updated_at'] as const;

function coachRoute(handler: (req: Request, res: Response, coachId: string) => Promise<void>) {
  return route(async (req, res) => {
    if (!req.user) {
      res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      return;
    }
    await handler(req, res, req.user.id);
  });
}

function templateExercises(content: PlanTemplateContent) {
  return content.weeks.flatMap((week) => week.days.flatMap((day) => day.exercises));
}

async function validExercises(db: Kysely<Database>, coachId: string, content: PlanTemplateContent) {
  const ids = new Set(templateExercises(content).map((row) => row.exercise_id.toLowerCase()));
  return (await visibleExercisesForCoach(db, [...ids], coachId)).size === ids.size;
}

function templateResponse(req: Request, row: { content: PlanTemplateContent }) {
  if (supportsReferences(req)) return row;
  const content = structuredClone(row.content);
  for (const week of content.weeks)
    for (const day of week.days)
      for (const exercise of day.exercises) {
        delete exercise.row_key;
        for (const set of exercise.sets) {
          delete set.ref_row_key;
          delete set.ref_set_number;
          delete set.pct_lift;
        }
      }
  return { ...row, content };
}

function matchesVersion(expected: string, previous: number) {
  // Date.parse truncates fractional seconds beyond the wire token's millisecond precision.
  return Date.parse(expected) === previous && !/\.\d{3}0*[1-9]/.test(expected);
}

function templateValues(name: string, content: PlanTemplateContent) {
  // Assign keys only after checking the original request for ambiguous omissions.
  const rows = templateExercises(content);
  const used = new Set(rows.map((row) => row.row_key));
  for (const row of rows) {
    if (!row.tempo || row.row_key) continue;
    let key = randomUUID();
    while (used.has(key)) key = randomUUID();
    row.row_key = key;
    used.add(key);
  }
  return { name, weeks_count: content.weeks.length, content: JSON.stringify(content) };
}

export function planTemplatesRouter(db: Kysely<Database>) {
  const router = Router();
  router.use(requireRole('coach'));
  router.use((_req, res, next) => {
    res.vary('X-MeetPR-Targets');
    next();
  });
  router.param('id', (req, res, next) => {
    if (!IdParamSchema.safeParse(req.params).success) {
      res.status(404).json({ error: 'template_not_found' });
      return;
    }
    next();
  });

  router.get(
    '/',
    coachRoute(async (_req, res, coachId) => {
      const rows = await db
        .selectFrom('plan_templates')
        .select(['id', 'name', 'weeks_count', 'content', 'updated_at'])
        .where('coach_id', '=', coachId)
        .orderBy('updated_at', 'desc')
        .orderBy('id')
        .execute();
      res.json(
        rows.map(({ content, ...summary }) => ({
          ...summary,
          training_days: content.weeks.map(({ days }) => {
            const flags = Array<boolean>(7).fill(false);
            for (const day of days) flags[day.day_of_week - 1] = day.exercises.length > 0;
            return flags;
          }),
        })),
      );
    }),
  );

  router.post(
    '/',
    coachRoute(async (req, res, coachId) => {
      const parsed = PlanTemplateBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({ error: 'VALIDATION_ERROR' });
        return;
      }
      const { name, content } = parsed.data;
      if (!(await validExercises(db, coachId, content))) {
        res.status(422).json({ error: 'invalid_exercise' });
        return;
      }
      const created = await db.transaction().execute(async (trx) => {
        // Serialize admissions even when the coach has no templates to lock yet.
        await trx
          .selectFrom('users')
          .select('id')
          .where('id', '=', coachId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const { count } = await trx
          .selectFrom('plan_templates')
          .select((eb) => eb.fn.countAll().as('count'))
          .where('coach_id', '=', coachId)
          .executeTakeFirstOrThrow();
        if (Number(count) >= 200) return;
        return trx
          .insertInto('plan_templates')
          .values({ coach_id: coachId, ...templateValues(name, content) })
          .returning(detailColumns)
          .executeTakeFirstOrThrow();
      });
      if (!created) {
        res.status(409).json({ error: 'template_limit' });
        return;
      }
      res.status(201).json(templateResponse(req, created));
    }),
  );

  router.get(
    '/:id',
    coachRoute(async (req, res, coachId) => {
      const row = await db
        .selectFrom('plan_templates')
        .select(detailColumns)
        .where('coach_id', '=', coachId)
        .where('id', '=', String(req.params.id))
        .executeTakeFirst();
      if (!row) {
        res.status(404).json({ error: 'template_not_found' });
        return;
      }
      res.json(templateResponse(req, row));
    }),
  );
  router.put(
    '/:id',
    coachRoute(async (req, res, coachId) => {
      const id = String(req.params.id);
      const result = await db.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('plan_templates')
          .select(['updated_at', 'content'])
          .where('coach_id', '=', coachId)
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!current) return { status: 404, body: { error: 'template_not_found' } };

        if (!supportsReferences(req) && hasReferences(current.content))
          return { status: 409, body: { error: 'PLAN_TARGETS_REQUIRE_UPDATE' } };
        const parsed = ReplacePlanTemplateBodySchema.safeParse(req.body);
        if (!parsed.success) return { status: 422, body: { error: 'VALIDATION_ERROR' } };
        const { name, content, expected_updated_at } = parsed.data;
        if (!restoreOmittedTempos(templateExercises(current.content), templateExercises(content)))
          return { status: 409, body: { error: 'PLAN_TEMPO_REQUIRES_UPDATE' } };
        const previous = current.updated_at.getTime();
        if (expected_updated_at !== undefined && !matchesVersion(expected_updated_at, previous))
          return { status: 409, body: { error: 'template_conflict' } };
        if (!(await validExercises(trx, coachId, content)))
          return { status: 422, body: { error: 'invalid_exercise' } };

        // JSON timestamps have millisecond precision; every accepted save needs a distinct token.
        const updated_at = new Date(Math.max(Date.now(), previous + 1));
        const row = await trx
          .updateTable('plan_templates')
          .set({ ...templateValues(name, content), updated_at })
          .where('coach_id', '=', coachId)
          .where('id', '=', id)
          .returning(detailColumns)
          .executeTakeFirstOrThrow();
        return { status: 200, body: templateResponse(req, row) };
      });
      res.status(result.status).json(result.body);
    }),
  );

  router.delete(
    '/:id',
    coachRoute(async (req, res, coachId) => {
      const id = String(req.params.id);
      const deleted = await db.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('plan_templates')
          .select('content')
          .where('coach_id', '=', coachId)
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!current) return false;
        if (!supportsReferences(req) && hasReferences(current.content)) return 'protected';
        await trx
          .deleteFrom('plan_templates')
          .where('id', '=', id)
          .where('coach_id', '=', coachId)
          .execute();
        return true;
      });
      if (deleted === 'protected') {
        res.status(409).json({ error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
        return;
      }
      if (!deleted) {
        res.status(404).json({ error: 'template_not_found' });
        return;
      }
      res.status(204).end();
    }),
  );
  return router;
}
