import { invalidTempos } from './tempo-fixtures';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { supertestApp as request } from '../helpers/supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { auth, ids, makeContext, type TestContext } from '../helpers/studentActions';

const path = '/coach/plan-templates';
const pct = {
  set_number: 1,
  target_reps: 3,
  target_reps_max: null,
  set_type: 'working',
  load_mode: 'pct',
  target_pct: 80,
  target_rpe: null,
};
const exercise = {
  exercise_id: ids.exercise,
  is_main_lift: true,
  sort_order: 0,
  target: 'squat',
  needs_review: false,
  sets: [
    pct,
    { ...pct, set_number: 2, load_mode: 'rpe', target_pct: null, target_rpe: 8.5 },
    { ...pct, set_number: 3, load_mode: null, target_pct: null },
  ],
};
const day = { day_of_week: 1, exercises: [exercise] };
const content = { weeks: [{ days: [day, { day_of_week: 7, exercises: [] }] }, { days: [] }] };
const body = { name: '  Spring  ', content };

let ctx: TestContext;
beforeEach(async () => {
  ctx = await makeContext();
  await sql.raw(readFileSync('db/migrations/0103-plan-templates.sql', 'utf8')).execute(ctx.db);
});
afterEach(async () => ctx.db.destroy());
function post(payload: object = body, token = ctx.coachToken) {
  return request(ctx.app).post(path).set(auth(token)).send(payload);
}
it('creates a template and reads its full prescription back', async () => {
  const created = await post();
  expect(created.status).toBe(201);
  expect(created.body).toEqual({
    id: expect.any(String),
    name: 'Spring',
    weeks_count: 2,
    content,
    created_at: expect.any(String),
    updated_at: expect.any(String),
  });
  const detail = await request(ctx.app)
    .get(path + '/' + String(created.body.id))
    .set(auth(ctx.coachToken));
  expect(detail.status).toBe(200);
  expect(detail.body).toEqual(created.body);
});

function withExercises(exercises: object[]) {
  return { weeks: [{ days: [{ ...day, exercises }] }] };
}

it.each(['free_weight', 'bodyweight'])('saves and reads back a %s template set', async (mode) => {
  const set = { ...pct, load_mode: mode, target_pct: null, target_rpe: null };
  const prescription = withExercises([{ ...exercise, sets: [set] }]);
  const created = await post({ ...body, content: prescription });
  expect(created.status).toBe(201);
  const detail = await request(ctx.app)
    .get(path + '/' + String(created.body.id))
    .set(auth(ctx.coachToken));
  expect(detail.status).toBe(200);
  expect(detail.body.content).toEqual(prescription);
});

