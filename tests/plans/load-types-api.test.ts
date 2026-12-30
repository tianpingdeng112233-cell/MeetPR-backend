import { invalidTempos } from './tempo-fixtures';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { supertestApp as request } from '../helpers/supertest';
import { describe, expect, it } from 'vitest';

import type { PlanWithChildrenResponse } from '../../src/routes/plans/serialization';
import type { TestContext } from '../helpers/studentActions';
import { auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';

const newFieldDefaults = {
  load_mode: null,
  pct_anchor: null,
  top_set_drop_kg: null,
  target_pct: null,
  target_rpe: null,
  rir_target: null,
  rpe_low: null,
  rpe_high: null,
  weight_low: null,
  weight_high: null,
  target_weight: null,
};

function baseSet(setNumber: number) {
  return {
    set_number: setNumber,
    target_reps: 5,
    target_reps_max: null,
    set_type: 'working',
  };
}

async function migrateDrops(ctx: TestContext) {
  await sql.raw(readFileSync('db/migrations/0109-top-set-drop.sql', 'utf8')).execute(ctx.db);
}

async function makePlanContext(afterQuery?: (query: string) => Promise<void>) {
  const ctx = await makeContext(undefined, afterQuery ? { afterQuery } : {});
  await sql`ALTER TABLE plan_sets ALTER COLUMN target_value TYPE TEXT`.execute(ctx.db);
  await sql`ALTER TABLE plan_sets ALTER COLUMN intensity_mode DROP NOT NULL`.execute(ctx.db);
  await sql`ALTER TABLE plan_sets ALTER COLUMN target_value DROP NOT NULL`.execute(ctx.db);
  await migrateDrops(ctx);
  const plan = await createPublishedPlan(ctx);
  return { ctx, plan };
}

function createSet(ctx: TestContext, planExerciseId: string, body: object) {
  return request(ctx.app)
    .post(`/plans/exercises/${planExerciseId}/sets`)
    .set(auth(ctx.coachToken))
    .send(body);
}

function responseId(response: { body: unknown }): string {
  const id = (response.body as { id?: unknown }).id;
  if (typeof id !== 'string') throw new Error('response body is missing id');
  return id;
}

async function createDraftPlan(ctx: TestContext) {
  return ctx.db
    .insertInto('plans')
    .values({
      coach_id: ids.coach,
      trainee_id: ids.trainee,
      name: 'Intensity batch',
      start_date: '2026-08-10',
      end_date: '2026-08-16',
      plan_weeks: 1,
      source: 'coach',
      source_template_id: null,
      status: 'draft',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

function batchBody(set: object | object[]) {
  return {
    delete_day_ids: [],
    upsert_days: [
      {
        week_number: 1,
        day_of_week: 1,
        sort_order: 0,
        exercises: [
          {
            exercise_id: ids.exercise,
            is_main_lift: true,
            sort_order: 0,
            notes: null,
            sets: Array.isArray(set) ? set : [set],
          },
        ],
      },
    ],
  };
}

function legacyBodyweightFixture(id: string, exerciseId: string, createdAt: string) {
  return {
    id,
    plan_exercise_id: exerciseId,
    ...baseSet(1),
    ...newFieldDefaults,
    intensity_mode: 'rpe',
    target_value: '10.00',
    rest_seconds: null,
    coach_note: '自重 慢下放',
    created_at: createdAt,
  };
}

describe('spec 056 load types API', () => {
  it('clears all new-only fields in the exact legacy bodyweight fixture for both apps', async () => {
    const { ctx, plan } = await makePlanContext();
    const id = await firstSetId(ctx, plan.planExerciseId);
    const createdAt = '2026-10-28T00:00:00.000Z';
    await ctx.db
      .updateTable('plan_sets')
      .set({
        load_mode: 'bodyweight',
        intensity_mode: 'rpe',
        target_value: '10.00',
        pct_anchor: 'top_set',
        target_pct: '75.0',
        target_rpe: '10.0',
        rir_target: 2,
        rpe_low: '8.0',
        rpe_high: '9.0',
        target_weight: '20.00',
        weight_low: '10.00',
        weight_high: '30.00',
        coach_note: '慢下放',
        created_at: new Date(createdAt),
      })
      .where('id', '=', id)
      .execute();
    for (const token of [ctx.traineeToken, ctx.coachToken]) {
      const read = await request(ctx.app).get(`/plans/${plan.planId}`).set(auth(token));
      expect(read.status).toBe(200);
      expect(read.body.days[0].exercises[0].sets[0]).toStrictEqual(
        legacyBodyweightFixture(id, plan.planExerciseId, createdAt),
      );
    }
  });

  it('round-trips a new bodyweight write as the complete legacy fixture', async () => {
    const { ctx, plan } = await makePlanContext();
    await ctx.db
      .deleteFrom('plan_sets')
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .execute();
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(1),
      load_mode: 'bodyweight',
      coach_note: '慢下放',
    });
    expect(created.status).toBe(201);
    const expected = legacyBodyweightFixture(
      responseId(created),
      plan.planExerciseId,
      created.body.created_at,
    );
    expect(created.body).toStrictEqual(expected);
    const read = await request(ctx.app).get(`/plans/${plan.planId}`).set(auth(ctx.traineeToken));
    expect(read.status).toBe(200);
    expect(read.body.days[0].exercises[0].sets[0]).toStrictEqual(expected);
    expect(
      await ctx.db
        .selectFrom('plan_sets')
        .select(['load_mode', 'intensity_mode', 'target_value', 'coach_note'])
        .where('id', '=', responseId(created))
        .executeTakeFirstOrThrow(),
    ).toStrictEqual({
      load_mode: 'bodyweight',
      intensity_mode: null,
      target_value: null,
      coach_note: '慢下放',
    });
  });

  it.each(['existing', 'new'] as const)(
    'projects bodyweight on read of a %s pending snapshot without changing storage',
    async (source) => {
      const { ctx, plan } = await makePlanContext();
      const id = await firstSetId(ctx, plan.planExerciseId);
      const legacy = legacyBodyweightFixture(id, plan.planExerciseId, '2026-10-28T00:00:00.000Z');
      const stored = {
        ...legacy,
        load_mode: 'bodyweight',
        intensity_mode: null,
        target_value: null,
        pct_anchor: 'top_set',
        target_pct: '75.0',
        target_rpe: '10.0',
        rir_target: 2,
        rpe_low: '8.0',
        rpe_high: '9.0',
        target_weight: '20.00',
        weight_low: '10.00',
        weight_high: '30.00',
        coach_note: '慢下放',
      };
      const freeWeight = { ...stored, load_mode: 'free_weight', coach_note: null };
      const content = {
        weeks: [{ days: [{ exercises: [{ sets: [stored, freeWeight, legacy] }] }] }],
        published_snapshot: {
          days: [{ exercises: [{ sets: [{ ...stored, coach_note: '自重 慢下放' }] }] }],
        },
        metadata: { label: 'bodyweight', arbitrary: [true, null, 3] },
      };
      const revision = { version: 1, content_hash: 'fixture-hash', content };
      if (source === 'existing') {
        await ctx.db
          .insertInto('plan_pending_revisions')
          .values({
            ...revision,
            plan_id: plan.planId,
            coach_id: ids.coach,
            content: JSON.stringify(content),
          })
          .execute();
      } else {
        const saved = await request(ctx.app)
          .put(`/plans/${plan.planId}/pending-revision`)
          .set(auth(ctx.coachToken))
          .send(revision);
        expect(saved.status).toBe(200);
      }
      const read = await request(ctx.app)
        .get(`/plans/${plan.planId}/pending-revision`)
        .set(auth(ctx.coachToken));
      expect(read.status).toBe(200);
      expect(read.body.content).toStrictEqual({
        ...content,
        weeks: [{ days: [{ exercises: [{ sets: [legacy, freeWeight, legacy] }] }] }],
        published_snapshot: { days: [{ exercises: [{ sets: [legacy] }] }] },
      });
      const saved = await ctx.db
        .selectFrom('plan_pending_revisions')
        .select('content')
        .where('plan_id', '=', plan.planId)
        .executeTakeFirstOrThrow();
      expect(
        typeof saved.content === 'string' ? JSON.parse(saved.content) : saved.content,
      ).toStrictEqual(content);
    },
  );

  it.each(['bodyweight', 'free_weight'])(
    'round-trips %s with no load or one intensity across create, patch and batch',
    async (load_mode) => {
      const { ctx, plan } = await makePlanContext();
      const draft = await createDraftPlan(ctx);
      const cases = [
        { input: {}, output: {} },
        { input: { target_rpe: 8.5 }, output: { target_rpe: '8.5' } },
        { input: { rir_target: 2 }, output: { rir_target: 2 } },
        { input: { target_pct: 72.5 }, output: { target_pct: '72.5' } },
      ];
      for (const [index, item] of cases.entries()) {
        const created = await createSet(ctx, plan.planExerciseId, {
          ...baseSet(index + 2),
          load_mode,
          ...item.input,
        });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({
          ...newFieldDefaults,
          load_mode: load_mode === 'bodyweight' ? null : load_mode,
          ...(load_mode === 'bodyweight' ? {} : item.output),
          intensity_mode: 'rpe',
          target_value: '10.00',
          coach_note: load_mode === 'bodyweight' ? '自重' : null,
        });
        const patched = await request(ctx.app)
          .patch(`/plans/sets/${responseId(created)}`)
          .set(auth(ctx.coachToken))
          .send({ target_reps: 8 });
        expect(patched.status).toBe(200);
        expect(patched.body).toMatchObject({ ...created.body, target_reps: 8 });
        const tree = await request(ctx.app)
          .get(`/plans/${plan.planId}`)
          .set(auth(ctx.traineeToken));
        expect(tree.status).toBe(200);
        const note = ['自重', '自重 · RPE 8.5', '自重 · RIR 2', '自重 · 72.5%1RM'][index];
        expect(tree.body.days[0].exercises[0].sets).toContainEqual(
          load_mode === 'bodyweight' ? { ...patched.body, coach_note: note } : patched.body,
        );
      }
      const batch = await request(ctx.app)
        .post(`/plans/${draft.id}/days/batch`)
        .set(auth(ctx.coachToken))
        .send(
          batchBody(
            cases.map((item, index) => ({
              ...baseSet(index + 1),
              load_mode,
              ...item.input,
            })),
          ),
        );
      expect(batch.status).toBe(200);
      expect(batch.body.days[0].exercises[0].sets).toHaveLength(4);
      for (const set of batch.body.days[0].exercises[0].sets) {
        expect(set).toMatchObject({
          load_mode: load_mode === 'bodyweight' ? null : load_mode,
          intensity_mode: 'rpe',
          target_value: '10.00',
        });
      }
    },
  );

  it.each(['bodyweight', 'free_weight'])(
    'rejects conflicting and out-of-range %s inputs on all write paths',
    async (load_mode) => {
      const { ctx, plan } = await makePlanContext();
      const draft = await createDraftPlan(ctx);
      const invalid = [
        { target_weight: 10 },
        { rpe_low: 7 },
        { rpe_high: 8 },
        { weight_low: 10 },
        { weight_high: 20 },
        { target_rpe: 8, rir_target: 2 },
        { target_rpe: 8, target_pct: 75 },
        { rir_target: 2, target_pct: 75 },
        { target_rpe: 0.5 },
        { target_rpe: 10.5 },
        { target_rpe: 8.2 },
        { rir_target: 10 },
        { rir_target: 1.5 },
        { target_pct: 19.5 },
        { target_pct: 110.5 },
        { target_pct: 72.3 },
        { pct_anchor: 'top_set' },
      ];
      for (const fields of invalid) {
        const body = { ...baseSet(2), load_mode, ...fields };
        expect((await createSet(ctx, plan.planExerciseId, body)).status).toBe(422);
        expect(
          (
            await request(ctx.app)
              .patch(`/plans/sets/${await firstSetId(ctx, plan.planExerciseId)}`)
              .set(auth(ctx.coachToken))
              .send(body)
          ).status,
        ).toBe(422);
        expect(
          (
            await request(ctx.app)
              .post(`/plans/${draft.id}/days/batch`)
              .set(auth(ctx.coachToken))
              .send(batchBody(body))
          ).status,
        ).toBe(422);
      }
    },
  );

  it('projects the complete legacy bodyweight shape and clears stale fields on mode switches', async () => {
    const { ctx, plan } = await makePlanContext();
    const id = await firstSetId(ctx, plan.planExerciseId);
    await ctx.db
      .updateTable('plan_sets')
      .set({ intensity_mode: 'rpe', target_value: '10.00', coach_note: '自重 慢下放' })
      .where('id', '=', id)
      .execute();
    const before = await request(ctx.app).get(`/plans/${plan.planId}`).set(auth(ctx.traineeToken));
    const old = before.body.days[0].exercises[0].sets[0];
    const changed = await request(ctx.app)
      .patch(`/plans/sets/${id}`)
      .set(auth(ctx.coachToken))
      .send({ load_mode: 'bodyweight', coach_note: '慢下放' });
    expect(changed.status).toBe(200);
    expect(changed.body).toStrictEqual(old);
    const read = await request(ctx.app).get(`/plans/${plan.planId}`).set(auth(ctx.traineeToken));
    expect(read.body.days[0].exercises[0].sets[0]).toEqual(changed.body);
    const weighted = await request(ctx.app)
      .patch(`/plans/sets/${id}`)
      .set(auth(ctx.coachToken))
      .send({ load_mode: 'pct', target_pct: 80, pct_anchor: 'top_set', target_weight: 100 });
    expect(weighted.status).toBe(200);
    const switched = await request(ctx.app)
      .patch(`/plans/sets/${id}`)
      .set(auth(ctx.coachToken))
      .send({ load_mode: 'free_weight', target_rpe: 8 });
    expect(switched.status).toBe(200);
    expect(switched.body).toMatchObject({
      load_mode: 'free_weight',
      target_weight: null,
      target_pct: null,
      pct_anchor: null,
      target_rpe: '8.0',
    });
  });
});

async function firstSetId(ctx: TestContext, exerciseId: string) {
  return (
    await ctx.db
      .selectFrom('plan_sets')
      .select('id')
      .where('plan_exercise_id', '=', exerciseId)
      .executeTakeFirstOrThrow()
  ).id;
}

describe('spec 056 legacy writes', () => {
  for (const path of ['create', 'PATCH', 'batch'] as const) {
    it.each([{}, { intensity_mode: 'rpe', target_value: 10 }])(
      `normalizes the old web rpe-mode bodyweight ${path} with legacy fields %j`,
      async (legacyFields) => {
        const { ctx, plan } = await makePlanContext();
        const body = {
          ...baseSet(1),
          load_mode: 'rpe',
          target_rpe: 10,
          ...legacyFields,
          coach_note: '自重 慢下放',
        };
        let saved;
        let exerciseId = plan.planExerciseId;
        let planId = plan.planId;
        if (path === 'batch') {
          const draft = await createDraftPlan(ctx);
          planId = draft.id;
          const batch = await request(ctx.app)
            .post(`/plans/${draft.id}/days/batch`)
            .set(auth(ctx.coachToken))
            .send(batchBody([body, { ...body, set_number: 2, coach_note: 'BODYWEIGHT' }]));
          expect(batch.status).toBe(200);
          exerciseId = batch.body.days[0].exercises[0].id as string;
          saved = batch.body.days[0].exercises[0].sets[0];
          expect(batch.body.days[0].exercises[0].sets[1]).toMatchObject({
            ...newFieldDefaults,
            coach_note: '自重',
          });
        } else if (path === 'create') {
          await ctx.db.deleteFrom('plan_sets').where('plan_exercise_id', '=', exerciseId).execute();
          const created = await createSet(ctx, exerciseId, body);
          expect(created.status).toBe(201);
          saved = created.body;
        } else {
          const id = await firstSetId(ctx, exerciseId);
          await ctx.db
            .updateTable('plan_sets')
            .set({ intensity_mode: 'rpe', target_value: '8.00' })
            .where('id', '=', id)
            .execute();
          const patched = await request(ctx.app)
            .patch(`/plans/sets/${id}`)
            .set(auth(ctx.coachToken))
            .send(body);
          expect(patched.status).toBe(200);
          saved = patched.body;
        }
        expect(
          await ctx.db
            .selectFrom('plan_sets')
            .select(['load_mode', 'target_rpe', 'coach_note'])
            .where('plan_exercise_id', '=', exerciseId)
            .orderBy('set_number')
            .execute(),
        ).toStrictEqual([
          { load_mode: 'bodyweight', target_rpe: null, coach_note: ' 慢下放' },
          ...(path === 'batch'
            ? [{ load_mode: 'bodyweight', target_rpe: null, coach_note: null }]
            : []),
        ]);
        const expected = legacyBodyweightFixture(saved.id, exerciseId, saved.created_at);
        expect(saved).toStrictEqual(expected);
        const read = await request(ctx.app).get(`/plans/${planId}`).set(auth(ctx.coachToken));
        expect(read.status).toBe(200);
        expect(read.body.days[0].exercises[0].sets[0]).toStrictEqual(expected);
      },
    );
  }

  for (const path of ['create', 'PATCH', 'batch'] as const) {
    it.each([
      { intensity_mode: 'weight', target_value: 100 },
      { intensity_mode: 'rpe', target_value: 8 },
    ])(
      `does not normalize conflicting old web legacy fields on ${path}: %j`,
      async (legacyFields) => {
        const { ctx, plan } = await makePlanContext();
        const body = {
          ...baseSet(1),
          load_mode: 'rpe',
          target_rpe: 10,
          coach_note: '自重',
          ...legacyFields,
        };
        let saved;
        if (path === 'batch') {
          const draft = await createDraftPlan(ctx);
          const batch = await request(ctx.app)
            .post(`/plans/${draft.id}/days/batch`)
            .set(auth(ctx.coachToken))
            .send(
              batchBody([
                { ...body, intensity_mode: 'rpe', target_value: 10 },
                { ...body, set_number: 2 },
              ]),
            );
          expect(batch.status).toBe(200);
          saved = batch.body.days[0].exercises[0].sets[0];
          expect(batch.body.days[0].exercises[0].sets[1]).toMatchObject({
            load_mode: 'rpe',
            target_rpe: '10.0',
            coach_note: '自重',
          });
        } else if (path === 'create') {
          await ctx.db
            .deleteFrom('plan_sets')
            .where('plan_exercise_id', '=', plan.planExerciseId)
            .execute();
          const created = await createSet(ctx, plan.planExerciseId, body);
          expect(created.status).toBe(201);
          saved = created.body;
        } else {
          const id = await firstSetId(ctx, plan.planExerciseId);
          await ctx.db
            .updateTable('plan_sets')
            .set({ intensity_mode: 'rpe', target_value: '8.00' })
            .where('id', '=', id)
            .execute();
          const patched = await request(ctx.app)
            .patch(`/plans/sets/${id}`)
            .set(auth(ctx.coachToken))
            .send(body);
          expect(patched.status).toBe(200);
          saved = patched.body;
        }
        // The new intensity system still owns the stored target; conflicting old
        // fields must not turn its explicit RPE prescription into bodyweight.
        expect(saved).toMatchObject({ load_mode: 'rpe', target_rpe: '10.0', coach_note: '自重' });
        expect(
          await ctx.db
            .selectFrom('plan_sets')
            .select(['load_mode', 'coach_note'])
            .where('id', '=', saved.id)
            .executeTakeFirstOrThrow(),
        ).toStrictEqual({ load_mode: 'rpe', coach_note: '自重' });
      },
    );
  }

  it.each([
    { target_rpe: 8 },
    { load_mode: 'fixed_weight', target_rpe: null, target_weight: 100 },
    { target_weight: 100 },
    { coach_note: null },
    { coach_note: '自重热身后加重' },
  ])('preserves an rpe-mode bodyweight row with a nonmatching sibling %j', async (fields) => {
    const { ctx } = await makePlanContext();
    const draft = await createDraftPlan(ctx);
    const body = { ...baseSet(1), load_mode: 'rpe', target_rpe: 10, coach_note: '自重' };
    const batch = await request(ctx.app)
      .post(`/plans/${draft.id}/days/batch`)
      .set(auth(ctx.coachToken))
      .send(batchBody([body, { ...body, set_number: 2, ...fields }]));
    expect(batch.status).toBe(200);
    const sets = batch.body.days[0].exercises[0].sets;
    expect(sets[0]).toMatchObject({ load_mode: 'rpe', target_rpe: '10.0', coach_note: '自重' });
    expect(sets[1]).toMatchObject({
      load_mode: 'load_mode' in fields ? fields.load_mode : 'rpe',
      coach_note: 'coach_note' in fields ? fields.coach_note : '自重',
    });
    expect(
      await ctx.db
        .selectFrom('plan_sets')
        .select(['load_mode', 'coach_note'])
        .where('id', '=', sets[0].id)
        .executeTakeFirstOrThrow(),
    ).toStrictEqual({ load_mode: 'rpe', coach_note: '自重' });
  });

  it.each([undefined, null])(
    'normalizes legacy create and batch with load_mode=%s and preserves response fields',
    async (load_mode) => {
      const { ctx, plan } = await makePlanContext();
      // A qualifying row must have no pre-existing non-bodyweight sibling.
      await ctx.db
        .deleteFrom('plan_sets')
        .where('plan_exercise_id', '=', plan.planExerciseId)
        .execute();
      const body = {
        ...baseSet(2),
        load_mode,
        intensity_mode: 'rpe',
        target_value: '10.00',
        coach_note: '自重 慢下放',
      };
      const created = await createSet(ctx, plan.planExerciseId, body);
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ ...body, load_mode: null });
      expect(
        await ctx.db
          .selectFrom('plan_sets')
          .select(['load_mode', 'coach_note'])
          .where('id', '=', responseId(created))
          .executeTakeFirstOrThrow(),
      ).toEqual({ load_mode: 'bodyweight', coach_note: ' 慢下放' });
      const draft = await createDraftPlan(ctx);
      const batch = await request(ctx.app)
        .post(`/plans/${draft.id}/days/batch`)
        .set(auth(ctx.coachToken))
        .send(batchBody(body));
      expect(batch.status).toBe(200);
      const set = batch.body.days[0].exercises[0].sets[0];
      expect(set).toMatchObject({ ...body, load_mode: null });
      expect(
        await ctx.db
          .selectFrom('plan_sets')
          .select(['load_mode', 'coach_note'])
          .where('id', '=', set.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ load_mode: 'bodyweight', coach_note: ' 慢下放' });
    },
  );

  it('normalizes merged legacy PATCH, marker-only notes and repeated old-client edits', async () => {
    const { ctx, plan } = await makePlanContext();
    const id = await firstSetId(ctx, plan.planExerciseId);
    await ctx.db
      .updateTable('plan_sets')
      .set({ intensity_mode: 'rpe', target_value: '10.00', coach_note: null })
      .where('id', '=', id)
      .execute();
    for (const body of [
      { coach_note: 'BODYWEIGHT' },
      { intensity_mode: 'rpe', target_value: 10, coach_note: '自重' },
      { target_reps: 8 },
    ]) {
      const patched = await request(ctx.app)
        .patch(`/plans/sets/${id}`)
        .set(auth(ctx.coachToken))
        .send(body);
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        load_mode: null,
        intensity_mode: 'rpe',
        target_value: '10.00',
        coach_note: '自重',
      });
      expect(
        await ctx.db
          .selectFrom('plan_sets')
          .select(['load_mode', 'coach_note'])
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ load_mode: 'bodyweight', coach_note: null });
    }
  });

  it('keeps ordinary legacy RPE and weight writes unchanged', async () => {
    const { ctx, plan } = await makePlanContext();
    for (const [index, body] of [
      { intensity_mode: 'rpe', target_value: 8, coach_note: '自重' },
      { intensity_mode: 'weight', target_value: 10, coach_note: '自重' },
      { intensity_mode: 'rpe', target_value: 10, coach_note: '正常备注' },
    ].entries()) {
      const created = await createSet(ctx, plan.planExerciseId, { ...baseSet(index + 2), ...body });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        ...body,
        target_value: body.target_value.toFixed(2),
        load_mode: null,
      });
    }
  });
});

