import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { sql } from 'kysely';
import supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import { auth, ids, makeContext, type TestContext } from './helpers/bindEval';
import { request } from './helpers/inMemoryRequest';

const base = '/students/me/meet-results';
const coachBase = '/coach/students/' + ids.boundStudent + '/meet-results';
const meet = {
  name: '全国力量举锦标赛',
  meet_date: '2025-12-05',
  federation: 'IPF',
  weight_class: '76',
  bodyweight_kg: '75.40',
  equipment: 'raw',
  place: 3,
  entry_mode: 'best',
  best: { squat: '192.5', bench: '100', deadlift: '220' },
  gender: 'female',
};
let ctx: TestContext;
let canListen = true;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') {
        reject(error);
        return;
      }
      canListen = false;
      resolve();
    });
    server.listen(0, '127.0.0.1', () =>
      server.close(() => {
        resolve();
      }),
    );
  });
});
beforeEach(async () => {
  ctx = await makeContext();
  await sql.raw(readFileSync('db/migrations/0100-meet-results.sql', 'utf8')).execute(ctx.db);
});
afterEach(async () => {
  await ctx.db.destroy();
});

function api(
  method: 'post' | 'put' | 'get',
  path: string,
  token = ctx.boundStudentToken,
  body?: object,
) {
  const client = canListen ? supertest(ctx.app) : request(ctx.app);
  const req = client[method](path).set('Authorization', auth(token).Authorization);
  return body === undefined ? req : req.send(body);
}
function create(patch: object = {}, token = ctx.boundStudentToken) {
  return api('post', base, token, { ...meet, ...patch });
}

it.each([
  ['female', 'raw', '75.40', '220', '512.50', '101.42'],
  ['male', 'raw', '83', '407.5', '700.00', '96.90'],
  ['male', 'equipped', '105', '600', '900.00', '91.99'],
  ['female', 'equipped', '63', '207.5', '500.00', '90.27'],
] as const)(
  'A1 scores %s %s from submitted bests',
  async (gender, equipment, bodyweight_kg, deadlift, total, gl) => {
    const best = { squat: total === '900.00' ? '200' : '192.5', bench: '100', deadlift };
    const res = await create({ gender, equipment, bodyweight_kg, best });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      squat_best_kg: Number(best.squat).toFixed(2),
      bench_best_kg: '100.00',
      deadlift_best_kg: Number(deadlift).toFixed(2),
      total_kg: total,
      gl_points: gl,
      attempts: [],
      is_total_pr: true,
    });
  },
);
function nine(lightsRecorded: boolean) {
  return ['squat', 'bench', 'deadlift'].flatMap((lift) =>
    ['180', '192.5', '200'].map((weight, i) => {
      const weight_kg = lift === 'deadlift' && i === 2 ? null : weight;
      const good = lift !== 'bench' && i < 2;
      return {
        lift,
        attempt_no: i + 1,
        weight_kg,
        ...(lightsRecorded ? { lights: good ? 'wrw' : 'wrr' } : { good }),
      };
    }),
  );
}

