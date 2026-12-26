import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';
import { supertestApp } from '../helpers/supertest';

const template = {
  name: '准备',
  families: ['all'],
  content: { items: [{ kind: 'heading', text: '活动' }] },
};
const path = '/warmup-templates';
const caps = { 'X-MeetPR-Caps': 'tempo, warmup ,other' };

async function setup(v2 = true, beforeWarmupMigration = false) {
  const ctx = await makeContext(undefined, {
    beforeWarmupMigration,
    config: { DAY_COMPLETION_V2_ENABLED: v2, PLAN_REST_DAYS_ENABLED: true, PUSH_ENABLED: true },
  });
  onTestFinished(() => ctx.db.destroy());
  const api = supertestApp(ctx.app);
  const { db } = ctx;
  const coach = auth(ctx.coachToken);
  const student = auth(ctx.traineeToken);
  const modern = { ...student, ...caps };
  const plan = await createPublishedPlan(ctx);
  const url = '/plans/' + plan.planId;
  const get = (headers: Record<string, string> = modern) => api.get(url).set(headers);
  const add = async (data: object = template) =>
    (await api.post(path).set(coach).send(data).expect(201)).body as {
      id: string;
      updated_at: string;
    };
  const complete = (id = plan.dayId, headers = student) =>
    api.post('/plans/days/' + id + '/warmup/complete').set(headers);
  async function day(n: number) {
    const row = await db
      .insertInto('plan_days')
      .values({ plan_id: plan.planId, week_number: 1, day_of_week: n })
      .returning('id')
      .executeTakeFirstOrThrow();
    const exercise = await db
      .insertInto('plan_exercises')
      .values({ plan_day_id: row.id, exercise_id: ids.exercise })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('plan_sets')
      .values({
        plan_exercise_id: exercise.id,
        set_number: 1,
        target_reps: 3,
        intensity_mode: 'weight',
        target_value: '100',
        set_type: 'working',
      })
      .execute();
    return { id: row.id, exercise: exercise.id };
  }
  return { ctx, api, db, coach, student, modern, plan, url, get, add, complete, day };
}

it('projects coach and opted-in student trees, deduplicates content and revalidates ETags without touching plan version', async () => {
  const { get, student, coach, api, add, day } = await setup();
  await day(2);
  const legacy = (await get(student).expect(200)).body;
  const a = await add({ ...template, families: ['squat'] });
  const b = await add({ ...template, families: ['bench'] });
  await get(student).expect(200, legacy);
  await get({ ...student, 'X-MeetPR-Caps': 'warmups' }).expect(200, legacy);
  const first = await get().expect(200);
  const key = first.body.days[0].warmup.keys[0] as string;
  expect(first.body.warmup_contents).toEqual({
    [key]: { name: template.name, ...template.content },
  });
  for (const row of first.body.days) {
    expect(row.warmup).toEqual({ keys: [key], done_at: null });
    expect(row).not.toHaveProperty('warmup_overrides');
    expect(row).not.toHaveProperty('warmup_frozen');
  }
  const editor = (await get(coach).expect(200)).body;
  expect(editor.warmup_contents).toEqual({});
  expect(editor.days[0]).toMatchObject({
    warmup: null,
    warmup_frozen: false,
    warmup_overrides: null,
  });
  await get().set('If-None-Match', String(first.headers.etag)).expect(304);
  await api
    .put(path + '/' + a.id)
    .set(coach)
    .send({ ...template, name: '新', expected_updated_at: a.updated_at })
    .expect(200);
  const next = await get().set('If-None-Match', String(first.headers.etag)).expect(200);
  expect(next.body.updated_at).toBe(legacy.updated_at);
  expect(Object.values(next.body.warmup_contents)).toEqual([{ name: '新', ...template.content }]);
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  await api
    .delete(path + '/' + b.id)
    .set(coach)
    .expect(204);
  expect((await get().expect(200)).body.days[0].warmup).toBeNull();
});