it('rejects invalid template content without saving a partial template', async () => {
  const invalid = [
    { ...content, notes: 'private' },
    { weeks: [{ days: [], date: '2027-01-01' }] },
    { weeks: [] },
    { weeks: Array(53).fill({ days: [] }) },
    { weeks: [{ days: [day, day] }] },
    { weeks: [{ days: [{ ...day, day_of_week: 0 }] }] },
    withExercises(Array(31).fill(exercise)),
    withExercises([{ ...exercise, sets: [] }]),
    withExercises([{ ...exercise, sets: Array(31).fill(pct) }]),
    withExercises([{ ...exercise, notes: 'private' }]),
    ...[
      { target_weight: 0 },
      { coach_note: '' },
      { rest_seconds: 60 },
      { pct_anchor: 'one_rm' },
      { pct_anchor: 'e1rm' },
      { load_mode: 'free_weight', target_pct: null, pct_anchor: 'top_set' },
      { top_set_drop_kg: 10 },
      { load_mode: 'bodyweight', target_pct: null, top_set_drop_kg: 10 },
      { load_mode: 'free_weight', target_pct: 80, top_set_drop_kg: 10 },
      { load_mode: 'free_weight', target_pct: null, top_set_drop_kg: 10, rir_target: 2 },
      { load_mode: 'free_weight', target_pct: null, top_set_drop_kg: 0 },
      { load_mode: 'free_weight', target_pct: null, top_set_drop_kg: 200.5 },
      { load_mode: 'free_weight', target_pct: null, top_set_drop_kg: 7.25 },
      { load_mode: 'rir' },
      { load_mode: 'free_weight', target_pct: 80 },
      { load_mode: 'free_weight', target_pct: null, target_rpe: 8 },
      { load_mode: 'bodyweight', target_pct: 80 },
      { load_mode: 'bodyweight', target_pct: null, target_rpe: 8 },
      { target_pct: null },
      { target_pct: 110.5 },
      { target_pct: 80.1 },
      { load_mode: 'rpe', target_pct: null, target_rpe: 10.5 },
      { load_mode: 'rpe', target_pct: null },
      { load_mode: null },
      { target_rpe: 7 },
      { target_reps_max: 2 },
      { target_reps: 51 },
      { set_number: 0 },
      { set_type: 'unknown' },
    ].map((patch) => withExercises([{ ...exercise, sets: [{ ...pct, ...patch }] }])),
  ];
  for (const candidate of invalid) {
    const response = await post({ name: 'Spring', content: candidate });
    expect(response.status, JSON.stringify(candidate)).toBe(422);
    expect(response.body).toEqual({ error: 'VALIDATION_ERROR' });
  }
  expect((await request(ctx.app).get(path).set(auth(ctx.coachToken))).body).toEqual([]);
});

it('only saves exercises available to the coach', async () => {
  await ctx.db
    .updateTable('exercises')
    .set({ created_by_coach_id: ids.otherCoach })
    .where('id', '=', ids.exercise)
    .execute();
  const rejected = await post();
  expect(rejected.status).toBe(422);
  expect(rejected.body).toEqual({ error: 'invalid_exercise' });
  expect((await post(body, ctx.otherCoachToken)).status).toBe(201);
});

it('requires coach authentication on every template route', async () => {
  const http = request(ctx.app);
  const url = path + '/' + ids.exercise;
  for (const endpoint of [
    http.get(path),
    http.post(path).send(body),
    http.get(url),
    http.put(url).send(body),
    http.delete(url),
  ]) {
    expect((await endpoint.set(auth(ctx.traineeToken))).status).toBe(403);
  }
  expect((await http.get(path)).status).toBe(401);
});

it('lists only the coach’s templates, newest first, with seven flags per week', async () => {
  const first = await post();
  const second = await post({ name: 'Empty', content: { weeks: [{ days: [] }] } });
  await post(body, ctx.otherCoachToken);
  const list = await request(ctx.app).get(path).set(auth(ctx.coachToken));
  expect(list.status).toBe(200);
  const empty = [false, false, false, false, false, false, false];
  expect(list.body).toEqual([
    {
      id: second.body.id,
      name: 'Empty',
      weeks_count: 1,
      training_days: [empty],
      updated_at: second.body.updated_at,
    },
    {
      id: first.body.id,
      name: 'Spring',
      weeks_count: 2,
      training_days: [[true, false, false, false, false, false, false], empty],
      updated_at: first.body.updated_at,
    },
  ]);
});

it('lists a day with no exercises as a non-training day', async () => {
  const created = await post({ ...body, content: withExercises([]) });
  expect(created.status).toBe(201);
  const list = await request(ctx.app).get(path).set(auth(ctx.coachToken));
  expect(list.status).toBe(200);
  expect(list.body[0].training_days[0][0]).toBe(false);
});