it.each([true, false])(
  'A2/A5 persists all nine verdicts (lights=%s), then replaces them with bests',
  async (lights_recorded) => {
    const saved = await create({
      entry_mode: 'attempts',
      lights_recorded,
      best: null,
      attempts: nine(lights_recorded),
    });
    expect(saved.status).toBe(201);
    const path = base + '/' + String(saved.body.id);
    const detail = await api('get', path);
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual(saved.body);
    expect(detail.body).toMatchObject({
      squat_best_kg: '192.50',
      bench_best_kg: null,
      deadlift_best_kg: '192.50',
      total_kg: null,
      gl_points: null,
      is_total_pr: false,
    });
    expect(detail.body.attempts).toHaveLength(9);
    expect(detail.body.attempts[1]).toEqual({
      lift: 'squat',
      attempt_no: 2,
      weight_kg: '192.50',
      lights: lights_recorded ? 'wrw' : null,
      good: true,
    });
    expect(detail.body.attempts[8]).toEqual({
      lift: 'deadlift',
      attempt_no: 3,
      weight_kg: null,
      lights: null,
      good: null,
    });
    const replaced = await api('put', path, ctx.boundStudentToken, { ...meet, from_target: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({
      attempts: [],
      from_target: false,
      total_kg: '512.50',
      gl_points: '101.42',
    });
    expect((await api('get', path)).body).toEqual(replaced.body);
  },
);

const profilePath = '/students/' + ids.boundStudent + '/onboarding';
async function setProfile(body: object) {
  expect((await api('put', '/students/me/onboarding', ctx.boundStudentToken, body)).status).toBe(
    200,
  );
}
it('A3/A4 saves a missing gender, clears only a created target, and reports a reselected recorded date', async () => {
  const target = {
    is_competing: true,
    competition_date: meet.meet_date,
    target_weight_class: '76',
  };
  await setProfile(target);
  expect((await api('get', base)).body).toEqual({
    items: [],
    target: { competition_date: meet.meet_date, target_weight_class: '76', recorded: false },
  });
  const missingGender = await create({ gender: null, from_target: true });
  expect(missingGender.status).toBe(422);
  expect(missingGender.body.fields).toContain('gender');
  expect((await api('get', profilePath)).body).toMatchObject(target);
  const manual = await create();
  expect(manual.status).toBe(201);
  expect((await api('get', profilePath)).body).toMatchObject({ ...target, gender: 'female' });
  const saved = await create({ gender: 'male', from_target: true });
  expect(saved.body).toMatchObject({ gl_points: '101.42', from_target: true });
  expect((await api('get', profilePath)).body).toMatchObject({
    is_competing: false,
    competition_date: null,
    target_weight_class: null,
    gender: 'female',
  });
  expect((await api('get', base)).body.target).toBeNull();
  await setProfile(target);
  const updated = await api('put', base + '/' + String(saved.body.id), ctx.boundStudentToken, {
    ...meet,
    from_target: false,
  });
  expect(updated.body.from_target).toBe(true);
  expect((await api('get', base)).body.target).toEqual({
    competition_date: meet.meet_date,
    target_weight_class: '76',
    recorded: true,
  });
});

it('A1/A4 keeps other unscored and persists a bomb-out in best mode', async () => {
  await setProfile({ gender: 'other' });
  expect((await create()).body).toMatchObject({ total_kg: '512.50', gl_points: null });
  expect((await create({ best: { ...meet.best, deadlift: null } })).body).toMatchObject({
    deadlift_best_kg: null,
    total_kg: null,
    gl_points: null,
  });
  expect((await api('get', profilePath)).body.gender).toBe('other');
});

it('A5 isolates students and validates weights, dates, judge verdicts and all nine unique slots', async () => {
  const saved = await create({}, ctx.selfTrainStudentToken);
  expect(saved.status).toBe(201);
  const path = base + '/' + String(saved.body.id);
  expect((await api('get', path)).status).toBe(404);
  expect((await api('put', path, ctx.boundStudentToken, meet)).status).toBe(404);
  expect((await api('get', base)).body.items).toEqual([]);
  const attempts = nine(true);
  const attemptBody = { best: null, entry_mode: 'attempts', attempts };
  const cases: [object, string][] = [
    [{ best: { ...meet.best, squat: '192.25' } }, 'best.squat'],
    [{ best: { ...meet.best, bench: '600.5' } }, 'best.bench'],
    [{ best: { ...meet.best, bench: '0' } }, 'best.bench'],
    [{ meet_date: '2025-02-30' }, 'meet_date'],
    [{ meet_date: '2999-01-01' }, 'meet_date'],
    [{ place: 0 }, 'place'],
    [{ bodyweight_kg: '75.401' }, 'bodyweight_kg'],
    [{ federation: 'X' }, 'federation'],
    [{ ...attemptBody, attempts: attempts.slice(1) }, 'attempts'],
    [{ ...attemptBody, attempts: [attempts[1], ...attempts.slice(1)] }, 'attempts.1.attempt_no'],
    [
      { ...attemptBody, attempts: [{ ...attempts[0], lights: 'wwwr' }, ...attempts.slice(1)] },
      'attempts.0.lights',
    ],
    [
      { ...attemptBody, attempts: [{ ...attempts[0], lights: null }, ...attempts.slice(1)] },
      'attempts.0.lights',
    ],
    [{ ...attemptBody, lights_recorded: false }, 'attempts.0.good'],
  ];
  for (const [patch, field] of cases) {
    const res = await create(patch);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'VALIDATION_FAILED',
      fields: expect.arrayContaining([field]),
    });
  }
  expect((await api('get', base)).body.items).toEqual([]);
  expect((await api('get', base, ctx.coachToken)).status).toBe(403);
});