it('completes once under concurrent requests, preserves names on rename and deletion, and allows early or late taps', async () => {
  const { api, db, coach, plan, get, add, complete, day } = await setup();
  const future = await day(2);
  const id = randomUUID();
  await db
    .insertInto('exercises')
    .values({
      id,
      name: '自建',
      name_en: 'First',
      exercise_type: 'accessory',
      created_by_coach_id: ids.coach,
      muscle_groups: [],
      equipment: [],
    })
    .execute();
  const item = { kind: 'exercise', exercise_id: id, volume: '', note: null };
  await add({ ...template, content: { items: [item] } });
  await db
    .updateTable('exercises')
    .set({ name: '改名', name_en: 'Now' })
    .where('id', '=', id)
    .execute();
  const [first, second] = await Promise.all([complete().expect(200), complete().expect(200)]);
  expect(first.body).toEqual(second.body);
  expect(first.body.warmup.done_at).toEqual(expect.any(String));
  const key = first.body.warmup.keys[0] as string;
  expect(first.body.warmup_contents[key].items).toEqual([
    { ...item, name: '改名', name_en: 'Now' },
  ]);
  await db.deleteFrom('exercises').where('id', '=', id).execute();
  const stored = (await api.get(path).set(coach).expect(200)).body[0];
  expect(stored.content.items).toEqual([{ ...item, name: '自建', name_en: 'First' }]);
  await complete().expect(200, first.body);
  const editor = (await get(coach).expect(200)).body;
  expect(editor.days[0]).toMatchObject({ warmup: first.body.warmup, warmup_frozen: true });
  expect(editor.warmup_contents).toEqual(first.body.warmup_contents);
  await db
    .updateTable('plans')
    .set({ start_date: '2099-01-01', end_date: '2099-01-28' })
    .where('id', '=', plan.planId)
    .execute();
  const early = (await complete(future.id).expect(200)).body;
  expect(Object.values(early.warmup_contents)).toEqual([
    { name: template.name, ...stored.content },
  ]);
});

it('rejects absent warmup, foreign student, rest, placeholder and draft without writing a day row', async () => {
  const { db, ctx, plan, add, complete } = await setup();
  await complete().expect(409, { error: 'WARMUP_NOT_AVAILABLE' });
  await add();
  await complete(plan.dayId, auth(ctx.otherStudentToken)).expect(403, {
    error: 'NOT_PLAN_STUDENT',
  });
  for (const patch of [{ is_rest: true }, { is_rest: false, is_placeholder: true }]) {
    await db.updateTable('plan_days').set(patch).execute();
    await complete().expect(409, { error: 'PLAN_DAY_REST' });
  }
  await db.updateTable('plans').set({ status: 'draft' }).execute();
  await complete().expect(409, { error: 'PLAN_NOT_ACTIVE' });
  expect(await db.selectFrom('plan_day_warmups').selectAll().execute()).toEqual([]);
});

const logBody = { weight_kg: '100', reps: 5, completed: true, set_index: 0 };
it.each([true, false])(
  'freezes at the first real log independently of automatic completion (v2=%s)',
  async (v2) => {
    const { api, db, plan, add, coach, modern, get, day, complete } = await setup(v2);
    const next = await day(2);
    const a = await add();
    await api
      .post('/sets/log')
      .set(modern)
      .send({ ...logBody, plan_exercise_id: plan.planExerciseId })
      .expect(201);
    await api
      .put(path + '/' + a.id)
      .set(coach)
      .send({ ...template, name: '新', expected_updated_at: a.updated_at })
      .expect(200);
    const result = (await get().expect(200)).body;
    const [one, two] = result.days;
    expect(one.completion_source).toBe(v2 ? 'auto' : null);
    expect(result.warmup_contents[one.warmup.keys[0]].name).toBe('准备');
    expect(result.warmup_contents[two.warmup.keys[0]].name).toBe('新');
    await api
      .delete(path + '/' + a.id)
      .set(coach)
      .expect(204);
    expect((await get().expect(200)).body.days[1].warmup).toBeNull();
    const done = await complete().expect(200);
    expect(done.body.warmup.keys).toEqual(one.warmup.keys);
    await api
      .post('/sets/log')
      .set(modern)
      .send({ ...logBody, plan_exercise_id: next.exercise })
      .expect(201);
    expect(await db.selectFrom('plan_day_warmups').select('plan_day_id').execute()).toEqual([
      { plan_day_id: plan.dayId },
    ]);
  },
);