it('replaces the whole prescription and rejects a stale autosave without changing the newer version', async () => {
  const created = await post();
  const url = path + '/' + String(created.body.id);
  const http = request(ctx.app);
  const empty = { weeks: [{ days: [] }] };
  const put = (data: object) => http.put(url).set(auth(ctx.coachToken)).send(data);
  const differentInstant = String(created.body.updated_at).replace('Z', '001Z');
  expect((await put({ ...body, expected_updated_at: differentInstant })).status).toBe(409);
  const updated = await put({
    name: ' Reset ',
    content: empty,
    expected_updated_at: created.body.updated_at,
  });
  expect(updated.status).toBe(200);
  expect(updated.body).toEqual({
    ...created.body,
    name: 'Reset',
    weeks_count: 1,
    content: empty,
    updated_at: expect.any(String),
  });
  expect(Date.parse(updated.body.updated_at)).toBeGreaterThan(Date.parse(created.body.updated_at));
  const conflict = await put({ ...body, expected_updated_at: created.body.updated_at });
  expect(conflict.status).toBe(409);
  expect(conflict.body).toEqual({ error: 'template_conflict' });
  expect((await put({ name: 'bad', content: { weeks: [] } })).status).toBe(422);
  const badExercise = await put({
    ...body,
    content: withExercises([{ ...exercise, exercise_id: ids.trainee }]),
  });
  expect(badExercise.status).toBe(422);
  expect(badExercise.body).toEqual({ error: 'invalid_exercise' });
  expect((await http.get(url).set(auth(ctx.coachToken))).body).toEqual(updated.body);
  expect((await put(body)).status).toBe(200);
});

it('hides other coaches’ templates and deletes only an owned template', async () => {
  const created = await post();
  const http = request(ctx.app);
  const url = path + '/' + String(created.body.id);
  for (const token of [ctx.otherCoachToken, ctx.coachToken]) {
    if (token === ctx.coachToken) {
      const deleted = await http.delete(url).set(auth(token));
      expect(deleted.status).toBe(204);
      expect(deleted.text).toBe('');
    }
    for (const endpoint of [http.get(url), http.put(url).send(body), http.delete(url)]) {
      const response = await endpoint.set(auth(token));
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'template_not_found' });
    }
  }
});

it('admits the 200th template but rejects the next one for that coach only', async () => {
  const fixture = {
    coach_id: ids.coach,
    name: 'Seed',
    weeks_count: 1,
    content: JSON.stringify({ weeks: [{ days: [] }] }),
  };
  await ctx.db
    .insertInto('plan_templates')
    .values(Array.from({ length: 199 }, () => fixture))
    .execute();
  expect((await post()).status).toBe(201);
  const over = await post();
  expect(over.status).toBe(409);
  expect(over.body).toEqual({ error: 'template_limit' });
  expect((await post(body, ctx.otherCoachToken)).status).toBe(201);
});

it('returns null for unspecified set targets on a prescription awaiting review', async () => {
  const { set_number, target_reps, set_type } = pct;
  const minimal = { set_number, target_reps, set_type, load_mode: null };
  const response = await post({
    ...body,
    content: withExercises([{ ...exercise, needs_review: true, sets: [minimal] }]),
  });
  expect(response.status).toBe(201);
  expect(response.body.content.weeks[0].days[0].exercises[0].sets).toEqual([
    { ...minimal, target_reps_max: null, target_pct: null, target_rpe: null },
  ]);
});

it('keeps top-set percentages and drops with or without RPE on template create, replace and read', async () => {
  const drop = {
    ...pct,
    set_number: 2,
    load_mode: 'free_weight',
    target_pct: null,
    top_set_drop_kg: 7.5,
  };
  const sets = [{ ...pct, pct_anchor: 'top_set' }, drop, { ...drop, set_number: 3, target_rpe: 7 }];
  const prescription = withExercises([{ ...exercise, sets }]);
  const created = await post({ ...body, content: prescription });
  expect(created.status).toBe(201);
  expect(created.body.content).toStrictEqual(prescription);
  const url = path + '/' + String(created.body.id);
  const replaced = await request(ctx.app)
    .put(url)
    .set(auth(ctx.coachToken))
    .send({
      ...body,
      content: withExercises([
        { ...exercise, sets: [sets[0], { ...drop, top_set_drop_kg: '7.50' }, sets[2]] },
      ]),
    });
  expect(replaced.status).toBe(200);
  expect(replaced.body.content).toStrictEqual(prescription);
  const read = await request(ctx.app).get(url).set(auth(ctx.coachToken));
  expect(read.status).toBe(200);
  expect(read.body.content).toStrictEqual(prescription);
});