describe('spec 056 legacy mode exits', () => {
  it.each([undefined, null])(
    'lets an old client replace bodyweight with ordinary weight or RPE (load_mode=%s)',
    async (load_mode) => {
      const { ctx, plan } = await makePlanContext();
      const id = await firstSetId(ctx, plan.planExerciseId);
      for (const [intensity_mode, target_value] of [
        ['weight', '50.00'],
        ['rpe', '8.00'],
      ]) {
        await ctx.db
          .updateTable('plan_sets')
          .set({
            load_mode: 'bodyweight',
            target_rpe: '7',
            intensity_mode: null,
            target_value: null,
            coach_note: null,
          })
          .where('id', '=', id)
          .execute();
        const response = await request(ctx.app)
          .patch(`/plans/sets/${id}`)
          .set(auth(ctx.coachToken))
          .send({ load_mode, intensity_mode, target_value, coach_note: null });
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          intensity_mode,
          target_value,
          coach_note: null,
          load_mode: null,
          target_rpe: null,
        });
        const tree = await request(ctx.app)
          .get(`/plans/${plan.planId}`)
          .set(auth(ctx.traineeToken));
        expect(tree.body.days[0].exercises[0].sets[0]).toEqual(response.body);
      }
    },
  );
});

const d1Cases = [
  {
    name: 'all web markers',
    mode: 'rpe',
    value: '10.00',
    note: '自重',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: 'BODYWEIGHT',
    converted: true,
    clean: null,
  },
  {
    name: '135 kg free-text mention',
    mode: 'weight',
    value: '135.00',
    note: '自重热身后加重',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: '自重',
    converted: false,
    clean: '自重热身后加重',
  },
  {
    name: 'RPE 8 marker',
    mode: 'rpe',
    value: '8.00',
    note: '自重',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: '自重',
    converted: false,
    clean: '自重',
  },
  {
    name: 'only some sets marked',
    mode: 'rpe',
    value: '10.00',
    note: '自重',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: null,
    converted: false,
    clean: '自重',
  },
  {
    name: 'marked sibling has RPE 8',
    mode: 'rpe',
    value: '10.00',
    note: '自重',
    siblingMode: 'rpe',
    siblingValue: '8.00',
    siblingNote: '自重',
    converted: false,
    clean: '自重',
  },
  {
    name: 'marker and verbatim extra text',
    mode: 'rpe',
    value: '10.00',
    note: '自重  自重热身后加重  ',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: '自重',
    converted: true,
    clean: '  自重热身后加重  ',
  },
  {
    name: 'RPE 10 free-text mention',
    mode: 'rpe',
    value: '10.00',
    note: '自重热身后加重',
    siblingMode: 'rpe',
    siblingValue: '10.00',
    siblingNote: '自重',
    converted: false,
    clean: '自重热身后加重',
  },
] as const;