it('freezes manual completion before system fills and retains done_at on undo', async () => {
  const { api, plan, add, coach, modern, get, complete } = await setup();
  const a = await add();
  const route = '/plans/days/' + plan.dayId + '/complete';
  await api.post(route).set(modern).send({ fill_remaining: true }).expect(200);
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  const done = (await complete().expect(200)).body;
  await api.delete(route).set(modern).expect(204);
  expect((await get().expect(200)).body.days[0]).toMatchObject({
    warmup: done.warmup,
    completed_at: null,
  });
  await complete().expect(200, done);
});

it('keeps a student-added first log frozen through silent completion and log deletion, never backfills an old log', async () => {
  const { api, db, plan, coach, student, modern, day, add, get, complete } = await setup();
  const second = await day(2);
  const third = await day(3);
  await db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: second.exercise,
      set_number: 2,
      target_reps: 3,
      intensity_mode: 'weight',
      target_value: '80',
      set_type: 'working',
    })
    .execute();
  const a = await add();
  const added = await api
    .post('/sets/log')
    .set(modern)
    .send({
      ...logBody,
      plan_day_id: plan.dayId,
      exercise_id: ids.exercise,
      logged_date: '2026-05-01',
    })
    .expect(201);
  await api
    .post('/sets/log')
    .set(student)
    .set('X-MeetPR-Caps', 'no-warmup')
    .send({ ...logBody, plan_exercise_id: second.exercise })
    .expect(201);
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  await add({ ...template, name: '新' });
  await api
    .post('/sets/log')
    .set(modern)
    .send({ ...logBody, plan_exercise_id: third.exercise })
    .expect(201);
  const editor = (await get(coach).expect(200)).body;
  expect(editor.days[0].completion_source).toBe('silent');
  expect(editor.warmup_contents[editor.days[0].warmup.keys[0]].name).toBe('准备');
  expect(editor.days[1]).toMatchObject({
    warmup: null,
    warmup_frozen: true,
    completion_source: 'silent',
  });
  await complete(second.id).expect(409);
  const done = (await complete().expect(200)).body;
  await api
    .delete('/sets/' + String(added.body.id))
    .set(student)
    .expect(204);
  await complete().expect(200, done);
});

it('does not freeze imports, uncapped manual completion or its fills', async () => {
  const { api, db, coach, student, plan, add, get, url, day, complete } = await setup();
  await add();
  await db.updateTable('plans').set({ start_date: '2000-01-03', end_date: '2000-01-30' }).execute();
  await api
    .post(url + '/imported-history')
    .set(coach)
    .set(caps)
    .send({ confirm: true })
    .expect(200);
  const next = await day(2);
  await api
    .post('/plans/days/' + next.id + '/complete')
    .set(student)
    .send({ fill_remaining: true })
    .expect(200);
  await complete(plan.dayId).expect(409);
  await complete(next.id).expect(409);
  expect((await get().expect(200)).body.warmup_contents).toEqual({});
  expect(await db.selectFrom('plan_day_warmups').selectAll().execute()).toEqual([]);
});

const replacement = {
  week_number: 1,
  day_of_week: 1,
  sort_order: 0,
  exercises: [
    {
      exercise_id: ids.exercise,
      sort_order: 0,
      notes: '重排',
      sets: [
        {
          set_number: 1,
          target_reps: 6,
          intensity_mode: 'weight',
          target_value: '80',
          set_type: 'working',
        },
      ],
    },
  ],
};
const adjust = (id: string) => ({ added: [id], removed: [], order: [id] });
const change = (day_id: string, warmup_overrides: unknown) => ({ day_id, warmup_overrides });