it('091 keeps references inside one template and validates replacements before saving', async () => {
  const row_key = 'abcdeabc-1000-4000-8000-000000000001';
  const ref = { ref_row_key: row_key, ref_set_number: 1 };
  const coach = { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '3' };
  const backoff = { ...pct, set_number: 2, pct_anchor: 'top_set', ...ref };
  const source = {
    ...exercise,
    row_key,
    sets: [
      { ...pct, pct_lift: 'squat' },
      backoff,
      {
        ...pct,
        set_number: 3,
        load_mode: 'free_weight',
        target_pct: null,
        top_set_drop_kg: 10,
        ...ref,
      },
      { ...pct, set_number: 4, pct_anchor: 'e1rm', pct_lift: 'deadlift' },
      { ...pct, set_number: 5, pct_anchor: 'one_rm', pct_lift: 'bench' },
    ],
  };
  const prescription = withExercises([source]);
  const created = await post({ ...body, content: prescription })
    .set(coach)
    .expect(201);
  expect(created.body.content).toEqual(prescription);
  const url = path + '/' + String(created.body.id);
  const put = (rows: object[]) =>
    request(ctx.app)
      .put(url)
      .set(coach)
      .send({ ...body, content: withExercises(rows) });
  for (const invalid of [
    { ...backoff, ref_row_key: ids.exercise },
    { ...backoff, ref_set_number: null },
    { ...backoff, ref_set_number: 2 },
    { ...backoff, pct_lift: 'bench' },
    { ...pct, ...ref, set_number: 2 },
    { ...pct, load_mode: null, target_pct: null, pct_lift: 'bench' },
  ])
    await put([{ ...source, sets: [pct, invalid] }]).expect(422);
  await put([source, source]).expect(422);
  expect((await request(ctx.app).get(url).set(coach)).body.content).toEqual(prescription);
  const cross = { ...exercise, sets: [backoff] };
  await put([source, cross]).expect(200);
  expect((await request(ctx.app).get(url).set(coach)).body.content).toEqual(
    withExercises([source, cross]),
  );
});

it('091 hides template keys on old reads and prevents a lossy overwrite or deletion', async () => {
  const row_key = ids.exercise;
  const row = {
    ...exercise,
    row_key,
    sets: [
      pct,
      { ...pct, set_number: 2, pct_anchor: 'top_set', ref_row_key: row_key, ref_set_number: 1 },
    ],
  };
  const created = await post({ ...body, content: withExercises([row]) })
    .set('X-MeetPR-Targets', '3')
    .expect(201);
  const url = path + '/' + String(created.body.id);
  const old = { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '2' };
  const read = await request(ctx.app).get(url).set(old).expect(200);
  expect(JSON.stringify(read.body)).not.toMatch(/row_key|ref_set_number|pct_lift/);
  await request(ctx.app)
    .put(url)
    .set(old)
    .send(body)
    .expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
  await request(ctx.app).delete(url).set(old).expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
  await request(ctx.app).delete(url).set(old).set('X-MeetPR-Targets', '3').expect(204);
});