describe('D1 legacy write row safety', () => {
  for (const path of ['create', 'PATCH', 'batch'] as const) {
    it.each(d1Cases)(`${path}: $name`, async (item) => {
      const { ctx, plan } = await makePlanContext();
      const siblingId = await firstSetId(ctx, plan.planExerciseId);
      const sibling = {
        intensity_mode: item.siblingMode,
        target_value: item.siblingValue,
        coach_note: item.siblingNote,
      };
      const incoming = {
        ...baseSet(2),
        load_mode: null,
        intensity_mode: item.mode,
        target_value: item.value,
        coach_note: item.note,
      };
      await ctx.db.updateTable('plan_sets').set(sibling).where('id', '=', siblingId).execute();
      const beforeSibling = await ctx.db
        .selectFrom('plan_sets')
        .selectAll()
        .where('id', '=', siblingId)
        .executeTakeFirstOrThrow();
      let exerciseId = plan.planExerciseId;
      if (path === 'batch') {
        const draft = await createDraftPlan(ctx);
        const response = await request(ctx.app)
          .post(`/plans/${draft.id}/days/batch`)
          .set(auth(ctx.coachToken))
          .send(batchBody([{ ...baseSet(1), ...sibling }, incoming]));
        expect(response.status).toBe(200);
        exerciseId = response.body.days[0].exercises[0].id as string;
      } else if (path === 'create') {
        expect((await createSet(ctx, exerciseId, incoming)).status).toBe(201);
      } else {
        const target = await ctx.db
          .insertInto('plan_sets')
          .values({
            plan_exercise_id: exerciseId,
            set_number: 2,
            target_reps: 5,
            intensity_mode: 'rpe',
            target_value: '10.00',
            set_type: 'working',
            coach_note: null,
            rest_seconds: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const response = await request(ctx.app)
          .patch(`/plans/sets/${target.id}`)
          .set(auth(ctx.coachToken))
          .send(incoming);
        expect(response.status).toBe(200);
      }
      const rows = await ctx.db
        .selectFrom('plan_sets')
        .selectAll()
        .where('plan_exercise_id', '=', exerciseId)
        .orderBy('set_number')
        .execute();
      expect(rows.map((row) => row.load_mode)).toEqual(
        item.converted ? ['bodyweight', 'bodyweight'] : [null, null],
      );
      expect(rows[1]).toMatchObject({
        intensity_mode: item.mode,
        target_value: item.value,
        coach_note: item.clean,
      });
      if (!item.converted && path !== 'batch') expect(rows[0]).toEqual(beforeSibling);
      if (item.converted) expect(rows[0]?.coach_note).toBeNull();
    });
  }
});

describe('D1 canonical legacy roundtrip', () => {
  it.each(['bodyweight', 'free_weight'] as const)(
    'preserves a multi-set %s row on an old-client projection save',
    async (load_mode) => {
      const { ctx, plan } = await makePlanContext();
      const id = await firstSetId(ctx, plan.planExerciseId);
      const prescription = {
        load_mode,
        intensity_mode: null,
        target_value: null,
        target_rpe: '7',
        coach_note: null,
      };
      await ctx.db.updateTable('plan_sets').set(prescription).where('id', '=', id).execute();
      await ctx.db
        .insertInto('plan_sets')
        .values({
          ...baseSet(2),
          set_type: 'working',
          plan_exercise_id: plan.planExerciseId,
          ...prescription,
        })
        .execute();
      const before = await ctx.db
        .selectFrom('plan_sets')
        .selectAll()
        .where('plan_exercise_id', '=', plan.planExerciseId)
        .orderBy('set_number')
        .execute();
      const response = await request(ctx.app)
        .patch(`/plans/sets/${id}`)
        .set(auth(ctx.coachToken))
        .send({
          target_reps: 8,
          intensity_mode: 'rpe',
          target_value: '10.00',
          coach_note: load_mode === 'bodyweight' ? '自重' : null,
        });
      expect(response.status).toBe(200);
      const after = await ctx.db
        .selectFrom('plan_sets')
        .selectAll()
        .where('plan_exercise_id', '=', plan.planExerciseId)
        .orderBy('set_number')
        .execute();
      expect(after).toEqual([{ ...before[0], target_reps: 8 }, before[1]]);
    },
  );
});

describe('spec 128 independent intensity and weight', () => {
  const range = { load_mode: 'weight_range', weight_low: 190, weight_high: 195 };
  const v2 = { 'X-MeetPR-Targets': '2' };
  it('round-trips weight ranges with one intensity, independently patching either row', async () => {
    const { ctx, plan } = await makePlanContext();
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      ...range,
      target_rpe: 9,
      coach_note: '慢下放',
    }).set(v2);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      load_mode: 'weight_range',
      weight_low: '190.00',
      weight_high: '195.00',
      target_rpe: '9.0',
      intensity_mode: 'weight',
      target_value: '190.00',
      target_weight: null,
    });
    const patch = (fields: object) =>
      request(ctx.app)
        .patch('/plans/sets/' + responseId(created))
        .set(auth(ctx.coachToken))
        .set(v2)
        .send(fields);
    for (const fields of [
      { target_pct: 80 },
      { rir_target: 0 },
      { rpe_low: 7, rpe_high: 8 },
      { target_weight: 193 },
      { pct_anchor: 'one_rm' },
      { target_rpe: null, rpe_low: 7 },
      { target_rpe: null, rpe_low: 8, rpe_high: 8 },
    ]) {
      expect((await patch(fields)).status).toBe(422);
    }
    expect(
      (await patch({ target_rpe: null, target_pct: 80, pct_anchor: 'e1rm' })).body,
    ).toMatchObject({ weight_low: '190.00', target_pct: '80.0', pct_anchor: 'e1rm' });
    expect((await patch({ weight_low: 185 })).body).toMatchObject({
      weight_low: '185.00',
      target_pct: '80.0',
      pct_anchor: 'e1rm',
    });
    expect((await patch({ target_pct: null, rir_target: 0 })).body).toMatchObject({
      weight_low: '185.00',
      target_pct: null,
      pct_anchor: null,
      rir_target: 0,
    });
  });

  it('preserves per-set pairs, anchored percentages and canonical bodyweight in batch and GET', async () => {
    const { ctx } = await makePlanContext();
    const draft = await createDraftPlan(ctx);
    const body = batchBody([
      { ...baseSet(1), ...range, weight_low: 180, weight_high: 185, rpe_low: 6.5, rpe_high: 7.5 },
      { ...baseSet(2), ...range, weight_low: 185, weight_high: 190, rpe_low: 7.5, rpe_high: 8 },
      { ...baseSet(3), ...range, rpe_low: 8, rpe_high: 9 },
      { ...baseSet(4), ...range, target_pct: 80, pct_anchor: 'one_rm' },
      {
        ...baseSet(5),
        load_mode: 'bodyweight',
        target_pct: 80,
        pct_anchor: 'top_set',
        coach_note: ' 控制 ',
      },
      { ...baseSet(6), load_mode: 'bodyweight', rpe_low: 7, rpe_high: 9 },
    ]);
    const saved = await request(ctx.app)
      .post('/plans/' + draft.id + '/days/batch')
      .set(auth(ctx.coachToken))
      .set(v2)
      .send(body);
    expect(saved.status).toBe(200);
    const read = await request(ctx.app)
      .get('/plans/' + draft.id)
      .set(auth(ctx.coachToken))
      .set(v2);
    expect(read.body.days[0].exercises[0].sets).toEqual(saved.body.days[0].exercises[0].sets);
    expect(read.body.days[0].exercises[0].sets).toMatchObject([
      { weight_low: '180.00', weight_high: '185.00', rpe_low: '6.5', rpe_high: '7.5' },
      { weight_low: '185.00', weight_high: '190.00', rpe_low: '7.5', rpe_high: '8.0' },
      { weight_low: '190.00', weight_high: '195.00', rpe_low: '8.0', rpe_high: '9.0' },
      { weight_low: '190.00', weight_high: '195.00', target_pct: '80.0', pct_anchor: 'one_rm' },
      { load_mode: 'bodyweight', target_pct: '80.0', pct_anchor: 'top_set', coach_note: ' 控制 ' },
      { load_mode: 'bodyweight', rpe_low: '7.0', rpe_high: '9.0' },
    ]);
  });

  it('adds readable hints only for legacy trainees and never changes a coach note in storage', async () => {
    const { ctx, plan } = await makePlanContext();
    const create = (n: number, fields: object) =>
      createSet(ctx, plan.planExerciseId, { ...baseSet(n), ...fields }).set(v2);
    await create(2, { ...range, target_pct: 80, pct_anchor: 'top_set', coach_note: '慢下放' });
    await create(3, { load_mode: 'bodyweight', rpe_low: 7.5, rpe_high: 8.5, coach_note: '慢下放' });
    await create(4, { load_mode: 'rpe', target_rpe: 10, coach_note: '自重' });
    const get = async (token: string, modern: boolean) => {
      const result = await request(ctx.app)
        .get('/plans/' + plan.planId)
        .set(auth(token))
        .set(modern ? v2 : {});
      return (result.body.days[0].exercises[0].sets as unknown[]).slice(1);
    };
    expect(await get(ctx.traineeToken, false)).toMatchObject([
      { coach_note: '慢下放 · 80%顶组', weight_low: '190.00' },
      {
        coach_note: '自重 慢下放 · RPE 7.5–8.5',
        load_mode: null,
        target_value: '10.00',
        rpe_low: null,
      },
      { coach_note: '自重', load_mode: 'rpe' },
    ]);
    expect(await get(ctx.coachToken, false)).toMatchObject([
      { coach_note: '慢下放' },
      { coach_note: '自重 慢下放' },
      {},
    ]);
    for (const token of [ctx.traineeToken, ctx.coachToken]) {
      expect(await get(token, true)).toMatchObject([
        { coach_note: '慢下放', target_pct: '80.0', pct_anchor: 'top_set' },
        { coach_note: '慢下放', load_mode: 'bodyweight', rpe_low: '7.5', rpe_high: '8.5' },
        { coach_note: '自重', load_mode: 'rpe', target_rpe: '10.0' },
      ]);
    }
  });
  it.each(
    [
      [{ ...baseSet(1), ...range, target_rpe: 9 }],
      [{ ...baseSet(1), load_mode: 'bodyweight', rir_target: 0 }],
      [
        { ...baseSet(1), ...range },
        { ...baseSet(2), ...range, weight_low: 185 },
      ],
      [
        { ...baseSet(1), load_mode: 'rpe_range', rpe_low: 7, rpe_high: 8 },
        { ...baseSet(2), load_mode: 'rpe_range', rpe_low: 8, rpe_high: 9 },
      ],
    ].map((sets) => ({ sets })),
  )(
    'protects new combinations and independent pairs from lossy old clients $sets',
    async ({ sets }) => {
      const { ctx } = await makePlanContext();
      const draft = await createDraftPlan(ctx);
      const url = '/plans/' + draft.id + '/days/batch';
      const post = (body: object, modern = false) =>
        request(ctx.app)
          .post(url)
          .set(auth(ctx.coachToken))
          .set(modern ? v2 : {})
          .send(body);
      const created = await post(batchBody(sets), true);
      expect(created.status).toBe(200);
      const day = created.body.days[0] as {
        id: string;
        exercises: [{ id: string; sets: [{ id: string }] }];
      };
      const exercise = day.exercises[0];
      const set = exercise.sets[0];
      const patch = (body: object) =>
        request(ctx.app)
          .patch('/plans/sets/' + set.id)
          .set(auth(ctx.coachToken))
          .send(body);
      expect((await patch({ target_reps: 6 })).status).toBe(200);
      expect((await patch({ load_mode: 'rpe', target_rpe: 7 })).status).toBe(409);
      for (const path of ['sets/' + set.id, 'exercises/' + exercise.id, 'days/' + day.id]) {
        expect(
          (
            await request(ctx.app)
              .delete('/plans/' + path)
              .set(auth(ctx.coachToken))
          ).status,
        ).toBe(409);
      }
      const replace = { ...batchBody({ ...baseSet(1), ...range }), delete_day_ids: [day.id] };
      const refused = await post(replace);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('PLAN_TARGETS_REQUIRE_UPDATE');
      expect((await post(replace, true)).status).toBe(200);
    },
  );
  it('protects a pending editor revision with split ranges until an updated client saves', async () => {
    const { ctx, plan } = await makePlanContext();
    const url = '/plans/' + plan.planId + '/pending-revision';
    const save = (rows: object[], modern = false) =>
      request(ctx.app)
        .put(url)
        .set(auth(ctx.coachToken))
        .set(modern ? v2 : {})
        .send({
          version: 3,
          content_hash: 'fixture-hash',
          content: { weeks: [{ days: [{ rows }] }] },
        });
    const rows = [
      {
        mode: 'kg',
        weightRange: { value: '190', high: '195' },
        intensity: { mode: 'rpe', value: '9' },
      },
    ];
    expect((await save(rows, true)).status).toBe(200);
    expect((await save([])).status).toBe(409);
    expect((await request(ctx.app).delete(url).set(auth(ctx.coachToken))).status).toBe(409);
    expect(
      (await request(ctx.app).get(url).set(auth(ctx.coachToken)).set(v2)).body.content.weeks[0]
        .days[0].rows,
    ).toEqual(rows);
    const mixed = [
      {
        mode: 'bodyweight',
        mixedEfforts: [
          { mode: 'rpe', value: '8' },
          { mode: 'rir', value: '2' },
        ],
      },
    ];
    expect((await save(mixed, true)).status).toBe(200);
    expect((await save([])).status).toBe(409);
    expect((await save([{ mode: 'bodyweight', bodyweightIntensity: true }], true)).status).toBe(
      200,
    );
    expect((await save([])).status).toBe(200);
  });

  it('preserves intensity on v2 weight-only mode switches and clears it only on request', async () => {
    const { ctx, plan } = await makePlanContext();
    const set = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      load_mode: 'pct',
      target_pct: 80,
      pct_anchor: 'top_set',
      target_weight: 190,
    }).set(v2);
    const patch = (fields: object) =>
      request(ctx.app)
        .patch('/plans/sets/' + responseId(set))
        .set(auth(ctx.coachToken))
        .set(v2)
        .send(fields);
    expect((await patch(range)).body).toMatchObject({
      target_weight: null,
      weight_low: '190.00',
      target_pct: '80.0',
      pct_anchor: 'top_set',
    });
    expect((await patch({ load_mode: 'bodyweight' })).body).toMatchObject({
      load_mode: 'bodyweight',
      weight_low: null,
      weight_high: null,
      target_pct: '80.0',
      pct_anchor: 'top_set',
    });
    expect((await patch({ load_mode: 'pct' })).body).toMatchObject({
      load_mode: 'pct',
      target_weight: null,
      target_pct: '80.0',
      pct_anchor: 'top_set',
    });
    expect((await patch({ ...range, target_pct: null })).body).toMatchObject({
      weight_low: '190.00',
      target_pct: null,
      pct_anchor: null,
    });
  });

  it('merges a weight patch with the intensity committed while waiting for the exercise lock', async () => {
    let waiting = false;
    const { ctx, plan } = await makePlanContext(async (query) => {
      if (!waiting || !query.includes('from "plan_exercises"') || !query.includes('for update'))
        return;
      waiting = false;
      await ctx.db
        .updateTable('plan_sets')
        .set({ target_rpe: '9.0' })
        .where('plan_exercise_id', '=', plan.planExerciseId)
        .execute();
    });
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      ...range,
      target_rpe: 8,
    }).set(v2);
    waiting = true;
    const edited = await request(ctx.app)
      .patch('/plans/sets/' + responseId(created))
      .set(auth(ctx.coachToken))
      .set(v2)
      .send({ weight_low: 185 });
    expect(waiting).toBe(false);
    expect(edited.body).toMatchObject({ weight_low: '185.00', target_rpe: '9.0' });
  });

  it('does not reinterpret explicit v2 RPE 10 and a standalone bodyweight word', async () => {
    const { ctx } = await makePlanContext();
    const draft = await createDraftPlan(ctx);
    const saved = await request(ctx.app)
      .post('/plans/' + draft.id + '/days/batch')
      .set(auth(ctx.coachToken))
      .set(v2)
      .send(batchBody({ ...baseSet(1), load_mode: 'rpe', target_rpe: 10, coach_note: '自重' }));
    const target = saved.body.days[0].exercises[0].sets[0] as { id: string };
    const edited = await request(ctx.app)
      .patch('/plans/sets/' + target.id)
      .set(auth(ctx.coachToken))
      .send({ target_reps: 6 });
    expect(edited.body).toMatchObject({ target_reps: 6, load_mode: 'rpe', coach_note: '自重' });
    expect(target).toMatchObject({
      load_mode: 'rpe',
      target_rpe: '10.0',
      coach_note: '自重',
    });
  });
});

