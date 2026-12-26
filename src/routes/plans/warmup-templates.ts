import { Router, type Request, type Response } from 'express';
import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../../db/types';
import { exerciseNames, liveTemplates, templateDetails, warmupUsage } from '../../handlers/warmups';
import { requireRole } from '../../middleware/auth';
import { route } from '../http';
import {
  CreateWarmupTemplate,
  IdParamSchema,
  ReplaceWarmupTemplate,
  type WarmupTemplateInput,
} from './schemas';

type Db = Kysely<Database>;
const missing = { status: 404, body: { error: 'warmup_template_not_found' } };
const limit = { status: 409, body: { error: 'warmup_template_limit' } };
const invalid = { status: 422, body: { error: 'VALIDATION_ERROR' } };
const invalidExercise = { status: 422, body: { error: 'invalid_exercise' } };

async function values(db: Db, coachId: string, data: WarmupTemplateInput) {
  const names = await exerciseNames(db, coachId, [data]);
  const items = [];
  for (const item of data.content.items) {
    if (item.kind === 'heading') items.push(item);
    else {
      const name = names.get(item.exercise_id);
      if (!name) return;
      items.push({ ...item, ...name });
    }
  }
  return { name: data.name, families: data.families, content: JSON.stringify({ items }) };
}

async function atLimit(db: Db, coachId: string) {
  const { count } = await db
    .selectFrom('warmup_templates')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('coach_id', '=', coachId)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(count) >= 100;
}

function nextVersion(previous: Date) {
  return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

// Serialize create and restore admissions, including the first template.
async function lockCoach(trx: Transaction<Database>, coachId: string) {
  await trx
    .selectFrom('users')
    .select('id')
    .where('id', '=', coachId)
    .forUpdate()
    .executeTakeFirstOrThrow();
}

function coachRoute(handler: (req: Request, res: Response, coachId: string) => Promise<void>) {
  return route(async (req, res) => {
    if (!req.user) {
      res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      return;
    }
    await handler(req, res, req.user.id);
  });
}

export function warmupTemplatesRouter(db: Db) {
  const router = Router();
  router.use(requireRole('coach'));
  router.param('id', (req, res, next) => {
    if (!IdParamSchema.safeParse(req.params).success) {
      res.status(404).json(missing.body);
      return;
    }
    next();
  });

  router.get(
    '/:id/usage',
    coachRoute(async (req, res, coachId) => {
      const days = await warmupUsage(db, coachId, String(req.params.id));
      if (days === undefined) res.status(404).json(missing.body);
      else res.json({ days });
    }),
  );

  router.get(
    '/',
    coachRoute(async (_req, res, coachId) => {
      res.json(await liveTemplates(db, coachId));
    }),
  );

  router.post(
    '/',
    coachRoute(async (req, res, coachId) => {
      const parsed = CreateWarmupTemplate.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json(invalid.body);
        return;
      }
      const { id } = parsed.data;
      const result = await db.transaction().execute(async (trx) => {
        await lockCoach(trx, coachId);
        if (id) {
          const existing = await trx
            .selectFrom('warmup_templates')
            .selectAll()
            .where('id', '=', id)
            .executeTakeFirst();
          if (existing)
            return existing.coach_id === coachId
              ? { status: 200, body: (await templateDetails(trx, coachId, [existing]))[0] }
              : missing;
        }
        const data = await values(trx, coachId, parsed.data);
        if (!data) return invalidExercise;
        if (await atLimit(trx, coachId)) return limit;
        const row = await trx
          .insertInto('warmup_templates')
          .values({ ...data, coach_id: coachId, ...(id && { id }) })
          .onConflict((oc) => oc.column('id').doNothing())
          .returningAll()
          .executeTakeFirst();
        if (row?.coach_id !== coachId) return missing;
        return { status: 201, body: (await templateDetails(trx, coachId, [row]))[0] };
      });
      res.status(result.status).json(result.body);
    }),
  );

  router.put(
    '/:id',
    coachRoute(async (req, res, coachId) => {
      const result = await db.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('warmup_templates')
          .selectAll()
          .where('id', '=', String(req.params.id))
          .where('coach_id', '=', coachId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst();
        if (!current) return missing;
        const parsed = ReplaceWarmupTemplate.safeParse(req.body);
        if (!parsed.success) return invalid;
        const expected = parsed.data.expected_updated_at;
        if (
          Date.parse(expected) !== current.updated_at.getTime() ||
          /\.\d{3}0*[1-9]/.test(expected)
        ) {
          return {
            status: 409,
            body: {
              error: 'warmup_template_conflict',
              current: (await templateDetails(trx, coachId, [current]))[0],
            },
          };
        }
        const data = await values(trx, coachId, parsed.data);
        if (!data) return invalidExercise;
        const row = await trx
          .updateTable('warmup_templates')
          .set({ ...data, updated_at: nextVersion(current.updated_at) })
          .where('id', '=', current.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return { status: 200, body: (await templateDetails(trx, coachId, [row]))[0] };
      });
      res.status(result.status).json(result.body);
    }),
  );

  for (const restore of [false, true]) {
    const handler = coachRoute(async (req, res, coachId) => {
      const result = await db.transaction().execute(async (trx) => {
        if (restore) await lockCoach(trx, coachId);
        let row = await trx
          .selectFrom('warmup_templates')
          .selectAll()
          .where('id', '=', String(req.params.id))
          .where('coach_id', '=', coachId)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return missing;
        if (restore === (row.deleted_at !== null)) {
          if (restore && (await atLimit(trx, coachId))) return limit;
          const updated_at = nextVersion(row.updated_at);
          row = await trx
            .updateTable('warmup_templates')
            .set({ deleted_at: restore ? null : updated_at, updated_at })
            .where('id', '=', row.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }
        return restore
          ? { status: 200, body: (await templateDetails(trx, coachId, [row]))[0] }
          : { status: 204, body: undefined };
      });
      res.status(result.status).json(result.body);
    });
    if (restore) router.post('/:id/restore', handler);
    else router.delete('/:id', handler);
  }
  return router;
}
