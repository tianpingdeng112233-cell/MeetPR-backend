import { supportsTargets } from './plans/target-compatibility';
import { toPlan } from './plans/serialization';
import { draftAccess, insertPlan } from './plans/drafts';
import { deleteOwnedPlan, parsedJson, writeBatchDays } from './plans';
import type { Request, Response, RequestHandler, Router } from 'express';
import { sql, type Kysely, type Transaction, type Selectable } from 'kysely';
import { z } from 'zod';
import { hasAcceptedBond } from '../db/bonds';
import type { Database, PlanImportItemsTable } from '../db/types';
import { endDateForWeeks } from '../handlers/plan-dates';
import { withCoachImportLock } from '../services/plan-import/runs';
import { requirePlan } from '../services/coach-entitlements';
import { isoWeekday, localCalendarDate, normalizeDateOnly } from '../utils/date';
import { lockVisibleMainLiftFlags } from './exercises';
import {
  CalendarDateSchema,
  ImportContentSchema,
  NameSchema,
  ImportReviewSchema,
} from './plans/schemas';

const label = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= 60);
const id = z.string().uuid();
const assignment = z.object({ student_label: label, trainee_id: id }).strict();
const itemBody = z
  .object({
    client_key: id,
    student_label: label,
    trainee_id: id.nullish(),
    name: NameSchema,
    start_date: CalendarDateSchema,
    plan_weeks: z.number().int().min(1).max(12),
    date_estimated: z.boolean(),
    content_hash: z.string().max(64),
    content: ImportContentSchema,
    review: ImportReviewSchema,
  })
  .strict();
type Item = Selectable<PlanImportItemsTable>;
type Tx = Transaction<Database>;
type Content = z.infer<typeof ImportContentSchema>;
export class ImportItemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
function invalid(): never {
  throw new ImportItemError(400, 'VALIDATION_ERROR');
}
function missing(): never {
  throw new ImportItemError(404, 'IMPORT_ITEM_NOT_FOUND');
}

function metadata(db: Kysely<Database>, coachId: string) {
  return db
    .selectFrom('plan_import_items as i')
    .leftJoin('plans as p', 'p.id', 'i.plan_id')
    .where('i.coach_id', '=', coachId)
    .select([
      'i.id',
      'i.client_key',
      'i.student_label',
      'i.trainee_id',
      'i.plan_id',
      'i.name',
      'i.start_date',
      'i.plan_weeks',
      'i.date_estimated',
      'i.content_hash',
      'i.created_at',
      'i.assigned_at',
      'p.imported_history',
    ]);
}
function present(
  row: Omit<Item, 'content' | 'review' | 'coach_id'> & { imported_history: boolean | null },
) {
  const { imported_history, ...fields } = row;
  const start_date = normalizeDateOnly(row.start_date);
  return {
    ...fields,
    start_date,
    ended:
      imported_history ??
      endDateForWeeks(start_date, row.plan_weeks) < localCalendarDate(new Date(), 'Asia/Shanghai'),
  };
}
function collectExerciseIds(
  ids: Set<string>,
  content: Content,
  weeks: number,
  restDaysEnabled: boolean,
) {
  const days = content.upsert_days;
  if (!restDaysEnabled && days.some((day) => day.is_rest !== undefined))
    throw new ImportItemError(409, 'REST_DAYS_DISABLED');
  const keys = new Set<string>();
  for (const day of days) {
    if (day.week_number > weeks) invalid();
    for (const exercise of day.exercises) {
      if (exercise.row_key) {
        if (keys.has(exercise.row_key)) invalid();
        keys.add(exercise.row_key);
      }
      ids.add(exercise.exercise_id);
    }
  }
}

async function lockExercises(tx: Tx, coachId: string, ids: Set<string>) {
  const flags = await lockVisibleMainLiftFlags(tx, [...ids], coachId);
  if (flags.size !== ids.size) throw new ImportItemError(422, 'invalid_exercise');
  return flags;
}

// Preserve 403 precedence without taking a student lock before the catalog.
// This read is advisory. Only draftAccess under lock authorizes the write.
async function precheckBond(tx: Tx, coachId: string, traineeId: string) {
  if (!(await hasAcceptedBond(tx, coachId, traineeId)))
    throw new ImportItemError(403, 'AUTHORIZATION_FORBIDDEN');
}

async function destination(tx: Tx, coachId: string, traineeId: string, legacyTargets: boolean) {
  if (await draftAccess(tx, coachId, traineeId))
    throw new ImportItemError(403, 'AUTHORIZATION_FORBIDDEN');
  const student = await tx
    .selectFrom('users')
    .select('timezone')
    .where('id', '=', traineeId)
    .executeTakeFirstOrThrow();
  return {
    coachId,
    traineeId,
    legacyTargets,
    today: localCalendarDate(new Date(), student.timezone),
  };
}