describe('spec 088 top-set drops', () => {
  const drop = { ...baseSet(2), load_mode: 'free_weight', top_set_drop_kg: 10 };
  const legacyProjection = { intensity_mode: 'rpe', target_value: '10.00' };
  const targets = [
    { input: { target_rpe: 7 }, output: { target_rpe: '7.0', rir_target: null } },
    { input: { rir_target: 0 }, output: { target_rpe: null, rir_target: 0 } },
  ];

  it.each(targets)(
    'round-trips a drop with $input on create, patch and batch',
    async ({ input, output }) => {
      const { ctx, plan } = await makePlanContext();
      const draft = await createDraftPlan(ctx);
      const id = await firstSetId(ctx, plan.planExerciseId);
      const body = { ...drop, ...input };
      const created = await createSet(ctx, plan.planExerciseId, body);
      const patched = await request(ctx.app)
        .patch('/plans/sets/' + id)
        .set(auth(ctx.coachToken))
        .send({ ...body, set_number: 1 });
      const batch = await request(ctx.app)
        .post('/plans/' + draft.id + '/days/batch')
        .set(auth(ctx.coachToken))
        .send(batchBody(body));
      expect([created.status, patched.status, batch.status]).toEqual([201, 200, 200]);
      const expected = {
        ...legacyProjection,
        ...output,
        load_mode: 'free_weight',
        top_set_drop_kg: '10.0',
        coach_note: '顶组 -10 kg',
      };
      expect(created.body).toMatchObject(expected);
      expect(patched.body).toMatchObject(expected);
      const read = await request(ctx.app)
        .get('/plans/' + plan.planId)
        .set(auth(ctx.traineeToken))
        .expect(200);
      expect(read.body.days[0].exercises[0].sets).toStrictEqual([patched.body, created.body]);
      const saved = batch.body.days[0].exercises[0].sets;
      expect(saved).toMatchObject([expected]);
      const draftRead = await request(ctx.app)
        .get('/plans/' + draft.id)
        .set(auth(ctx.coachToken))
        .expect(200);
      expect(draftRead.body.days[0].exercises[0].sets).toStrictEqual(saved);
    },
  );

  it.each([
    { shape: 'free_weight', input: {}, output: {} },
    { shape: 'legacy', input: {}, output: {} },
    { shape: 'explicit null', input: {}, output: {} },
    ...targets.map((target) => ({ shape: 'free_weight', ...target })),
  ])(
    'rewrites a projected drop via batch with $shape and $input',
    async ({ shape, input, output }) => {
      const { ctx } = await makePlanContext();
      const draft = await createDraftPlan(ctx);
      const url = '/plans/' + draft.id;
      const batch = (set: object, delete_day_ids: string[] = []) =>
        request(ctx.app)
          .post(url + '/days/batch')
          .set(auth(ctx.coachToken))
          .send({ ...batchBody(set), delete_day_ids })
          .expect(200);
      const initial = await batch({ ...drop, coach_note: '慢下放' });
      const day = initial.body.days[0];
      const projected = day.exercises[0].sets[0];
      expect(projected).toMatchObject({
        ...legacyProjection,
        load_mode: 'free_weight',
        top_set_drop_kg: '10.0',
        coach_note: '慢下放\n顶组 -10 kg',
      });
      const replayBody =
        shape === 'legacy'
          ? { ...baseSet(2), ...legacyProjection, coach_note: projected.coach_note }
          : {
              ...projected,
              ...input,
              top_set_drop_kg: shape === 'explicit null' ? null : undefined,
            };
      const rewritten = await batch(replayBody, [day.id]);
      const saved = rewritten.body.days[0].exercises[0].sets[0];
      expect(saved).toMatchObject({
        ...legacyProjection,
        ...output,
        load_mode: 'free_weight',
        top_set_drop_kg: shape === 'explicit null' ? null : '10.0',
        coach_note: shape === 'explicit null' ? '慢下放' : '慢下放\n顶组 -10 kg',
      });
      const read = await request(ctx.app).get(url).set(auth(ctx.coachToken)).expect(200);
      expect(read.body.days[0].exercises[0].sets).toStrictEqual([saved]);
      expect(
        await ctx.db
          .selectFrom('plan_sets')
          .select('coach_note')
          .where('id', '=', saved.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ coach_note: '慢下放' });
      if (shape === 'explicit null') {
        const replay = await batch({ ...saved, top_set_drop_kg: undefined }, [
          rewritten.body.days[0].id,
        ]);
        expect(replay.body.days[0].exercises[0].sets[0]).toMatchObject({
          top_set_drop_kg: null,
          coach_note: '慢下放',
        });
      }
    },
  );

  it.each([
    { fields: { load_mode: 'free_weight' }, output: {} },
    { fields: legacyProjection, output: {} },
    ...targets.map(({ input, output }) => ({
      fields: { load_mode: 'free_weight', ...input },
      output,
    })),
  ])('recovers a hint-only drop on create with %j', async ({ fields, output }) => {
    const { ctx, plan } = await makePlanContext();
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      ...fields,
      coach_note: '顶组 -7.5 kg',
    }).expect(201);
    expect(created.body).toMatchObject({
      ...legacyProjection,
      ...output,
      load_mode: 'free_weight',
      top_set_drop_kg: '7.5',
      coach_note: '顶组 -7.5 kg',
    });
    expect(
      await ctx.db
        .selectFrom('plan_sets')
        .select('coach_note')
        .where('id', '=', responseId(created))
        .executeTakeFirstOrThrow(),
    ).toEqual({ coach_note: null });
  });

  it.each([
    { fields: { load_mode: 'free_weight' }, hint: '顶组 -500 kg' },
    { fields: legacyProjection, hint: '顶组 -3.2 kg' },
    { fields: { load_mode: 'rpe', target_rpe: 8 }, hint: '顶组 -10 kg' },
    { fields: { load_mode: 'free_weight', target_pct: 90 }, hint: '顶组 -10 kg' },
  ])('keeps literal notes on create with %j', async ({ fields, hint }) => {
    const { ctx, plan } = await makePlanContext();
    const coach_note = '慢下放\n' + hint;
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      ...fields,
      coach_note,
    }).expect(201);
    expect(created.body).toMatchObject({ top_set_drop_kg: null, coach_note });
  });

  it('round-trips the legacy projection and stores only the original coach note', async () => {
    const { ctx, plan } = await makePlanContext();
    const created = await createSet(ctx, plan.planExerciseId, { ...drop, coach_note: '慢下放' });
    expect(created.status).toBe(201);
    const id = responseId(created);
    const expected = {
      ...newFieldDefaults,
      ...drop,
      id,
      plan_exercise_id: plan.planExerciseId,
      top_set_drop_kg: '10.0',
      intensity_mode: 'rpe',
      target_value: '10.00',
      coach_note: '慢下放\n顶组 -10 kg',
      rest_seconds: null,
      created_at: created.body.created_at,
    };
    expect(created.body).toStrictEqual(expected);
    const patch = (body: object) =>
      request(ctx.app)
        .patch('/plans/sets/' + id)
        .set(auth(ctx.coachToken))
        .send(body);
    const legacy = {
      intensity_mode: 'rpe',
      target_value: '10.00',
      coach_note: expected.coach_note,
    };
    for (const payload of [created.body, legacy, { ...legacy, load_mode: null }]) {
      const saved = await patch(payload);
      expect(saved.status).toBe(200);
      expect(saved.body).toStrictEqual(expected);
      expect(
        await ctx.db
          .selectFrom('plan_sets')
          .select('coach_note')
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ coach_note: '慢下放' });
    }
    const edited = await patch({ top_set_drop_kg: '7.50', coach_note: expected.coach_note });
    expect(edited.body).toStrictEqual({
      ...expected,
      top_set_drop_kg: '7.5',
      coach_note: '慢下放\n顶组 -7.5 kg',
    });
    const read = await request(ctx.app)
      .get('/plans/' + plan.planId)
      .set(auth(ctx.traineeToken));
    expect(read.body.days[0].exercises[0].sets[1]).toStrictEqual(edited.body);
    const withRpe = await patch({ target_rpe: 8 });
    expect(withRpe.status).toBe(200);
    expect(withRpe.body).toStrictEqual({ ...edited.body, target_rpe: '8.0' });
    expect((await patch({ rir_target: 0 })).status).toBe(422);
    const switched = await patch({
      load_mode: 'rpe',
      target_rpe: 8,
      coach_note: edited.body.coach_note,
    });
    expect(switched.body).toMatchObject({
      load_mode: 'rpe',
      top_set_drop_kg: null,
      coach_note: '慢下放',
    });
  });

  it('accepts both bounds, strips only the final hint and allows a full-length note to round-trip', async () => {
    const { ctx, plan } = await makePlanContext();
    const note = '顶组 -10 kg\n'.padEnd(500, '慢');
    const created = await createSet(ctx, plan.planExerciseId, {
      ...drop,
      top_set_drop_kg: 0.5,
      coach_note: note,
    });
    expect(created.body.coach_note).toBe(note + '\n顶组 -0.5 kg');
    const patch = (body: object) =>
      request(ctx.app)
        .patch('/plans/sets/' + responseId(created))
        .set(auth(ctx.coachToken))
        .send(body);
    expect((await patch(created.body)).body).toStrictEqual(created.body);
    const edited = await patch({ top_set_drop_kg: 200, coach_note: null });
    expect(edited.body).toMatchObject({ top_set_drop_kg: '200.0', coach_note: '顶组 -200 kg' });
    const cleared = await patch({ top_set_drop_kg: null, coach_note: edited.body.coach_note });
    expect(cleared.body).toMatchObject({ top_set_drop_kg: null, coach_note: null });
  });

  it.each([
    { load_mode: 'bodyweight' },
    { load_mode: 'pct', target_pct: 90 },
    { target_rpe: 8, rir_target: 0 },
    { target_pct: 90 },
    { top_set_drop_kg: 0 },
    { top_set_drop_kg: 200.5 },
    { top_set_drop_kg: '7.25' },
  ])('rejects %j on create, patch and batch', async (fields) => {
    const { ctx, plan } = await makePlanContext();
    const draft = await createDraftPlan(ctx);
    const id = await firstSetId(ctx, plan.planExerciseId);
    const body = { ...drop, ...fields };
    const patch = await request(ctx.app)
      .patch('/plans/sets/' + id)
      .set(auth(ctx.coachToken))
      .send(body);
    const create = await createSet(ctx, plan.planExerciseId, body);
    const batch = await request(ctx.app)
      .post('/plans/' + draft.id + '/days/batch')
      .set(auth(ctx.coachToken))
      .send(batchBody(body));
    expect([create.status, patch.status, batch.status]).toEqual([422, 422, 422]);
  });

  it('keeps mixed reps, modes and individual drops in one batch exercise', async () => {
    const { ctx } = await makePlanContext();
    const draft = await createDraftPlan(ctx);
    const sets = [
      { ...baseSet(1), target_reps: 3, load_mode: 'rpe', target_rpe: 8 },
      { ...drop, coach_note: '顶组 -10 kg' },
      { ...drop, set_number: 3, top_set_drop_kg: 15 },
      { ...drop, set_number: 4, top_set_drop_kg: 20 },
    ];
    const url = '/plans/' + draft.id;
    const batch = await request(ctx.app)
      .post(url + '/days/batch')
      .set(auth(ctx.coachToken))
      .send(batchBody(sets));
    expect(batch.status).toBe(200);
    const saved = batch.body.days[0].exercises[0].sets;
    expect(saved).toMatchObject([
      { ...sets[0], target_rpe: '8.0', top_set_drop_kg: null },
      { ...sets[1], top_set_drop_kg: '10.0' },
      { ...sets[2], top_set_drop_kg: '15.0', coach_note: '顶组 -15 kg' },
      { ...sets[3], top_set_drop_kg: '20.0', coach_note: '顶组 -20 kg' },
    ]);
    const read = await request(ctx.app).get(url).set(auth(ctx.coachToken));
    expect(read.body.days[0].exercises[0].sets).toStrictEqual(saved);
    expect(
      await ctx.db
        .selectFrom('plan_sets')
        .select('coach_note')
        .where('id', '=', saved[1].id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ coach_note: null });
  });

  it('projects pending revisions once and keeps the hint out of saved content', async () => {
    const { ctx, plan } = await makePlanContext();
    const url = '/plans/' + plan.planId + '/pending-revision';
    const content = { sets: [{ ...drop, coach_note: '慢下放' }, baseSet(1)] };
    const save = (data: object) =>
      request(ctx.app)
        .put(url)
        .set(auth(ctx.coachToken))
        .send({ version: 1, content_hash: 'hash', content: data });
    expect((await save(content)).status).toBe(200);
    const read = () => request(ctx.app).get(url).set(auth(ctx.coachToken));
    const projected = (await read()).body.content;
    expect(projected.sets[0]).toMatchObject({
      top_set_drop_kg: '10.0',
      coach_note: '慢下放\n顶组 -10 kg',
      intensity_mode: 'rpe',
      target_value: '10.00',
    });
    expect(projected.sets[1].top_set_drop_kg).toBeNull();
    expect((await save(projected)).status).toBe(200);
    expect((await read()).body.content).toStrictEqual(projected);
    const stored = await ctx.db
      .selectFrom('plan_pending_revisions')
      .select('content')
      .where('plan_id', '=', plan.planId)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.content)).not.toContain('顶组 -10 kg');
  });

  it('leaves metadata and unfinished editor inputs untouched in pending revisions', async () => {
    const { ctx, plan } = await makePlanContext();
    const url = '/plans/' + plan.planId + '/pending-revision';
    const content = {
      metadata: { ...drop, coach_note: '顶组 -10 kg', original: baseSet(2) },
      sets: [{ ...drop, top_set_drop_kg: '' }],
    };
    await request(ctx.app)
      .put(url)
      .set(auth(ctx.coachToken))
      .send({ version: 1, content_hash: 'hash', content })
      .expect(200);
    const read = await request(ctx.app).get(url).set(auth(ctx.coachToken));
    expect(read.body.content).toStrictEqual(content);
  });

  it('does not double a matching legacy note when adding a drop without editing the note', async () => {
    const { ctx, plan } = await makePlanContext();
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      load_mode: 'free_weight',
      target_pct: 90,
      coach_note: '慢下放\n顶组 -10 kg',
    });
    expect(created.body).toMatchObject({
      top_set_drop_kg: null,
      coach_note: '慢下放\n顶组 -10 kg',
    });
    const saved = await request(ctx.app)
      .patch('/plans/sets/' + responseId(created))
      .set(auth(ctx.coachToken))
      .send({ target_pct: null, top_set_drop_kg: 10 });
    expect(saved.body.coach_note).toBe('慢下放\n顶组 -10 kg');
  });

  it('keeps the 500-character validation error for literal notes on ordinary sets', async () => {
    const { ctx, plan } = await makePlanContext();
    const coach_note = '慢'.repeat(500) + '\n顶组 -10 kg';
    const created = await createSet(ctx, plan.planExerciseId, {
      ...baseSet(2),
      load_mode: 'free_weight',
      target_pct: 90,
      coach_note,
    });
    const id = await firstSetId(ctx, plan.planExerciseId);
    const patched = await request(ctx.app)
      .patch('/plans/sets/' + id)
      .set(auth(ctx.coachToken))
      .send({ coach_note });
    expect([created.status, patched.status]).toEqual([422, 400]);
    for (const response of [created, patched]) {
      expect(response.body.issues).toEqual([
        { path: ['coach_note'], message: 'String must contain at most 500 character(s)' },
      ]);
    }
  });

  it('preserves a logged published two-exercise top-set percentage through migration', async () => {
    const ctx = await makeContext();
    await sql`ALTER TABLE plan_sets ALTER COLUMN target_value TYPE TEXT`.execute(ctx.db);
    const plan = await createPublishedPlan(ctx);
    const second = await ctx.db
      .insertInto('plan_exercises')
      .values({
        plan_day_id: plan.dayId,
        exercise_id: ids.exercise,
        is_main_lift: true,
        sort_order: 1,
        notes: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.db
      .insertInto('plan_sets')
      .values({
        plan_exercise_id: second.id,
        set_number: 1,
        target_reps: 5,
        set_type: 'working',
        load_mode: 'pct',
        pct_anchor: 'top_set',
        target_pct: '90.0',
        intensity_mode: 'rpe',
        target_value: '9.00',
        coach_note: '顶组 -10 kg',
      })
      .execute();
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: plan.planExerciseId,
        exercise_id: ids.exercise,
        set_index: 0,
        weight_kg: '100.00',
        reps: 5,
        completed: true,
        failed: false,
        assumed: false,
        adhoc: false,
        logged_date: '2026-05-01',
      })
      .execute();
    const read = () =>
      request(ctx.app)
        .get('/plans/' + plan.planId)
        .set(auth(ctx.traineeToken));
    const before = await read();
    expect(before.body.days[0].exercises).toMatchObject([
      { has_logs: true },
      { sets: [{ pct_anchor: 'top_set', target_pct: '90.0', coach_note: '顶组 -10 kg' }] },
    ]);
    await migrateDrops(ctx);
    const after = await read();
    const legacy = {
      ...newFieldDefaults,
      ...baseSet(1),
      id: expect.any(String),
      created_at: expect.any(String),
      rest_seconds: null,
      coach_note: null,
    };
    const [top, backoff] = after.body.days[0].exercises;
    expect(top.sets).toStrictEqual([
      {
        ...legacy,
        plan_exercise_id: plan.planExerciseId,
        intensity_mode: 'weight',
        target_value: '100.00',
        target_weight: '100.00',
      },
    ]);
    expect(backoff.sets).toStrictEqual([
      {
        ...legacy,
        plan_exercise_id: second.id,
        intensity_mode: 'rpe',
        target_value: '9.00',
        load_mode: 'pct',
        pct_anchor: 'top_set',
        target_pct: '90.0',
        coach_note: '顶组 -10 kg',
      },
    ]);
    expect(after.body).toStrictEqual(before.body);
  });
});