it('A6 recomputes records after backfill, skips bomb-outs for delta, breaks total ties by earliest date', async () => {
  const latest = await create({ meet_date: '2025-12-05' });
  expect(latest.body.records.total).toBe(false);
  const path = base + '/' + String(latest.body.id);
  const older = await create({
    meet_date: '2024-05-01',
    best: { squat: '190', bench: '95', deadlift: '215' },
  });
  await create({ meet_date: '2025-05-01', best: { squat: '200', bench: null, deadlift: '215' } });
  expect((await api('get', path)).body).toMatchObject({
    previous_total_delta_kg: '12.50',
    records: { total: true, squat: false, bench: true, deadlift: true },
  });
  const tied = await create({ meet_date: '2025-01-01' });
  const sameDate = await create({
    meet_date: '2025-12-05',
    best: { ...meet.best, deadlift: '200' },
  });
  const list = await api('get', base);
  expect(list.body.items.map((r: { meet_date: string }) => r.meet_date)).toEqual([
    '2025-12-05',
    '2025-12-05',
    '2025-05-01',
    '2025-01-01',
    '2024-05-01',
  ]);
  expect(
    list.body.items
      .filter((r: { is_total_pr: boolean }) => r.is_total_pr)
      .map((r: { id: string }) => r.id),
  ).toEqual([tied.body.id]);
  expect((await api('get', path)).body).toMatchObject({
    previous_total_delta_kg: '0.00',
    records: { total: false, squat: false, bench: false, deadlift: false },
  });
  expect(sameDate.body.previous_total_delta_kg).toBe('-20.00');
  expect(
    (await api('get', base + '/' + String(older.body.id))).body.previous_total_delta_kg,
  ).toBeNull();
});
const initialOneRm = { squat_1rm_kg: '190.50', bench_1rm_kg: '100.00', deadlift_1rm_kg: '225.00' };
function act(id: string, body: object, token = ctx.coachToken) {
  return api('post', coachBase + '/' + id + '/one-rm-prompt', token, body);
}
it('A7/A8 only prompts for the latest meet, preserves training 1RMs on save and dismiss, and covers earlier dates', async () => {
  await setProfile(initialOneRm);
  const older = await create({ meet_date: '2024-12-05' });
  const recent = await create({ best: { squat: '180', bench: '90', deadlift: '205' } });
  const path = base + '/' + String(recent.body.id);
  expect((await api('get', coachBase, ctx.coachToken)).body.one_rm_prompt).toBeNull();
  const edited = await api('put', path, ctx.boundStudentToken, meet);
  expect(edited.status).toBe(200);
  expect((await api('get', profilePath)).body).toMatchObject(initialOneRm);
  const prompt = await api('get', coachBase, ctx.coachToken);
  expect(prompt.status).toBe(200);
  expect(prompt.body.one_rm_prompt).toEqual({
    meet_result_id: recent.body.id,
    meet_date: meet.meet_date,
    name: meet.name,
    lifts: [{ lift: 'squat', meet_kg: '192.50', current_one_rm_kg: '190.50' }],
  });
  expect(prompt.body.items).toEqual((await api('get', base)).body.items);
  expect((await api('get', coachBase, ctx.otherCoachToken)).status).toBe(403);
  expect(
    (
      await act(
        String(recent.body.id),
        { action: 'adopt', one_rm: { squat_1rm_kg: '200' } },
        ctx.otherCoachToken,
      )
    ).status,
  ).toBe(403);
  expect((await act(String(recent.body.id), { action: 'dismiss' })).body).toEqual({ one_rm: null });
  expect((await api('get', coachBase, ctx.coachToken)).body.one_rm_prompt).toBeNull();
  expect((await api('get', profilePath)).body).toMatchObject(initialOneRm);
  // Make the previously older result the latest; it was covered by the dismissal too.
  const backdated = await api('put', path, ctx.boundStudentToken, {
    ...meet,
    meet_date: '2020-01-01',
  });
  expect(backdated.status).toBe(200);
  const after = await api('get', coachBase, ctx.coachToken);
  expect(after.body.items[0].id).toBe(older.body.id);
  expect(after.body.one_rm_prompt).toBeNull();
});