async function materialize(
  tx: Tx,
  { coachId, traineeId, legacyTargets, today }: Awaited<ReturnType<typeof destination>>,
  item: Pick<Item, 'id' | 'name' | 'start_date' | 'plan_weeks' | 'date_estimated'>,
  content: Content,
  review: z.infer<typeof itemBody>['review'],
  flags: Map<string, boolean>,
) {
  const start_date = normalizeDateOnly(item.start_date);
  const imported_history = endDateForWeeks(start_date, item.plan_weeks) < today;
  const plan = await insertPlan(
    tx,
    coachId,
    {
      trainee_id: traineeId,
      name: item.name,
      start_date,
      plan_weeks: item.plan_weeks,
      anchor_weekday: isoWeekday(start_date),
      source: 'coach',
    },
    undefined,
    { imported_history, date_estimated: item.date_estimated },
  );
  await writeBatchDays(tx, plan, content.upsert_days, flags, new Map(), { legacyTargets });
  if (!imported_history && review) {
    await tx
      .insertInto('plan_pending_revisions')
      .values({
        plan_id: plan.id,
        coach_id: coachId,
        ...review,
        // The editor discards a snapshot tied with the plan. Add the tick in
        // PostgreSQL before either timestamp loses sub-millisecond precision.
        saved_at: tx
          .selectFrom('plans')
          .select(sql<Date>`updated_at + interval '1 millisecond'`.as('saved_at'))
          .where('id', '=', plan.id),
        content: JSON.stringify(review.content),
      })
      .execute();
  }
  await tx
    .updateTable('plan_import_items')
    .set({
      trainee_id: traineeId,
      plan_id: plan.id,
      assigned_at: new Date(),
      content: null,
      review: null,
    })
    .where('id', '=', item.id)
    .executeTakeFirstOrThrow();
  return plan;
}

interface ImportOptions {
  legacyTargets: boolean;
  restDaysEnabled: boolean;
}