const v3 = { 'X-MeetPR-Targets': '3' };
const rowKey = 'abcdeabc-1000-4000-8000-000000000001';
const otherKey = 'abcdeabc-1000-4000-8000-000000000002';
const row = { exercise_id: ids.exercise, sort_order: 1, row_key: rowKey };
const top = { ...baseSet(1), load_mode: 'rpe', target_rpe: 8 };
const dayWith = (week_number: number, ...exercises: object[]) => ({
  week_number,
  day_of_week: 1,
  sort_order: 0,
  exercises,
});
async function referencePlan() {
  const { ctx, plan } = await makePlanContext();

  const url = '/plans/' + plan.planId;
  const coach = { ...auth(ctx.coachToken), ...v3 };
  const batch = (
    upsert_days: object[],
    delete_day_ids: string[] = [],
    headers: Record<string, string> = v3,
  ) =>
    request(ctx.app)
      .post(url + '/days/batch')
      .set(auth(ctx.coachToken))
      .set(headers)
      .send({ upsert_days, delete_day_ids });
  const read = (version = '3', token = ctx.traineeToken) =>
    request(ctx.app)
      .get(url)
      .set(auth(token))
      .set(version ? { 'X-MeetPR-Targets': version } : {});
  return { ctx, plan, url, coach, batch, read };
}

it('091 creates stable plan-local keys and checks the final batch tree before deleting rows', async () => {
  const { ctx, plan, coach, batch, read } = await referencePlan();
  const create = (day: string, data: object) =>
    request(ctx.app)
      .post('/plans/days/' + day + '/exercises')
      .set(coach)
      .send(data);
  const added = await create(plan.dayId, row).expect(201);
  expect(added.body.row_key).toBe(rowKey);
  await create(plan.dayId, { ...row, row_key: rowKey.toUpperCase() }).expect(422);
  await request(ctx.app)
    .patch('/plans/exercises/' + responseId(added))
    .set(coach)
    .send({ row_key: otherKey })
    .expect(422);

  const exercise = { ...row, sets: [top] };
  await batch([dayWith(2, exercise)]).expect(422);
  await batch([dayWith(2, exercise), dayWith(3, exercise)], [plan.dayId]).expect(422);
  expect((await read()).body.days[0].exercises[1].id).toBe(added.body.id);
  const saved = await batch(
    [dayWith(1, exercise, { exercise_id: ids.exercise, sort_order: 2, sets: [top] })],
    [plan.dayId],
  ).expect(200);
  expect(saved.body.days[0].exercises[0]).toMatchObject({ row_key: rowKey });
  expect(saved.body.days[0].exercises[1].row_key).toMatch(/^[a-f0-9-]{36}$/);
  expect((await read('4')).body.days[0].exercises[0].row_key).toBe(rowKey);
  for (const version of ['2', '', '3x', '3.1'])
    expect((await read(version)).body.days[0].exercises[0]).not.toHaveProperty('row_key');
  const another = await createPublishedPlan(ctx);
  await create(another.dayId, row).expect(201);
});