it('saves only day_warmups without changing exercise ids or pushing, clears null and skips started days', async () => {
  const { db, api, add, url, plan, coach, get, student, day } = await setup(false);
  const a = await add({ ...template, families: [] });
  const second = await day(2);
  const third = await day(3);
  const before = (await get(coach).expect(200)).body;
  const overrides = adjust(a.id);
  const batch = (rows: object[]) =>
    api
      .post(url + '/days/batch')
      .set(coach)
      .send({ day_warmups: rows });
  const saved = (await batch([change(plan.dayId, overrides)]).expect(200)).body;
  expect(Date.parse(saved.updated_at)).toBeGreaterThan(Date.parse(before.updated_at));
  expect(saved.days[0].warmup_overrides).toEqual(overrides);
  expect(saved.days[0].exercises).toEqual(before.days[0].exercises);
  expect((await get().expect(200)).body.days[0].warmup.keys).toHaveLength(1);
  expect(await db.selectFrom('notification_outbox').selectAll().execute()).toEqual([]);
  await api
    .post('/sets/log')
    .set(student)
    .send({ ...logBody, plan_exercise_id: second.exercise })
    .expect(201);
  await api
    .post('/plans/days/' + third.id + '/complete')
    .set(student)
    .expect(200);
  const cleared = (
    await batch([
      change(plan.dayId, null),
      change(second.id, overrides),
      change(third.id, overrides),
    ]).expect(200)
  ).body;
  expect(cleared.days.map((row: { warmup_overrides: unknown }) => row.warmup_overrides)).toEqual([
    null,
    null,
    null,
  ]);
  expect(cleared.days[1].warmup_frozen).toBe(true);
  expect(cleared.days[2].warmup_frozen).toBe(true);
});

it('reparents the entire row on legacy rebuild after warmup alone, retaining the snapshot through changed exercises and stale edits', async () => {
  const { api, db, coach, add, plan, url, get, complete } = await setup();
  const a = await add({ ...template, families: [] });
  const overrides = adjust(a.id);
  const batch = (body: object) =>
    api
      .post(url + '/days/batch')
      .set(coach)
      .send(body);
  await batch({ day_warmups: [change(plan.dayId, overrides)] }).expect(200);
  const done = (await complete().expect(200)).body;
  const before = await db.selectFrom('plan_day_warmups').selectAll().executeTakeFirstOrThrow();
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  const accessory = await db
    .insertInto('exercises')
    .values({ name: 'Pull', exercise_type: 'accessory', muscle_groups: [], equipment: [] })
    .returning('id')
    .executeTakeFirstOrThrow();
  const updated = {
    ...replacement,
    exercises: [{ ...replacement.exercises[0], exercise_id: accessory.id }],
  };
  const next = (await batch({ delete_day_ids: [plan.dayId], upsert_days: [updated] }).expect(200))
    .body.days[0];
  expect(next.id).not.toBe(plan.dayId);
  expect(next.exercises[0].exercise_id).toBe(accessory.id);
  expect(next).toMatchObject({
    warmup_overrides: overrides,
    warmup_frozen: true,
    warmup: done.warmup,
  });
  expect(await db.selectFrom('plan_day_warmups').selectAll().execute()).toEqual([
    { ...before, plan_day_id: next.id },
  ]);
  const stale = (
    await batch({
      delete_day_ids: [next.id],
      upsert_days: [{ ...replacement, reset_date: true, warmup_overrides: null }],
    }).expect(200)
  ).body.days[0];
  expect(stale.warmup_overrides).toEqual(overrides);
  const detail = (await get().expect(200)).body;
  expect(detail.warmup_contents).toEqual(done.warmup_contents);
  expect(detail.days[0].warmup).toEqual(done.warmup);
  await complete(stale.id).expect(200, done);
});