it('A7 adopts edited values atomically, ignores a repeated decision and isolates other students', async () => {
  await setProfile(initialOneRm);
  const result = await create({ best: { squat: '192.5', bench: '110', deadlift: null } });
  const id = String(result.body.id);
  const foreign = await create({}, ctx.selfTrainStudentToken);
  expect((await act(String(foreign.body.id), { action: 'dismiss' })).status).toBe(404);
  const invalid = await act(id, { action: 'adopt', one_rm: { squat_1rm_kg: '1000' } });
  expect(invalid.status).toBe(422);
  expect(invalid.body.fields).toContain('one_rm.squat_1rm_kg');
  expect((await api('get', coachBase, ctx.coachToken)).body.one_rm_prompt.lifts).toHaveLength(2);
  const adopted = await act(id, {
    action: 'adopt',
    one_rm: { squat_1rm_kg: '192', bench_1rm_kg: '107.5' },
  });
  const expected = { ...initialOneRm, squat_1rm_kg: '192.00', bench_1rm_kg: '107.50' };
  expect(adopted.status).toBe(200);
  expect(adopted.body).toEqual({ one_rm: expected });
  expect((await api('get', coachBase, ctx.coachToken)).body.one_rm_prompt).toBeNull();
  expect((await act(id, { action: 'adopt', one_rm: { squat_1rm_kg: '300' } })).body).toEqual({
    one_rm: expected,
  });
  expect((await api('get', profilePath)).body).toMatchObject(expected);
});
it('keeps the new target when another device submits the old target form', async () => {
  await setProfile({
    is_competing: true,
    competition_date: '2026-05-02',
    target_weight_class: '84',
  });
  const stale = await create({ from_target: true });
  expect(stale.status).toBe(422);
  expect(stale.body.fields).toContain('from_target');
  expect((await api('get', base)).body).toEqual({
    items: [],
    target: { competition_date: '2026-05-02', target_weight_class: '84', recorded: false },
  });
});

it('uses profile gender and rejects conflicting verdicts at the offending slot', async () => {
  expect((await create({ gender: 'other' })).status).toBe(422);
  await setProfile({ gender: 'female' });
  expect((await create({ gender: 'other' })).body.gl_points).toBe('101.42');
  for (const lights_recorded of [true, false]) {
    const attempts = nine(lights_recorded);
    const res = await create({
      entry_mode: 'attempts',
      best: null,
      lights_recorded,
      attempts: [{ ...attempts[0], good: true, lights: 'rrr' }, ...attempts.slice(1)],
    });
    expect(res.status).toBe(422);
    expect(res.body.fields).toContain('attempts.0.' + (lights_recorded ? 'good' : 'lights'));
  }
});

it('offers a later entry on the same meet date, even after a retry of the old dismissal', async () => {
  await setProfile(initialOneRm);
  const first = await create();
  const id = String(first.body.id);
  expect((await act(id, { action: 'dismiss' })).status).toBe(200);
  const later = await create();
  const recent = await api('get', coachBase, ctx.coachToken);
  expect(recent.body.items[0].id).toBe(later.body.id);
  expect(recent.body.one_rm_prompt.meet_result_id).toBe(later.body.id);
  expect((await act(id, { action: 'dismiss' })).status).toBe(200);
  const retried = await api('get', coachBase, ctx.coachToken);
  expect(retried.body.one_rm_prompt.meet_result_id).toBe(later.body.id);
  expect(retried.body.items.filter((r: { is_total_pr: boolean }) => r.is_total_pr)).toMatchObject([
    { id: first.body.id },
  ]);
});
it('returns the field validation envelope for malformed JSON', async () => {
  const client = canListen ? supertest(ctx.app) : request(ctx.app);
  const response = await client
    .post(base)
    .set('Authorization', auth(ctx.boundStudentToken).Authorization)
    .set('Content-Type', 'application/json')
    .send('{"name":');
  expect(response.status).toBe(422);
  expect(response.body).toEqual({ error: 'VALIDATION_FAILED', fields: ['body'] });
});