it('097 round-trips tempo and rejects invalid template phases', async () => {
  const tempo = [{ seconds: 2, phase: '底部暂停' }];
  const saved = await post({ ...body, content: withExercises([{ ...exercise, tempo }]) }).expect(
    201,
  );
  const url = path + '/' + String(saved.body.id);
  expect((await request(ctx.app).get(url).set(auth(ctx.coachToken))).body.content).toStrictEqual(
    withExercises([{ ...exercise, tempo }]),
  );
  for (const invalid of invalidTempos) {
    const bad = { ...body, content: withExercises([{ ...exercise, tempo: invalid }]) };
    await post(bad).expect(422);
    await request(ctx.app).put(url).set(auth(ctx.coachToken)).send(bad).expect(422);
  }
});

it('097 blocks keyless replacement of a tempo template, preserves keyed omissions and accepts explicit clears', async () => {
  const tempo = [{ seconds: 2, phase: '底部暂停' }];
  const keyed = { ...exercise, row_key: ids.exercise };
  const headers = { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '3' };
  const payload = (item: object) => ({ name: 'Pause', content: withExercises([item]) });
  const created = await post(payload({ ...keyed, tempo }))
    .set(headers)
    .expect(201);
  const url = path + '/' + String(created.body.id);
  const conflict = await request(ctx.app)
    .put(url)
    .set(auth(ctx.coachToken))
    .send(payload(exercise))
    .expect(409);
  expect(conflict.body).toEqual({ error: 'PLAN_TEMPO_REQUIRES_UPDATE' });
  expect((await request(ctx.app).get(url).set(headers)).body).toStrictEqual(created.body);
  const replace = (item: object) =>
    request(ctx.app).put(url).set(headers).send(payload(item)).expect(200);
  expect((await replace(keyed)).body.content).toStrictEqual(created.body.content);
  const edited = await replace({ ...keyed, tempo: [{ seconds: 3, phase: '  ' }] });
  expect(edited.body.content).toStrictEqual(
    withExercises([{ ...keyed, tempo: [{ seconds: 3, phase: null }] }]),
  );
  expect((await replace({ ...keyed, tempo: null })).body.content).toStrictEqual(
    withExercises([{ ...keyed, tempo: null }]),
  );
});

it('097 assigns distinct template keys on POST and PUT before a keyed legacy save', async () => {
  const headers = { ...auth(ctx.coachToken), 'X-MeetPR-Targets': '3' };
  const timed = { ...exercise, tempo: [{ seconds: 2, phase: '暂停' }] };
  const keyed = { ...timed, row_key: ids.exercise };
  const plain = { ...exercise, tempo: null };
  const payload = {
    ...body,
    content: {
      weeks: [
        { days: [{ ...day, exercises: [timed, plain] }] },
        { days: [{ ...day, exercises: [timed, keyed] }] },
      ],
    },
  };
  const saved = await post(payload).set(headers).expect(201);
  const url = path + '/' + String(saved.body.id);
  const replace = (data: object) => request(ctx.app).put(url).set(headers).send(data);
  const checkKeys = async (expected: unknown) => {
    const stored = (await request(ctx.app).get(url).set(headers).expect(200)).body;
    expect(stored).toStrictEqual(expected);
    const [first, second] = stored.content.weeks;
    const a = first.days[0].exercises[0].row_key as string;
    const b = second.days[0].exercises[0].row_key as string;
    for (const key of [a, b])
      expect(key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(new Set([a, b, ids.exercise]).size).toBe(3);
    expect(first.days[0].exercises[1]).toStrictEqual(plain);
    expect(second.days[0].exercises[1]).toStrictEqual(keyed);
    return a;
  };
  await checkKeys(saved.body);
  await replace({ ...body, content: withExercises([timed, exercise]) }).expect(409, {
    error: 'PLAN_TEMPO_REQUIRES_UPDATE',
  });
  const updated = await replace(payload).expect(200);
  const key = await checkKeys(updated.body);
  const legacy = await replace({
    ...body,
    content: withExercises([{ ...exercise, row_key: key }]),
  }).expect(200);
  expect(legacy.body.content).toStrictEqual(withExercises([{ ...timed, row_key: key }]));
});