it('keeps live overrides by week and weekday, supports explicit replacement, empty normalization and placeholder refill', async () => {
  const { api, db, coach, plan, add, url } = await setup();
  const a = await add();
  const overrides = { added: [randomUUID()], removed: [a.id], order: null };
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  const batch = (delete_day_ids: string[], upsert_days: object[]) =>
    api
      .post(url + '/days/batch?allow_empty_training_days=true')
      .set(coach)
      .send({ delete_day_ids, upsert_days });
  const first = (
    await batch([plan.dayId], [{ ...replacement, warmup_overrides: overrides }]).expect(200)
  ).body.days[0];
  expect(first.warmup_overrides).toEqual(overrides);
  const second = (
    await batch([first.id], [{ ...replacement, week_number: 2 }, replacement]).expect(200)
  ).body.days;
  expect(second[0].warmup_overrides).toEqual(overrides);
  expect(second[1].warmup_overrides).toBeNull();
  const empty = { added: [], removed: [], order: [] };
  const cleared = (
    await batch([second[0].id], [{ ...replacement, warmup_overrides: empty }]).expect(200)
  ).body.days[0];
  expect(cleared.warmup_overrides).toBeNull();
  const placeholder = await db
    .insertInto('plan_days')
    .values({ plan_id: plan.planId, week_number: 1, day_of_week: 2, is_placeholder: true })
    .returning('id')
    .executeTakeFirstOrThrow();
  const filled = (
    await batch(
      [placeholder.id],
      [{ ...replacement, day_of_week: 2, warmup_overrides: overrides }],
    ).expect(200)
  ).body.days[1];
  expect(filled).toMatchObject({ id: placeholder.id, warmup_overrides: overrides });
});

it('rejects foreign days atomically, foreign template references and malformed override arrays', async () => {
  const { api, ctx, url, coach, plan, get } = await setup();
  const other = await createPublishedPlan(ctx, ids.otherCoach);
  const foreign = (await api.post(path).set(auth(ctx.otherCoachToken)).send(template).expect(201))
    .body.id as string;
  const before = (await get(coach).expect(200)).body;
  const batch = (rows: object[]) =>
    api
      .post(url + '/days/batch')
      .set(coach)
      .send({ day_warmups: rows, plan_patch: { name: 'forbidden' } });
  await batch([change(plan.dayId, adjust(randomUUID())), change(other.dayId, null)]).expect(404, {
    error: 'PLAN_NOT_FOUND',
  });
  const id = randomUUID();
  for (const key of ['added', 'removed', 'order']) {
    for (const ids of [
      [foreign],
      [id, id.toUpperCase()],
      ['not-uuid'],
      Array.from({ length: 101 }, () => randomUUID()),
    ]) {
      await batch([change(plan.dayId, { ...adjust(id), [key]: ids })]).expect(422);
    }
  }
  await api
    .post(url + '/days/batch')
    .set(coach)
    .send({ upsert_days: [{ ...replacement, warmup_overrides: adjust(foreign) }] })
    .expect(422);
  await get(coach).expect(200, before);
});