const ref = { ref_row_key: rowKey, ref_set_number: 1 };
const percent = { ...baseSet(2), load_mode: 'pct', pct_anchor: 'top_set', target_pct: 92, ...ref };
const dropRef = { ...baseSet(3), load_mode: 'free_weight', top_set_drop_kg: 10, ...ref } as const;
it('091 writes references and lift overrides on create, patch and batch, clearing obsolete anchors', async () => {
  const { ctx, plan, coach, batch, read } = await referencePlan();
  const create = (data: object) => createSet(ctx, plan.planExerciseId, data).set(v3);
  const created = await create(percent).expect(201);
  expect(created.body).toMatchObject({ ...ref, pct_lift: null });
  const patch = (data: object) =>
    request(ctx.app)
      .patch('/plans/sets/' + responseId(created))
      .set(coach)
      .send(data);
  expect(
    (await patch({ pct_anchor: 'e1rm', pct_lift: 'deadlift' }).expect(200)).body,
  ).toMatchObject({ ref_row_key: null, ref_set_number: null, pct_lift: 'deadlift' });
  expect((await patch({ pct_anchor: 'top_set', ...ref }).expect(200)).body).toMatchObject({
    ...ref,
    pct_lift: null,
  });
  expect(
    (await patch({ load_mode: 'free_weight', top_set_drop_kg: 10 }).expect(200)).body,
  ).toMatchObject({ ...ref, top_set_drop_kg: '10.0', pct_anchor: null });
  expect((await patch({ top_set_drop_kg: null }).expect(200)).body).toMatchObject({
    ref_row_key: null,
    ref_set_number: null,
  });
  const lift = { ...baseSet(4), load_mode: 'pct', target_pct: 75, pct_lift: 'bench' };
  expect((await create(lift).expect(201)).body.pct_lift).toBe('bench');
  await batch([
    dayWith(2, {
      ...row,
      row_key: otherKey,
      sets: [
        percent,
        dropRef,
        lift,
        { ...percent, set_number: 5, target_pct: null, target_weight: 80 },
      ],
    }),
  ]).expect(200);
  expect((await read()).body.days[1].exercises[0].sets).toMatchObject([
    { ...ref, target_pct: '92.0' },
    { ...ref, coach_note: null, top_set_drop_kg: '10.0' },
    { pct_lift: 'bench' },
    { ...ref, target_pct: null },
  ]);
});

it('091 rejects invalid pairs, anchors, lift overrides and self references on all writes', async () => {
  const { ctx, plan, coach, batch, read } = await referencePlan();
  const id = await firstSetId(ctx, plan.planExerciseId);
  const key = (await read()).body.days[0].exercises[0].row_key as string;
  for (const bad of [
    { ...percent, ref_row_key: null },
    { ...percent, ref_set_number: null },
    { ...percent, ref_set_number: 0 },
    { ...percent, ref_set_number: 1.5 },
    { ...percent, ref_row_key: 'bad' },
    { ...top, ...ref },
    { ...percent, pct_anchor: 'one_rm' },
    { ...percent, pct_anchor: 'e1rm' },
    { ...top, pct_lift: 'bench' },
    { ...percent, pct_lift: 'bench' },
    { ...percent, ref_row_key: null, ref_set_number: null, pct_lift: 'bench' },
    { ...top, pct_lift: 'other' },
    { ...percent, ref_row_key: key.toUpperCase(), ref_set_number: 2 },
  ]) {
    const create = await createSet(ctx, plan.planExerciseId, bad).set(v3);
    const patch = await request(ctx.app)
      .patch('/plans/sets/' + id)
      .set(coach)
      .send(bad);
    const replace = await batch([dayWith(1, { ...row, row_key: key, sets: [bad] })], [plan.dayId]);
    expect([create.status, patch.status, replace.status], JSON.stringify(bad)).toEqual([
      422, 422, 422,
    ]);
  }
  const valid = await createSet(ctx, plan.planExerciseId, { ...percent, ref_row_key: key })
    .set(v3)
    .expect(201);
  await request(ctx.app)
    .patch('/plans/sets/' + responseId(valid))
    .set(coach)
    .send({ set_number: 1 })
    .expect(422);
});

it('091 resolves only the selected cross-day slot after rebuild, including filled logs', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const target = dayWith(1, {
    ...row,
    sets: [{ ...top, set_number: 7 }, top, { ...percent, ref_set_number: 1 }],
  });
  const source = dayWith(2, {
    ...row,
    row_key: otherKey,
    sets: [
      { ...percent, ref_set_number: 7 },
      { ...dropRef, ref_set_number: 7 },
    ],
  });
  const saved = await batch([target, source], [plan.dayId]).expect(200);
  const old = saved.body.days[0];
  const rebuilt = await batch([target], [old.id]).expect(200);
  const id = rebuilt.body.days[0].exercises[0].id as string;
  expect(id).not.toBe(old.exercises[0].id);
  const check = async (kg: string | null) => {
    const result = await read().expect(200);
    expect(result.body.days[0].exercises[0].sets[1].ref_actual_kg).toBeNull();
    expect(result.body.days[1].exercises[0].sets).toMatchObject([
      { ref_actual_kg: kg },
      { ref_actual_kg: kg },
    ]);
  };
  await check(null);
  const log = {
    student_id: ids.trainee,
    plan_exercise_id: id,
    exercise_id: ids.exercise,
    weight_kg: '170.50',
    reps: 3,
    completed: true,
    failed: false,
    logged_date: '2026-05-01',
  };
  await ctx.db
    .insertInto('set_logs')
    .values([
      { ...log, set_index: 0, weight_kg: '210.00' },
      { ...log, set_index: 2 },
    ])
    .execute();
  await check('170.50');
  for (const patch of [
    { failed: true },
    { completed: false },
    { weight_kg: '0' },
    { reps: 0 },
    { weight_kg: null },
    { assumed: true, filled_by: 'hold' as const },
  ]) {
    await ctx.db
      .updateTable('set_logs')
      .set({ ...log, ...patch })
      .where('set_index', '=', 2)
      .execute();
    await check('assumed' in patch ? '170.50' : null);
  }
  expect((await read('3', ctx.coachToken)).body.days[1].exercises[0].sets[0]).not.toHaveProperty(
    'ref_actual_kg',
  );
});

it('091 projects legacy student hints without miscalculating percentages or changing coach weights', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const source = {
    ...row,
    row_key: otherKey,
    sets: [
      { ...percent, coach_note: '慢下放' },
      dropRef,
      { ...percent, set_number: 4, target_weight: 140 },
      { ...percent, set_number: 5, load_mode: 'weight_range', weight_low: 130, weight_high: 145 },
      { ...percent, set_number: 6, load_mode: 'bodyweight' },
      { ...percent, set_number: 7, ref_set_number: 99 },
      { ...dropRef, set_number: 8, ref_set_number: 99 },
    ],
  };
  await batch(
    [dayWith(1, { ...row, sets: [top, percent, dropRef] }), dayWith(2, source)],
    [plan.dayId],
  ).expect(200);
  for (const version of ['2', '', 'bogus']) {
    const result = await read(version).expect(200);
    expect(JSON.stringify(result.body)).not.toMatch(
      /row_key|ref_set_number|pct_lift|ref_actual_kg/,
    );
    const [first, next] = result.body.days;
    expect(first.exercises[0].sets[1].coach_note).toBe('Competition Squat 第 1 组 × 92%');
    expect(first.exercises[0].sets[2].coach_note).toBe('Competition Squat 第 1 组 -10 kg');
    const hint = 'W1 周一 Competition Squat 第 1 组 × 92%';
    expect(next.exercises[0].sets).toMatchObject([
      {
        coach_note: '慢下放\n' + hint,
        load_mode: 'free_weight',
        target_pct: null,
        pct_anchor: null,
        intensity_mode: 'rpe',
        target_value: '10.00',
      },
      { coach_note: 'W1 周一 Competition Squat 第 1 组 -10 kg', load_mode: 'free_weight' },
      { coach_note: hint, target_weight: '140.00', load_mode: 'pct', target_pct: '92.0' },
      { coach_note: hint, load_mode: 'weight_range', weight_low: '130.00', weight_high: '145.00' },
      version === '2'
        ? { coach_note: hint, load_mode: 'bodyweight' }
        : { coach_note: '自重\n' + hint, load_mode: null },
      { coach_note: '92%' },
      { coach_note: '-10 kg' },
    ]);
  }
  const modern = (await read()).body.days[1].exercises[0].sets;
  expect(modern[0]).toMatchObject({
    coach_note: '慢下放',
    target_pct: '92.0',
    pct_anchor: 'top_set',
  });
  expect(modern[1].coach_note).toBeNull();
  expect(modern[4].load_mode).toBe('bodyweight');
  expect((await read('2', ctx.coachToken)).body.days[1].exercises[0].sets[0]).toMatchObject({
    coach_note: '慢下放',
    target_pct: '92.0',
  });
});

it('091 guards both ends, overrides, and only affected days on legacy edits', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const before = (
    await batch(
      [
        dayWith(1, { ...row, sets: [top] }),
        dayWith(2, { ...row, row_key: otherKey, sets: [percent, dropRef] }),
        dayWith(3, {
          ...row,
          row_key: undefined,
          sets: [{ ...baseSet(1), load_mode: 'pct', target_pct: 75, pct_lift: 'squat' }],
        }),
        dayWith(4, { ...row, row_key: undefined, sets: [top] }),
      ],
      [plan.dayId],
    ).expect(200)
  ).body;
  const blocked = { error: 'PLAN_TARGETS_REQUIRE_UPDATE' };
  for (const headers of [
    { ...auth(ctx.coachToken) },
    { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '2' },
  ]) {
    for (const day of before.days.slice(0, 3)) {
      const exercise = day.exercises[0];
      const exerciseUrl = '/plans/exercises/' + String(exercise.id);
      const setUrl = '/plans/sets/' + String(exercise.sets[0].id);
      await batch([], [day.id], headers).expect(409, blocked);
      await request(ctx.app)
        .patch(exerciseUrl)
        .set(headers)
        .send({ exercise_id: ids.exercise })
        .expect(409, blocked);
      await request(ctx.app)
        .patch(setUrl)
        .set(headers)
        .send({ target_reps: 4 })
        .expect(409, blocked);
      await request(ctx.app).delete(setUrl).set(headers).expect(409, blocked);
      await request(ctx.app).delete(exerciseUrl).set(headers).expect(409, blocked);
      await request(ctx.app)
        .delete('/plans/days/' + String(day.id))
        .set(headers)
        .expect(409, blocked);
    }
  }
  expect((await read('3', ctx.coachToken)).body.days).toEqual(before.days);
  await batch(
    [dayWith(4, { ...row, row_key: undefined, sets: [top] })],
    [before.days[3].id],
    {},
  ).expect(200);
  await batch([], [before.days[0].id]).expect(200);
  expect((await read()).body.days[0].exercises[0].sets[0]).toMatchObject(ref);
});

it('091 protects pending editor references on replace and delete without rewriting snapshots', async () => {
  const { ctx, url, coach } = await referencePlan();
  const path = url + '/pending-revision';
  const save = (content: object, headers: Record<string, string>) =>
    request(ctx.app).put(path).set(headers).send({ content, version: 1, content_hash: 'draft' });
  for (const fields of [ref, { pct_lift: 'squat' }, { pctLift: 'bench' }]) {
    const content = { weeks: [{ rows: [{ rowKey, ...fields, unfinished: '92.' }] }] };
    await save(content, coach).expect(200);
    for (const headers of [
      auth(ctx.coachToken),
      { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '2' },
    ]) {
      await save({}, headers).expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
      await request(ctx.app)
        .delete(path)
        .set(headers)
        .expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
    }
    expect((await request(ctx.app).get(path).set(coach)).body.content).toEqual(content);
  }
  await save({ rows: [{ row_key: rowKey, ref_row_key: null, pct_lift: null }] }, coach).expect(200);
  await save({}, auth(ctx.coachToken)).expect(200);
});

it.each(['put', 'delete'] as const)(
  '091 v2 pending-revision %s respects editor references',
  async (method) => {
    const { ctx, url, coach } = await referencePlan();
    const path = url + '/pending-revision';
    const v2 = { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '2' };
    const revision = (content: object) => ({ content, version: 1, content_hash: 'draft' });
    const segment = { reference: { rowKey: otherKey, setNumber: 2 }, pctLift: null };
    for (const [fields, blocked] of [
      [{}, false],
      [{ reference: { rowKey } }, false],
      [{ reference: { setNumber: 2 } }, false],
      [segment, true],
      [{ backoffs: [segment] }, true],
    ] as const) {
      const content = { weeks: [{ rows: [{ rowKey, ...fields }] }] };
      await request(ctx.app).put(path).set(coach).send(revision(content)).expect(200);
      const response =
        method === 'put'
          ? await request(ctx.app).put(path).set(v2).send(revision({}))
          : await request(ctx.app).delete(path).set(v2);
      if (blocked) {
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
        expect((await request(ctx.app).get(path).set(coach)).body.content).toEqual(content);
      } else {
        expect(response.status).toBe(method === 'put' ? 200 : 204);
      }
    }
  },
);

it('091 lets a dangling reference publish but guards draft cascade and keeps keys scoped per plan', async () => {
  const { ctx, coach, batch } = await referencePlan();
  const draft = await createDraftPlan(ctx);
  const url = '/plans/' + draft.id;
  await request(ctx.app)
    .post(url + '/days/batch')
    .set(coach)
    .send({ upsert_days: [dayWith(1, { ...row, row_key: otherKey, sets: [percent, dropRef] })] })
    .expect(200);
  const unrelated = await batch([dayWith(2, { ...row, sets: [top] })]).expect(200);
  await batch([], [unrelated.body.days[1].id], {}).expect(200);
  await request(ctx.app)
    .delete(url)
    .set(auth(ctx.coachToken))
    .expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
  await request(ctx.app)
    .post(url + '/publish')
    .set(coach)
    .expect(200);
  const read = await request(ctx.app).get(url).set(auth(ctx.traineeToken)).set(v3).expect(200);
  expect(read.body.days[0].exercises[0].sets[0]).toMatchObject({ ...ref, ref_actual_kg: null });
});