async function save(
  tx: Tx,
  coachId: string,
  body: z.infer<typeof itemBody>,
  { legacyTargets, restDaysEnabled }: ImportOptions,
) {
  const { trainee_id, content, review, ...fields } = body;
  const byKey = () =>
    metadata(tx, coachId).where('i.client_key', '=', body.client_key).executeTakeFirst();
  const previous = await byKey();
  if (previous) return { status: 200, item: present(previous) };
  if (!trainee_id) {
    const count = await tx
      .selectFrom('plan_import_items')
      .where('coach_id', '=', coachId)
      .where('trainee_id', 'is', null)
      .select((eb) => eb.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    if (Number(count.n) >= 500) throw new ImportItemError(409, 'IMPORT_ITEM_LIMIT');
  }
  try {
    endDateForWeeks(body.start_date, body.plan_weeks);
  } catch {
    invalid();
  }
  if (trainee_id) await precheckBond(tx, coachId, trainee_id);
  const ids = new Set<string>();
  collectExerciseIds(ids, content, body.plan_weeks, restDaysEnabled);
  const flags = await lockExercises(tx, coachId, ids);
  // Match days/batch: catalog, student (including bond recheck), then plan.
  const target = trainee_id ? await destination(tx, coachId, trainee_id, legacyTargets) : null;
  const inserted = await tx
    .insertInto('plan_import_items')
    .values({
      ...fields,
      coach_id: coachId,
      content: JSON.stringify(content),
      review: review ? JSON.stringify(review) : null,
    })
    .onConflict((oc) => oc.columns(['coach_id', 'client_key']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted && target)
    await materialize(tx, target, { ...fields, id: inserted.id }, content, review, flags);
  const row = await byKey();
  if (!row) missing();
  return { status: inserted ? 201 : 200, item: present(row) };
}

async function assign(
  tx: Tx,
  coachId: string,
  { student_label, trainee_id }: z.infer<typeof assignment>,
  { legacyTargets, restDaysEnabled }: ImportOptions,
) {
  await precheckBond(tx, coachId, trainee_id);
  // The coach lock keeps unassigned items stable across both passes.
  // Do not lock item rows before the catalog and the student.
  const pending = tx
    .selectFrom('plan_import_items')
    .where('coach_id', '=', coachId)
    .where('student_label', '=', student_label)
    .where('trainee_id', 'is', null)
    .where('plan_id', 'is', null);
  const selected = await pending.select('id').orderBy('created_at', 'desc').orderBy('id').execute();
  // Only retain the ID set across up to 500 two-MB payloads.
  const ids = new Set<string>();
  for (const key of selected) {
    const row = await tx
      .selectFrom('plan_import_items')
      .select(['content', 'plan_weeks'])
      .where('id', '=', key.id)
      .executeTakeFirstOrThrow();
    const content = ImportContentSchema.safeParse(parsedJson(row.content));
    if (!content.success) invalid();
    collectExerciseIds(ids, content.data, row.plan_weeks, restDaysEnabled);
  }
  // Take every catalog lock before locking the student and rechecking the bond.
  const flags = await lockExercises(tx, coachId, ids);
  const target = await destination(tx, coachId, trainee_id, legacyTargets);
  const plans = [];
  const items = [];
  for (const key of selected) {
    // Recheck ownership and both NULLs under lock before creating the plan.
    const row = await pending.selectAll().where('id', '=', key.id).executeTakeFirstOrThrow();
    const content = parsedJson(row.content) as Content;
    const review = ImportReviewSchema.safeParse(parsedJson(row.review));
    if (!review.success) invalid();
    const plan = await materialize(tx, target, row, content, review.data, flags);
    plans.push({ ...toPlan(plan), group: null });
    items.push(
      present(await metadata(tx, coachId).where('i.id', '=', key.id).executeTakeFirstOrThrow()),
    );
  }
  return { items, plans };
}

export function mountImportItems(
  router: Router,
  db: Kysely<Database>,
  enforced: boolean,
  restDaysEnabled: boolean,
  safeRoute: (handler: (req: Request, res: Response) => Promise<void>) => RequestHandler,
) {
  router.post(
    '/assign',
    safeRoute(async (req, res) => {
      if (!req.user) missing();
      await requirePlan(db, enforced, req.user);
      const body = assignment.safeParse(req.body);
      if (!body.success) invalid();
      const coachId = req.user.id;
      res.json(
        await withCoachImportLock(db, coachId, (tx) =>
          assign(tx, coachId, body.data, {
            legacyTargets: !supportsTargets(req),
            restDaysEnabled,
          }),
        ),
      );
    }),
  );
  router.post(
    '/items',
    safeRoute(async (req, res) => {
      if (!req.user) missing();
      await requirePlan(db, enforced, req.user);
      const body = itemBody.safeParse(req.body);
      if (!body.success) invalid();
      const coachId = req.user.id;
      const result = await withCoachImportLock(db, coachId, (tx) =>
        save(tx, coachId, body.data, { legacyTargets: !supportsTargets(req), restDaysEnabled }),
      );
      res.status(result.status).json(result.item);
    }),
  );
  router.get(
    '/items',
    safeRoute(async (req, res) => {
      if (!req.user) missing();
      const rows = await metadata(db, req.user.id)
        .where((eb) =>
          eb.or([
            eb('i.assigned_at', 'is', null),
            eb('i.assigned_at', '>=', new Date(Date.now() - 30 * 86400000)),
          ]),
        )
        .orderBy('i.created_at', 'desc')
        .orderBy('i.id')
        .execute();
      res.json({ items: rows.map(present) });
    }),
  );
  router.get(
    '/items/:id',
    safeRoute(async (req, res) => {
      const key = id.safeParse(req.params.id);
      if (!key.success) invalid();
      if (!req.user) missing();
      const row = await metadata(db, req.user.id)
        .select(['i.content', 'i.review'])
        .where('i.id', '=', key.data)
        .executeTakeFirst();
      if (!row) missing();
      const { content, review, ...fields } = row;
      res.json({ ...present(fields), content: parsedJson(content), review: parsedJson(review) });
    }),
  );
  router.delete(
    '/items/:id',
    safeRoute(async (req, res) => {
      const key = id.safeParse(req.params.id);
      if (!key.success) invalid();
      if (!req.user) missing();
      const coachId = req.user.id;
      await withCoachImportLock(db, coachId, async (tx) => {
        const row = await tx
          .selectFrom('plan_import_items')
          .select('plan_id')
          .where('coach_id', '=', coachId)
          .where('id', '=', key.data)
          .executeTakeFirst();
        if (!row) missing();
        if (row.plan_id === null) {
          await tx
            .deleteFrom('plan_import_items')
            .where('coach_id', '=', coachId)
            .where('id', '=', key.data)
            .execute();
          return;
        }
        const result = await deleteOwnedPlan(tx, row.plan_id, coachId, req);
        if (result.type === 'not-found') missing();
        if (result.type === 'forbidden') throw new ImportItemError(403, 'AUTHORIZATION_FORBIDDEN');
        if (result.type !== 'deleted') throw new ImportItemError(409, 'PLAN_NOT_DELETABLE');
      });
      res.status(204).end();
    }),
  );
}