it('counts usage on effective dates across published students only, respecting overrides, freezes, history and restoration', async () => {
  const { ctx, db, coach, student, api, add, url, plan, day, complete } = await setup(false);
  const a = await add({ ...template, families: ['squat'] });
  const usage = () => api.get(path + '/' + a.id + '/usage').set(coach);
  const second = await day(2);
  const third = await day(3);
  const fourth = await day(4);
  const fifth = await day(5);
  const extra = await createPublishedPlan(ctx, ids.coach, ids.otherStudent);
  const draft = await createPublishedPlan(ctx);
  await createPublishedPlan(ctx, ids.otherCoach);
  await db.updateTable('plans').set({ start_date: '2099-01-01', end_date: '2099-01-28' }).execute();
  await db.updateTable('plans').set({ status: 'draft' }).where('id', '=', draft.planId).execute();
  await usage().expect(200, { days: 6 });
  await db
    .updateTable('plans')
    .set({ start_date: '2000-01-01', end_date: '2000-01-28' })
    .where('id', '=', extra.planId)
    .execute();
  await usage().expect(200, { days: 5 });
  await db
    .insertInto('plan_day_shifts')
    .values({
      batch_id: randomUUID(),
      plan_day_id: extra.dayId,
      student_id: ids.otherStudent,
      shifted_to_date: '2099-02-08',
    })
    .execute();
  await usage().expect(200, { days: 6 });
  await complete().expect(200);
  await api
    .post('/sets/log')
    .set(student)
    .send({ ...logBody, plan_exercise_id: second.exercise })
    .expect(201);
  await api
    .post('/plans/days/' + third.id + '/complete')
    .set(student)
    .expect(200);
  await api
    .post(url + '/days/batch')
    .set(coach)
    .send({ day_warmups: [change(fourth.id, { added: [], removed: [a.id], order: null })] })
    .expect(200);
  await usage().expect(200, { days: 2 });
  await db.updateTable('plan_days').set({ is_rest: true }).where('id', '=', fifth.id).execute();
  await usage().expect(200, { days: 1 });
  await api
    .delete(path + '/' + a.id)
    .set(coach)
    .expect(204);
  await usage().expect(200, { days: 0 });
  await api
    .post(path + '/' + a.id + '/restore')
    .set(coach)
    .expect(200);
  await usage().expect(200, { days: 1 });
  expect(
    await db
      .selectFrom('plan_day_warmups')
      .select('plan_day_id')
      .where('plan_day_id', '=', plan.dayId)
      .execute(),
  ).toHaveLength(1);
});

it('preserves the full pre-0114 student tree with completed, partial, referenced back-off and moved days', async () => {
  const { api, db, coach, plan, student, get, day, add, complete } = await setup(false, true);
  await sql.raw(readFileSync('db/migrations/0109-top-set-drop.sql', 'utf8')).execute(db);
  const partial = await day(2);
  const untouched = await day(3);
  const rowKey = randomUUID();
  await db
    .updateTable('plan_exercises')
    .set({ row_key: rowKey })
    .where('id', '=', plan.planExerciseId)
    .execute();
  await db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: partial.exercise,
      set_number: 2,
      set_type: 'backoff',
      target_reps: 5,
      intensity_mode: 'rpe',
      target_value: '10',
      load_mode: 'free_weight',
      top_set_drop_kg: '10',
      ref_row_key: rowKey,
      ref_set_number: 1,
      rest_seconds: null,
    })
    .execute();
  await db
    .insertInto('plan_day_shifts')
    .values({
      batch_id: randomUUID(),
      plan_day_id: untouched.id,
      shifted_to_date: '2026-05-06',
      student_id: ids.trainee,
    })
    .execute();
  for (const id of [plan.planExerciseId, partial.exercise])
    await api
      .post('/sets/log')
      .set(student)
      .send({ ...logBody, plan_exercise_id: id })
      .expect(201);
  await api
    .post('/plans/days/' + plan.dayId + '/complete')
    .set(student)
    .expect(200);
  const v3 = { ...student, 'X-MeetPR-Targets': '3' };
  const before = (await get(student).expect(200)).body;
  const references = (await get(v3).expect(200)).body;
  expect(references.days[1].exercises[0].sets[1]).toMatchObject({
    ref_row_key: rowKey,
    top_set_drop_kg: '10.0',
    ref_actual_kg: '100.00',
  });
  expect(references.days[2].shifted_to_date).toBe('2026-05-06');
  await sql.raw(readFileSync('db/migrations/0114-warmup-templates.sql', 'utf8')).execute(db);
  await add();
  await get(student).expect(200, before);
  await get(v3).expect(200, references);
  const opted = (await get({ ...v3, 'X-MeetPR-Caps': 'warmup' }).expect(200)).body;
  expect(opted.days[0].warmup).toBeNull();
  expect(opted.days[1].warmup).toBeNull();
  expect(opted.days[2].warmup.keys).toHaveLength(1);
  expect(
    (await get(coach).expect(200)).body.days.map(
      (row: { warmup_frozen: boolean }) => row.warmup_frozen,
    ),
  ).toEqual([true, true, false]);
  await complete(partial.id).expect(409);
  await api
    .post('/sets/log')
    .set(v3)
    .set(caps)
    .send({ ...logBody, plan_exercise_id: partial.exercise, set_index: 1 })
    .expect(201);
  await complete(partial.id).expect(409);
});