it('091 keeps every legacy field through migration for a published logged percentage and drop', async () => {
  const ctx = await makeContext(undefined, { beforeReferenceMigration: true });
  await sql`ALTER TABLE plan_sets ALTER COLUMN target_value TYPE TEXT`.execute(ctx.db);
  await sql`ALTER TABLE plan_sets ALTER COLUMN intensity_mode DROP NOT NULL`.execute(ctx.db);
  await sql`ALTER TABLE plan_sets ALTER COLUMN target_value DROP NOT NULL`.execute(ctx.db);
  await migrateDrops(ctx);
  const plan = await createPublishedPlan(ctx);
  const other = await ctx.db
    .insertInto('plan_exercises')
    .values({ plan_day_id: plan.dayId, exercise_id: ids.exercise, sort_order: 1 })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.db
    .insertInto('plan_sets')
    .values([
      {
        plan_exercise_id: other.id,
        set_number: 1,
        set_type: 'working',
        target_reps: 5,
        intensity_mode: 'rpe',
        target_value: '9.00',
        load_mode: 'pct',
        pct_anchor: 'top_set',
        target_pct: '92.0',
      },
      {
        plan_exercise_id: other.id,
        set_number: 2,
        set_type: 'working',
        target_reps: 5,
        intensity_mode: null,
        target_value: null,
        load_mode: 'free_weight',
        top_set_drop_kg: '10.0',
      },
    ])
    .execute();
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: plan.planExerciseId,
      exercise_id: ids.exercise,
      weight_kg: '120.00',
      reps: 5,
      completed: true,
      set_index: 0,
      logged_date: '2026-05-01',
    })
    .execute();
  const read = async (version: string) =>
    (
      await request(ctx.app)
        .get('/plans/' + plan.planId)
        .set(auth(ctx.traineeToken))
        .set(version ? { 'X-MeetPR-Targets': version } : {})
        .expect(200)
    ).body as PlanWithChildrenResponse;
  const old = await read('');
  const second = await read('2');
  await sql.raw(readFileSync('db/migrations/0111-reference-set.sql', 'utf8')).execute(ctx.db);
  expect(await read('')).toStrictEqual(old);
  expect(await read('2')).toStrictEqual(second);
  for (const exercise of second.days.flatMap((day) => day.exercises)) {
    exercise.row_key = exercise.id;
    for (const set of exercise.sets)
      Object.assign(set, {
        ref_row_key: null,
        ref_set_number: null,
        pct_lift: null,
        ref_actual_kg: null,
      });
  }
  expect(await read('3')).toStrictEqual(second);
});

it('091 returns the exercise key and structured planned sets in coach stats for v3', async () => {
  const { ctx, plan, batch } = await referencePlan();
  const body = await batch([dayWith(1, { ...row, sets: [top, percent] })], [plan.dayId]).expect(
    200,
  );
  const exercise = body.body.days[0].exercises[0];
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: exercise.id,
      exercise_id: ids.exercise,
      weight_kg: '120.00',
      reps: 5,
      completed: true,
      set_index: 0,
      logged_date: '2026-05-01',
    })
    .execute();
  const path =
    '/coach/students/' + ids.trainee + '/exercise-stats?exercise_id=' + ids.exercise + '&sets=2';
  const stats = await request(ctx.app).get(path).set(auth(ctx.coachToken)).set(v3).expect(200);
  for (const entries of [stats.body.filtered_sessions, stats.body.recent_bricks]) {
    expect(entries[0]).toMatchObject({ row_key: rowKey, planned_sets: exercise.sets });
  }
  const legacy = await request(ctx.app).get(path).set(auth(ctx.coachToken)).expect(200);
  expect(JSON.stringify(legacy.body)).not.toMatch(/row_key|ref_set_number|pct_lift/);
});

it('091 fills no inferred weight and uses an explicit fill as a later reference', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const saved = await batch(
    [
      dayWith(1, { ...row, sets: [top, percent, dropRef] }),
      dayWith(2, {
        ...row,
        row_key: otherKey,
        sets: [
          { ...percent, ref_set_number: 2 },
          { ...dropRef, ref_set_number: 3 },
        ],
      }),
    ],
    [plan.dayId],
  ).expect(200);
  const day = saved.body.days[0];
  const trainee = auth(ctx.traineeToken);
  const fill = {
    plan_exercise_id: day.exercises[0].id,
    set_index: 2,
    weight_kg: '123.50',
    reps: 5,
  };
  await request(ctx.app)
    .post('/plans/days/' + String(day.id) + '/complete')
    .set(trainee)
    .send({ fill: [fill], fill_remaining: true })
    .expect(200);
  const logs = await request(ctx.app)
    .get('/students/' + ids.trainee + '/sets?from=2020-01-01&to=2100-01-01')
    .set(trainee)
    .set('x-meetpr-caps', 'set-weight-nullable')
    .expect(200);
  expect(logs.body.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ set_index: 1, weight_kg: null, filled_by: 'hold' }),
      expect.objectContaining({ ...fill, filled_by: 'hold' }),
    ]),
  );
  expect((await read()).body.days[1].exercises[0].sets).toMatchObject([
    { ref_actual_kg: null },
    { ref_actual_kg: '123.50' },
  ]);
});

const tempo = [
  { seconds: 3, phase: '控制下降' },
  { seconds: 0, phase: '底部暂停' },
];
const tempoFields = { tempo, tempo_label: '3-0', tempo_text: '控制下降3秒，底部不停' };
const emptyTempo = { tempo: null, tempo_label: null, tempo_text: null };

it('097 creates, reads and patches tempo, distinguishing omission from clearing', async () => {
  const { ctx, plan, coach, read } = await referencePlan();
  const created = await request(ctx.app)
    .post('/plans/days/' + plan.dayId + '/exercises')
    .set(coach)
    .send({ ...row, tempo: [{ seconds: 3, phase: ' 控制下降 ' }, tempo[1]], notes: '备注' })
    .expect(201);
  expect(created.body).toMatchObject({ ...tempoFields, notes: '备注' });
  const patch = (data: object) =>
    request(ctx.app)
      .patch('/plans/exercises/' + responseId(created))
      .set(coach)
      .send(data);
  expect((await patch({ sort_order: 2 }).expect(200)).body).toMatchObject(tempoFields);
  const named = { seconds: 60, phase: '🏋'.repeat(24) };
  const unnamed = { seconds: 0, phase: null };
  const edited = await patch({
    tempo: [named, { seconds: 0, phase: '  ' }, unnamed, unnamed, unnamed],
  }).expect(200);
  expect(edited.body).toMatchObject({
    tempo: [named, unnamed, unnamed, unnamed, unnamed],
    tempo_label: '60-0-0-0-0',
  });
  expect((await read('3', ctx.coachToken)).body.days[0].exercises[1]).toMatchObject(edited.body);
  expect((await patch({ tempo: null }).expect(200)).body).toMatchObject(emptyTempo);
  expect((await read('3', ctx.coachToken)).body.days[0].exercises[1]).toMatchObject(emptyTempo);
});

it('097 rejects malformed tempo across create, patch and batch even without target fields', async () => {
  const { ctx, plan, coach, batch } = await referencePlan();
  for (const invalid of invalidTempos) {
    await request(ctx.app)
      .post('/plans/days/' + plan.dayId + '/exercises')
      .set(coach)
      .send({ ...row, tempo: invalid })
      .expect(422);
    await request(ctx.app)
      .patch('/plans/exercises/' + plan.planExerciseId)
      .set(coach)
      .send({ tempo: invalid })
      .expect(422);
    await batch(
      [dayWith(1, { exercise_id: ids.exercise, sort_order: 0, tempo: invalid, sets: [] })],
      [plan.dayId],
    ).expect(422);
  }
});

