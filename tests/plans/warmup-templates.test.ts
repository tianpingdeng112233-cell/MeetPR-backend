import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { auth, ids, makeContext, type TestContext } from '../helpers/studentActions';
import { supertestApp } from '../helpers/supertest';

const path = '/warmup-templates';
const item = { kind: 'exercise', exercise_id: ids.exercise, volume: '2 × 10', note: '' };
const heading = { kind: 'heading', text: '灵活度' };
const body = {
  name: '  开始  ',
  families: ['squat', 'bench'],
  content: { items: [heading, item, item] },
};
let ctx: TestContext;
let api: ReturnType<typeof supertestApp>;
let coach: ReturnType<typeof auth>;
beforeEach(async () => {
  ctx = await makeContext();
  api = supertestApp(ctx.app);
  coach = auth(ctx.coachToken);
});
afterEach(async () => ctx.db.destroy());
function post(data: object) {
  return api.post(path).set(coach).send(data);
}

it('creates, lists in creation order, retries id, replaces, conflicts, deletes and restores', async () => {
  const id = randomUUID();
  const url = path + '/' + id;
  const created = (await post({ ...body, id }).expect(201)).body;
  const named = { ...item, note: null, name: 'Competition Squat', name_en: null };
  expect(created).toEqual({
    id,
    name: '开始',
    families: body.families,
    content: { items: [heading, named, named] },
    created_at: expect.any(String),
    updated_at: expect.any(String),
  });
  expect((await post({ ...body, id, name: 'retry' }).expect(200)).body).toEqual(created);
  const other = (await post({ name: 'B', families: [], content: { items: [] } }).expect(201)).body;
  const patch = { ...body, name: 'A', expected_updated_at: created.updated_at };
  const changed = (await api.put(url).set(coach).send(patch).expect(200)).body;
  expect(changed).toMatchObject({
    ...created,
    name: 'A',
    updated_at: expect.not.stringMatching(created.updated_at),
  });
  expect((await api.put(url).set(coach).send(patch).expect(409)).body).toEqual({
    error: 'warmup_template_conflict',
    current: changed,
  });
  await api.delete(url).set(coach).expect(204);
  await api.delete(url).set(coach).expect(204);
  await api.get(path).set(coach).expect(200, [other]);
  const restored = (
    await api
      .post(url + '/restore')
      .set(coach)
      .expect(200)
  ).body;
  expect(restored).toMatchObject({ id, created_at: created.created_at, name: 'A' });
  await api.get(path).set(coach).expect(200, [restored, other]);
});

it('enforces coach ownership, including id collisions, deleted templates and usage', async () => {
  const id = randomUUID();
  const url = path + '/' + id;
  await post({ ...body, id }).expect(201);
  const other = auth(ctx.otherCoachToken);
  await api.get(path).set(other).expect(200, []);
  await api.get(path).set(auth(ctx.traineeToken)).expect(403);
  await api
    .post(path)
    .set(other)
    .send({ ...body, id })
    .expect(404);
  await api.put(url).set(other).send({}).expect(404);
  await api
    .get(url + '/usage')
    .set(other)
    .expect(404);
  await api.delete(url).set(other).expect(404);
  await api.delete(url).set(coach).expect(204);
  await api
    .post(url + '/restore')
    .set(other)
    .expect(404);
});

it('enforces 100 live templates on both create and restore, allowing retries', async () => {
  const id = randomUUID();
  await post({ ...body, id }).expect(201);
  await ctx.db
    .insertInto('warmup_templates')
    .values(
      Array.from({ length: 99 }, () => ({
        coach_id: ids.coach,
        name: 'test',
        families: [],
        content: '{"items":[]}',
      })),
    )
    .execute();
  const limit = { error: 'warmup_template_limit' };
  await post(body).expect(409, limit);
  await post({ ...body, id }).expect(200);
  await api
    .delete(path + '/' + id)
    .set(coach)
    .expect(204);
  await post(body).expect(201);
  await api
    .post(path + '/' + id + '/restore')
    .set(coach)
    .expect(409, limit);
});

it('rejects invalid names, families, items, characters, keys, versions and invisible exercises with 422', async () => {
  const hidden = await ctx.db
    .insertInto('exercises')
    .values({
      name: 'Private',
      exercise_type: 'accessory',
      created_by_coach_id: ids.otherCoach,
      muscle_groups: [],
      equipment: [],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const patch of [
    { id: 'abc' },
    { name: '' },
    { name: '   ' },
    { name: 'a'.repeat(61) },
    { name: 'a\n' },
    { name: '\ud800' },
    { families: ['all', 'bench'] },
    { families: ['squat', 'squat'] },
    { families: ['other'] },
    { families: null },
    { other: 1 },
    { content: { ...body.content, other: true } },
    { content: { items: Array(61).fill(item) } },
    ...[
      { ...item, exercise_id: hidden.id },
      { ...item, exercise_id: randomUUID() },
      { ...item, exercise_id: 'x' },
      { ...item, volume: 'a'.repeat(41) },
      { ...item, volume: '\u007f' },
      { ...item, volume: '\udfff' },
      { ...item, note: 'a'.repeat(121) },
      { ...item, note: '\u0085' },
      { ...item, note: '\ud800' },
      { ...item, name: 'injected' },
      { ...item, kind: 'other' },
      { ...heading, text: '' },
      { ...heading, text: 'a'.repeat(41) },
      { ...heading, text: '\udc00' },
      { ...heading, text: 'x\t' },
      { ...heading, note: null },
    ].map((row) => ({ content: { items: [row] } })),
  ])
    await post({ ...body, ...patch }).expect(422);
  const valid = {
    name: '💪'.repeat(60),
    families: ['all'],
    content: {
      items: [
        { ...heading, text: '字'.repeat(40) },
        ...Array(59).fill({ ...item, volume: '', note: '字'.repeat(120) }),
      ],
    },
  };
  const created = (await post(valid).expect(201)).body;
  for (const data of [
    body,
    { ...body, expected_updated_at: 'no' },
    { ...body, expected_updated_at: created.updated_at, extra: true },
  ])
    await api
      .put(path + '/' + String(created.id))
      .set(coach)
      .send(data)
      .expect(422);
});

it('keeps day overrides out of spec 083 plan templates', async () => {
  const data = {
    name: 'cycle',
    content: {
      weeks: [
        {
          days: [
            {
              day_of_week: 1,
              exercises: [],
              warmup_overrides: { added: [randomUUID()], removed: [], order: null },
            },
          ],
        },
      ],
    },
  };
  await api.post('/coach/plan-templates').set(coach).send(data).expect(422);
});