it('leaves day and week progress, ledger, e1RM, volume, PRs, coach overview, alerts and pushes unchanged', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T10:00:00Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { db, api, coach, student, plan, day, add, get, complete } = await setup();
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(db);
  const today = new Date().toISOString().slice(0, 10);
  await db.updateTable('plans').set({ start_date: today, end_date: today }).execute();
  const next = await day(2);
  const last = await day(3);
  await api
    .post('/sets/log')
    .set(student)
    .send({ ...logBody, plan_exercise_id: plan.planExerciseId })
    .expect(201);
  await api
    .post('/sets/log')
    .set(student)
    .send({ ...logBody, plan_exercise_id: next.exercise, completed: false, failed: true, reps: 0 })
    .expect(201);
  await add();
  const read = async (route: string) =>
    (await api.get(route).set(coach).expect(200)).body as unknown;
  const stats = '/coach/students/' + ids.trainee + '/exercise-stats';
  const snapshot = async () => {
    const tree = (await get(student).expect(200)).body;
    const week = tree.days.filter((row: { week_number: number }) => row.week_number === 1) as {
      completed_at: string | null;
    }[];
    return {
      tree,
      weekCompletion: week.filter((row) => row.completed_at).length / week.length,
      handoff: await read('/students/' + ids.trainee + '/plan-handoff'),
      stats: await read(stats),
      prs: await read(stats + '?exercise_id=' + ids.exercise),
      overview: await read('/coach/overview-alerts'),
      signals: await read('/coach/signals'),
      ledger: await db.selectFrom('training_sessions').selectAll().execute(),
      events: await db.selectFrom('student_events').selectAll().execute(),
      outbox: await db.selectFrom('notification_outbox').selectAll().execute(),
    };
  };
  const before = await snapshot();
  expect(before.weekCompletion).toBe(2 / 3);
  expect(before.ledger.length).toBeGreaterThan(0);
  expect(before.stats).toMatchObject({ e1rm: { squat: { value: '116.67' } } });
  await complete(last.id).expect(200);
  expect(await snapshot()).toStrictEqual(before);
});

it.each(['completion', 'student-added log'])(
  'protects a pre-launch %s from a legacy same-slot rebuild',
  async (kind) => {
    const { api, plan, student, coach, url, add, get } = await setup(false);
    if (kind === 'completion')
      await api
        .post('/plans/days/' + plan.dayId + '/complete')
        .set(student)
        .expect(200);
    else
      await api
        .post('/sets/log')
        .set(student)
        .send({
          ...logBody,
          exercise_id: ids.exercise,
          plan_day_id: plan.dayId,
          logged_date: '2026-05-01',
        })
        .expect(201);
    await add();
    const before = (await get().expect(200)).body;
    expect(before.days[0].warmup).toBeNull();
    await api
      .post(url + '/days/batch')
      .set(coach)
      .send({ delete_day_ids: [plan.dayId], upsert_days: [replacement] })
      .expect(409, { error: 'DAY_HISTORY_IMMUTABLE', details: { day_ids: [plan.dayId] } });
    await get().expect(200, before);
  },
);