it('097 rebuild preserves tempo only for the same row and exercise, refuses ambiguous writes atomically', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const first = { ...row, sets: [top] };
  const fresh = { ...first, row_key: otherKey, sort_order: 2 };
  const saved = await batch([dayWith(1, { ...first, tempo })], [plan.dayId]).expect(200);
  expect(saved.body.days[0].exercises[0]).toMatchObject(tempoFields);
  const before = (await read('3', ctx.coachToken)).body;
  const oldId = before.days[0].id as string;
  const conflict = await batch(
    [dayWith(1, first, { ...fresh, row_key: undefined })],
    [oldId],
    {},
  ).expect(409);
  expect(conflict.body).toEqual({ error: 'PLAN_TEMPO_REQUIRES_UPDATE' });
  expect((await read('3', ctx.coachToken)).body).toStrictEqual(before);
  const kept = await batch([dayWith(1, first, fresh)], [oldId]).expect(200);
  expect(kept.body.days[0].exercises).toMatchObject([tempoFields, emptyTempo]);
  const switched = await ctx.db
    .insertInto('exercises')
    .values({
      name: 'Pause bench',
      exercise_type: 'accessory',
      muscle_groups: [],
      equipment: [],
      movement_pattern: [],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const changed = await batch(
    [dayWith(1, { ...first, exercise_id: switched.id }, { ...fresh, tempo })],
    [kept.body.days[0].id],
  ).expect(200);
  expect(changed.body.days[0].exercises).toMatchObject([emptyTempo, tempoFields]);
  const cleared = await batch(
    [dayWith(1, { ...fresh, tempo: null }, { ...first, tempo })],
    [changed.body.days[0].id],
  ).expect(200);
  expect(cleared.body.days[0].exercises).toMatchObject([tempoFields, emptyTempo]);
  const removed = await batch([dayWith(1, fresh)], [cleared.body.days[0].id]).expect(200);
  expect(removed.body.days[0].exercises).toMatchObject([{ ...emptyTempo, row_key: otherKey }]);
});

it('097 varies student responses by exact capabilities and never writes hints back through the coach', async () => {
  const { ctx, plan, batch, read } = await referencePlan();
  const saved = await batch(
    [
      dayWith(
        1,
        { ...row, notes: '原备注', tempo, sets: [top] },
        {
          ...row,
          sort_order: 2,
          row_key: otherKey,
          tempo: [{ seconds: 2, phase: null }],
          sets: [top],
        },
      ),
    ],
    [plan.dayId],
  ).expect(200);
  const old = await read('').set('X-MeetPR-Caps', 'set-weight-nullable, tempo-v2').expect(200);
  expect(old.headers.vary).toContain('X-MeetPR-Caps');
  expect(old.body.days[0].exercises).toMatchObject([
    { notes: '节奏 3-0：控制下降3秒，底部不停\n原备注' },
    { notes: '节奏 2 秒' },
  ]);
  expect(JSON.stringify(old.body)).not.toContain('"tempo');
  const en = await read().set('X-MeetPR-Locale', 'en').expect(200);
  expect(en.body.days[0].exercises[1].notes).toBe('Tempo 2s');
  const modern = await read('').set('X-MeetPR-Caps', 'set-weight-nullable, tempo').expect(200);
  expect(modern.headers.vary).toContain('X-MeetPR-Caps');
  expect(modern.headers.etag).not.toBe(old.headers.etag);
  expect(modern.body.days[0].exercises[0]).toMatchObject({ ...tempoFields, notes: '原备注' });
  const detail = (await read('3', ctx.coachToken)).body.days[0];
  expect(detail.exercises).toStrictEqual(saved.body.days[0].exercises);
  expect(detail.exercises[0]).toMatchObject({ ...tempoFields, notes: '原备注' });
  const again = await batch([detail], [detail.id]).expect(200);
  expect(again.body.days[0].exercises[0]).toMatchObject({ ...tempoFields, notes: '原备注' });
  expect(again.body.days[0].exercises[1].notes).toBeNull();
});

it('097 keeps every legacy field across migration for a logged published plan with a referenced drop', async () => {
  const ctx = await makeContext(undefined, { beforeTempoMigration: true });
  // Match pg's NUMERIC strings instead of pg-mem's numbers.
  await sql`ALTER TABLE plan_sets ALTER COLUMN target_value TYPE TEXT`.execute(ctx.db);
  await migrateDrops(ctx);
  const plan = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plan_exercises')
    .set({ row_key: rowKey, notes: '节奏 310' })
    .where('id', '=', plan.planExerciseId)
    .execute();
  const next = await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: plan.planId, week_number: 2, day_of_week: 1 })
    .returning('id')
    .executeTakeFirstOrThrow();
  const backoff = await ctx.db
    .insertInto('plan_exercises')
    .values({ plan_day_id: next.id, exercise_id: ids.exercise, row_key: otherKey })
    .returning('id')
    .executeTakeFirstOrThrow();
  const dropSet = await ctx.db
    .insertInto('plan_sets')
    .values({
      ...dropRef,
      plan_exercise_id: backoff.id,
      set_type: 'backoff',
      intensity_mode: 'rpe',
      target_value: '10',
    })
    .returning(['id', 'created_at'])
    .executeTakeFirstOrThrow();
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: plan.planExerciseId,
      exercise_id: ids.exercise,
      weight_kg: '110',
      reps: 5,
      completed: true,
      set_index: 0,
      logged_date: '2026-05-01',
    })
    .execute();
  const read = async (version: string, caps?: string) =>
    (
      await request(ctx.app)
        .get('/plans/' + plan.planId)
        .set(auth(ctx.traineeToken))
        .set('X-MeetPR-Targets', version)
        .set(caps ? { 'X-MeetPR-Caps': caps } : {})
        .expect(200)
    ).body as PlanWithChildrenResponse;

  // Pre-097 student contract. Only generated IDs and timestamps come from the fixture.
  const times = await ctx.db
    .selectFrom('plans')
    .select(['created_at', 'updated_at'])
    .where('id', '=', plan.planId)
    .executeTakeFirstOrThrow();
  const firstSet = await ctx.db
    .selectFrom('plan_sets')
    .select(['id', 'created_at'])
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .executeTakeFirstOrThrow();
  const header = {
    id: plan.planId,
    coach_id: ids.coach,
    trainee_id: ids.trainee,
    name: 'Published Block',
    // This pg-mem fixture returns DATEs at midnight UTC.
    start_date: '2026-05-01T00:00:00.000Z',
    end_date: '2026-05-28T00:00:00.000Z',
    plan_weeks: 4,
    source: 'coach',
    source_template_id: null,
    status: 'published',
    kind: 'regular',
    block_type: null,
    mesocycle_phase: null,
    training_max: null,
    tm_set_at: null,
    published_at: null,
    anchor_weekday: null,
    total_shift_days: 0,
    latest_shift: null,
    latest_shift_created_at: null,
    actual_completion_date_enabled: true,
    created_at: times.created_at.toISOString(),
    updated_at: times.updated_at.toISOString(),
  };
  const day = {
    skip: null,
    plan_id: plan.planId,
    day_of_week: 1,
    sort_order: 0,
    shifted_to_date: null,
    completed_at: null,
    actual_completion_date: null,
    completion_source: null,
    coach_date: null,
  };
  const logged = {
    id: plan.planExerciseId,
    plan_day_id: plan.dayId,
    exercise_id: ids.exercise,
    is_main_lift: true,
    sort_order: 0,
    notes: '节奏 310',
    target: null,
    has_logs: true,
  };
  const unlogged = {
    id: backoff.id,
    plan_day_id: next.id,
    exercise_id: ids.exercise,
    is_main_lift: false,
    sort_order: 0,
    notes: null,
    target: null,
    has_logs: false,
  };
  const working = {
    ...newFieldDefaults,
    id: firstSet.id,
    plan_exercise_id: plan.planExerciseId,
    set_number: 1,
    target_reps: 5,
    target_reps_max: null,
    set_type: 'working',
    intensity_mode: 'weight',
    target_value: '100.00',
    target_weight: '100.00',
    rest_seconds: null,
    coach_note: null,
    created_at: firstSet.created_at.toISOString(),
  };
  const drop = {
    ...newFieldDefaults,
    id: dropSet.id,
    plan_exercise_id: backoff.id,
    set_number: 3,
    target_reps: 5,
    target_reps_max: null,
    set_type: 'backoff',
    load_mode: 'free_weight',
    intensity_mode: 'rpe',
    target_value: '10.00',
    top_set_drop_kg: '10.0',
    rest_seconds: null,
    coach_note: 'W1 周一 Competition Squat 第 1 组 -10 kg',
    created_at: dropSet.created_at.toISOString(),
  };
  const firstDay = { ...day, id: plan.dayId, week_number: 1 };
  const secondDay = { ...day, id: next.id, week_number: 2 };
  const legacy = {
    ...header,
    days: [
      { ...firstDay, exercises: [{ ...logged, sets: [working] }] },
      { ...secondDay, exercises: [{ ...unlogged, sets: [drop] }] },
    ],
  };
  const workingV3 = {
    ...working,
    ref_actual_kg: null,
    ref_row_key: null,
    ref_set_number: null,
    pct_lift: null,
  };
  const dropV3 = {
    ...drop,
    coach_note: null,
    ref_actual_kg: '110.00',
    ref_row_key: rowKey,
    ref_set_number: 1,
    pct_lift: null,
  };
  const references = {
    ...header,
    days: [
      { ...firstDay, exercises: [{ ...logged, row_key: rowKey, sets: [workingV3] }] },
      { ...secondDay, exercises: [{ ...unlogged, row_key: otherKey, sets: [dropV3] }] },
    ],
  };
  expect(await read('1')).toStrictEqual(legacy);
  expect(await read('3')).toStrictEqual(references);
  await sql.raw(readFileSync('db/migrations/0113-plan-exercise-tempo.sql', 'utf8')).execute(ctx.db);
  const withEmptyTempo = (expected: typeof legacy | typeof references) => ({
    ...expected,
    days: expected.days.map((planDay) => ({
      ...planDay,
      exercises: planDay.exercises.map((exercise) => ({ ...exercise, ...emptyTempo })),
    })),
  });
  for (const [version, old] of [
    ['1', legacy],
    ['3', references],
  ] as const) {
    expect(await read(version)).toStrictEqual(old);
    expect(await read(version, 'tempo')).toStrictEqual(withEmptyTempo(old));
  }
  await request(ctx.app)
    .patch('/plans/exercises/' + plan.planExerciseId)
    .set(auth(ctx.coachToken))
    .set(v3)
    .send({ tempo })
    .expect(409);
  await request(ctx.app)
    .post('/plans/' + plan.planId + '/days/batch')
    .set(auth(ctx.coachToken))
    .set(v3)
    .send({
      delete_day_ids: [plan.dayId],
      upsert_days: [dayWith(1, { ...row, tempo, sets: [top] })],
    })
    .expect(409);
  expect(await read('3', 'tempo')).toStrictEqual(withEmptyTempo(references));
});

it('097 phase history is coach-only, newest named entry per exercise and length, ordered across plan statuses', async () => {
  const ctx = await makeContext();
  const history = (token = ctx.coachToken) =>
    request(ctx.app).get('/coach/tempo-phases').set(auth(token));
  await history(ctx.traineeToken).expect(403);
  const examples = [
    ['completed', ['旧', null]],
    ['published', ['下降']],
    ['draft', [null, '锁定']],
    ['published', [null, null]],
    ['completed', ['下降', '暂停', '站起']],
  ] as const;
  const plans = [];
  for (const [index, [status, phases]] of examples.entries()) {
    const plan = await createPublishedPlan(ctx);
    plans.push(plan);
    await ctx.db
      .updateTable('plans')
      .set({ status, updated_at: new Date(Date.UTC(2026, 0, index + 1)) })
      .where('id', '=', plan.planId)
      .execute();
    await ctx.db
      .updateTable('plan_exercises')
      .set({ tempo: JSON.stringify(phases.map((phase) => ({ seconds: 1, phase }))) })
      .where('id', '=', plan.planExerciseId)
      .execute();
  }
  const own = [
    { exercise_id: ids.exercise, count: 3, phases: ['下降', '暂停', '站起'] },
    { exercise_id: ids.exercise, count: 2, phases: [null, '锁定'] },
    { exercise_id: ids.exercise, count: 1, phases: ['下降'] },
  ];
  expect((await history().expect(200)).body).toStrictEqual({ items: own });
  expect((await history(ctx.otherCoachToken).expect(200)).body).toStrictEqual({ items: [] });
  const published = plans[1];
  if (!published) throw new Error('Missing published plan');
  await request(ctx.app)
    .patch('/plans/exercises/' + published.planExerciseId)
    .set(auth(ctx.coachToken))
    .set(v3)
    .send({ tempo: [{ seconds: 0, phase: '起身' }] })
    .expect(200);
  expect((await history()).body.items[0]).toStrictEqual({
    exercise_id: ids.exercise,
    count: 1,
    phases: ['起身'],
  });
});

it('097 returns at most 200 phase groups even when more exercises have named phases', async () => {
  const ctx = await makeContext();
  const plan = await createPublishedPlan(ctx);
  const exercises = await ctx.db
    .insertInto('exercises')
    .values(
      Array.from({ length: 41 }, (_, index) => ({
        name: 'Pause ' + String(index),
        exercise_type: 'accessory' as const,
        muscle_groups: [],
        equipment: [],
        movement_pattern: [],
      })),
    )
    .returning('id')
    .execute();
  await ctx.db
    .insertInto('plan_exercises')
    .values(
      exercises.flatMap(({ id }) =>
        Array.from({ length: 5 }, (_, index) => ({
          plan_day_id: plan.dayId,
          exercise_id: id,
          tempo: JSON.stringify(
            [...Array<null>(index).fill(null), '停留'].map((phase) => ({ seconds: 1, phase })),
          ),
        })),
      ),
    )
    .execute();
  const response = await request(ctx.app)
    .get('/coach/tempo-phases')
    .set(auth(ctx.coachToken))
    .expect(200);
  expect(response.body.items).toHaveLength(200);
  expect(response.body.items[4]).toMatchObject({
    count: 5,
    phases: [null, null, null, null, '停留'],
  });
});

it('097 advances the plan version even if the tempo writer started before the previous save', async () => {
  const { ctx, plan, coach, read } = await referencePlan();
  const previous = new Date('2099-01-01T00:00:00.000Z');
  await ctx.db
    .updateTable('plans')
    .set({ updated_at: previous })
    .where('id', '=', plan.planId)
    .execute();
  await request(ctx.app)
    .patch('/plans/exercises/' + plan.planExerciseId)
    .set(coach)
    .send({ tempo })
    .expect(200);
  const current = (await read('3', ctx.coachToken)).body as PlanWithChildrenResponse;
  expect(Date.parse(current.updated_at)).toBeGreaterThan(previous.getTime());
});

it('097 protects tempo on DELETE unless the coach sends the exact capability', async () => {
  const { ctx, plan, coach, read } = await referencePlan();
  const created = await request(ctx.app)
    .post('/plans/days/' + plan.dayId + '/exercises')
    .set(coach)
    .send({ ...row, tempo })
    .expect(201);
  const remove = (id: string) =>
    request(ctx.app)
      .delete('/plans/exercises/' + id)
      .set(coach);
  const before = (await read('3', ctx.coachToken)).body;
  const conflict = { error: 'PLAN_TEMPO_REQUIRES_UPDATE' };
  await remove(responseId(created)).expect(409, conflict);
  await remove(responseId(created)).set('X-MeetPR-Caps', 'tempo-v2').expect(409, conflict);
  expect((await read('3', ctx.coachToken)).body).toStrictEqual(before);
  await remove(responseId(created)).set('X-MeetPR-Caps', 'set-weight-nullable, tempo').expect(204);
  await remove(plan.planExerciseId).expect(204);
});

it('097 clears omitted tempo only when PATCH changes the exercise identity', async () => {
  const { ctx, plan, coach, read } = await referencePlan();
  const otherId = 'abcdefab-1000-4000-8000-000000000001';
  await ctx.db
    .insertInto('exercises')
    .values({
      id: otherId,
      name: 'Pause squat',
      exercise_type: 'accessory',
      muscle_groups: [],
      equipment: [],
      movement_pattern: [],
    })
    .execute();
  const patch = (data: object) =>
    request(ctx.app)
      .patch('/plans/exercises/' + plan.planExerciseId)
      .set(coach)
      .send(data)
      .expect(200);
  expect((await patch({ exercise_id: otherId, tempo })).body).toMatchObject(tempoFields);
  expect((await patch({ exercise_id: otherId })).body).toMatchObject(tempoFields);
  expect((await patch({ exercise_id: otherId.toUpperCase() })).body).toMatchObject(tempoFields);
  const before = (await read('3', ctx.coachToken)).body.updated_at as string;
  expect((await patch({ exercise_id: ids.exercise })).body).toMatchObject(emptyTempo);
  const after = (await read('3', ctx.coachToken)).body as PlanWithChildrenResponse;
  expect(after.days[0]?.exercises[0]).toMatchObject({ exercise_id: ids.exercise, ...emptyTempo });
  expect(Date.parse(after.updated_at)).toBeGreaterThan(Date.parse(before));
});

it('097 advances updated_at only for a different tempo value, ignoring JSON key order', async () => {
  const { ctx, plan, coach, read } = await referencePlan();
  // PostgreSQL JSONB can return keys in a different order from the parsed PATCH.
  await ctx.db
    .updateTable('plan_exercises')
    .set({
      tempo: JSON.stringify([
        { phase: '控制下降', seconds: 3 },
        { phase: '底部暂停', seconds: 0 },
      ]),
    })
    .where('id', '=', plan.planExerciseId)
    .execute();
  const version = async () =>
    Date.parse((await read('3', ctx.coachToken)).body.updated_at as string);
  const save = async (data: object) => {
    await request(ctx.app)
      .patch('/plans/exercises/' + plan.planExerciseId)
      .set(coach)
      .send(data)
      .expect(200);
    return version();
  };
  const initial = await version();
  expect(await save({ tempo, notes: '备注' })).toBe(initial);
  const changed = await save({ tempo: [{ seconds: 3, phase: '下降' }, tempo[1]] });
  expect(changed).toBeGreaterThan(initial);
  const cleared = await save({ tempo: null });
  expect(cleared).toBeGreaterThan(changed);
  expect(await save({ tempo: null })).toBe(cleared);
});