it('orders live and frozen keys after restore, moves shifts with overrides and ignores deleted references', async () => {
  const { add, api, db, url, coach, plan, get, complete } = await setup();
  const first = await add();
  const second = await add({ ...template, name: '手动', families: [] });
  const order = { added: [second.id], removed: [], order: [second.id] };
  await db
    .insertInto('plan_day_shifts')
    .values({
      batch_id: randomUUID(),
      plan_day_id: plan.dayId,
      student_id: ids.trainee,
      shifted_to_date: '2026-05-04',
    })
    .execute();
  const batch = (body: object) =>
    api
      .post(url + '/days/batch')
      .set(coach)
      .send(body);
  await batch({ day_warmups: [change(plan.dayId, order)] }).expect(200);
  await api
    .delete(path + '/' + second.id)
    .set(coach)
    .expect(204);
  const hidden = (await get().expect(200)).body;
  expect(hidden.days[0].warmup.keys).toHaveLength(1);
  expect(hidden.warmup_contents[hidden.days[0].warmup.keys[0]].name).toBe(template.name);
  await api
    .post(path + '/' + second.id + '/restore')
    .set(coach)
    .expect(200);
  const editor = (
    await batch({ delete_day_ids: [plan.dayId], upsert_days: [replacement] }).expect(200)
  ).body.days[0];
  expect(editor).toMatchObject({ warmup_overrides: order, shifted_to_date: '2026-05-04' });
  const live = (await get().expect(200)).body;
  const keys = live.days[0].warmup.keys as string[];
  expect(keys.map((key) => String(live.warmup_contents[key].name))).toEqual([
    '手动',
    template.name,
  ]);
  const done = (await complete(editor.id).expect(200)).body;
  expect(done.warmup.keys).toEqual(keys);
  await api
    .delete(path + '/' + first.id)
    .set(coach)
    .expect(204);
  expect((await get().expect(200)).body.warmup_contents).toEqual(live.warmup_contents);
});

it('uses the coach calendar date including today for manual-only usage', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-01T16:30:00Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { db, api, coach, plan, day, add, url } = await setup();
  await db
    .updateTable('users')
    .set({ timezone: 'Asia/Shanghai' })
    .where('id', '=', ids.coach)
    .execute();
  const today = await day(2);
  const a = await add({ ...template, families: [] });
  await api
    .post(url + '/days/batch')
    .set(coach)
    .send({ day_warmups: [change(plan.dayId, adjust(a.id)), change(today.id, adjust(a.id))] })
    .expect(200);
  await api
    .get(path + '/' + a.id + '/usage')
    .set(coach)
    .expect(200, { days: 1 });
});

it('preserves the shifted second session and its completed warmup when replacing two sessions on one weekday', async () => {
  const { api, coach, db, url, plan, day, add, complete, get } = await setup();
  const second = await day(1);
  await db.updateTable('plan_days').set({ sort_order: 1 }).where('id', '=', second.id).execute();
  await db
    .insertInto('plan_day_shifts')
    .values({
      batch_id: randomUUID(),
      plan_day_id: second.id,
      student_id: ids.trainee,
      shifted_to_date: '2026-05-04',
    })
    .execute();
  await add();
  const done = (await complete(second.id).expect(200)).body;
  await api
    .post(url + '/days/batch')
    .set(coach)
    .send({
      delete_day_ids: [plan.dayId, second.id],
      upsert_days: [{ ...replacement, sort_order: 1 }],
    })
    .expect(200);
  const result = (await get().expect(200)).body;
  expect(result.days).toHaveLength(1);
  expect(result.days[0]).toMatchObject({
    sort_order: 1,
    shifted_to_date: '2026-05-04',
    warmup: done.warmup,
  });
});

it('reserves matching sort_order before assigning a reordered fallback session on the same weekday', async () => {
  const { api, coach, db, url, plan, day, add, complete, get } = await setup();
  const second = await day(1);
  await db.updateTable('plan_days').set({ sort_order: 1 }).where('id', '=', second.id).execute();
  await add();
  const done = (await complete().expect(200)).body;
  await api
    .post(url + '/days/batch')
    .set(coach)
    .send({
      delete_day_ids: [plan.dayId, second.id],
      upsert_days: [{ ...replacement, sort_order: 2 }, replacement],
    })
    .expect(200);
  const result = (await get().expect(200)).body;
  expect(result.days[0]).toMatchObject({ sort_order: 0, warmup: done.warmup });
  expect(result.days[1]).toMatchObject({ sort_order: 2, warmup: { done_at: null } });
});
