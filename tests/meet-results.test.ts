import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { newDb } from 'pg-mem';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { activityLedgerSchema, auth, ids, makeContext, type TestContext } from './helpers/bindEval';
import { supertestApp } from './helpers/supertest';

const base = '/students/me/meet-results';
const events = ['three_lift', 'bench', 'deadlift'];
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
beforeEach(async () => {
  ctx = await makeContext();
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
  const client = supertestApp(ctx.app);
  const req = client[method](path).set('Authorization', auth(token).Authorization);
  return body === undefined ? req : req.send(body);
}
function create(patch: object = {}, token = ctx.boundStudentToken) {
  return api('post', base, token, { ...meet, ...patch });
}

it('105 A7 upgrades old rows without guessing the event and permits rerunning 0119', () => {
  const db = newDb().public;
  db.none(`
    CREATE TABLE meet_results (bench_best_kg numeric, total_kg numeric);
    CREATE TABLE student_onboarding_profiles (is_competing boolean);
    INSERT INTO meet_results VALUES (130, NULL), (140, 550);
    INSERT INTO student_onboarding_profiles VALUES (true), (false);
  `);
  const migrate = readFileSync('db/migrations/0119-single-lift-meet.sql', 'utf8');
  db.none(migrate);
  db.none(migrate);
  expect(db.many('SELECT * FROM meet_results ORDER BY bench_best_kg')).toEqual([
    { bench_best_kg: 130, total_kg: null, event: 'three_lift' },
    { bench_best_kg: 140, total_kg: 550, event: 'three_lift' },
  ]);
  expect(db.many('SELECT competition_event FROM student_onboarding_profiles')).toEqual([
    { competition_event: 'three_lift' },
    { competition_event: 'three_lift' },
  ]);
  expect(() => {
    db.none("UPDATE meet_results SET event = 'squat'");
  }).toThrow();
  expect(() => {
    db.none("UPDATE student_onboarding_profiles SET competition_event = 'squat'");
  }).toThrow();
});

it('105 A7 keeps the 079 three-lift list and detail fields on an old POST', async () => {
  const saved = await create();
  expect(saved.status).toBe(201);
  const item = {
    id: saved.body.id,
    name: meet.name,
    meet_date: meet.meet_date,
    federation: 'IPF',
    weight_class: '76',
    equipment: 'raw',
    place: 3,
    entry_mode: 'best',
    squat_best_kg: '192.50',
    bench_best_kg: '100.00',
    deadlift_best_kg: '220.00',
    total_kg: '512.50',
    gl_points: '101.42',
    is_total_pr: true,
    event: 'three_lift',
    result_kg: '512.50',
    result_gl: '101.42',
  };
  expect((await api('get', base)).body).toEqual({ items: [item], events, target: null });
  expect(saved.body).toEqual({
    ...item,
    bodyweight_kg: '75.40',
    lights_recorded: false,
    from_target: false,
    attempts: [],
    records: { total: false, squat: true, bench: true, deadlift: true },
    previous_total_delta_kg: null,
    result_record: false,
    previous_result_delta_kg: null,
  });
  expect((await api('get', base + '/' + String(item.id))).body).toEqual(saved.body);
});

it.each([
  ['male', 'raw', 83, 150, '75.34'],
  ['female', 'raw', 75.4, 105, '80.87'],
  ['male', 'equipped', 105, 250, '77.63'],
  ['female', 'equipped', 63, 130, '78.45'],
] as const)(
  '105 A1 returns bench-only best and GL for %s %s',
  async (gender, equipment, bodyweight_kg, bench, gl) => {
    const saved = await create({
      event: 'bench',
      gender,
      equipment,
      bodyweight_kg,
      best: { bench },
    });
    expect(saved.status).toBe(201);
    const summary = {
      event: 'bench',
      result_kg: bench.toFixed(2),
      result_gl: gl,
      squat_best_kg: null,
      bench_best_kg: bench.toFixed(2),
      deadlift_best_kg: null,
      total_kg: null,
      gl_points: null,
      is_total_pr: false,
    };
    expect(saved.body).toMatchObject(summary);
    expect((await api('get', base)).body.items).toMatchObject([summary]);
    expect((await api('get', coachBase, ctx.coachToken)).body.items).toMatchObject([summary]);
    expect((await api('get', base + '/' + String(saved.body.id))).body).toEqual(saved.body);
  },
);

it('105 A2 scores only the deadlift, refuses extra bests and requires the selected lifts', async () => {
  const saved = await create({ event: 'deadlift', best: { squat: null, deadlift: 230 } });
  expect(saved.status).toBe(201);
  expect(saved.body).toMatchObject({
    event: 'deadlift',
    result_kg: '230.00',
    result_gl: null,
    squat_best_kg: null,
    bench_best_kg: null,
    deadlift_best_kg: '230.00',
    total_kg: null,
    gl_points: null,
    is_total_pr: false,
  });
  for (const event of ['bench', 'deadlift']) {
    const extra = await create({ event });
    expect(extra.status).toBe(422);
    expect(extra.body.fields).toEqual(['best']);
    expect((await create({ event, best: {} })).status).toBe(422);
  }
  expect((await create({ event: 'squat' })).status).toBe(422);
  expect((await create({ best: { bench: 130 } })).status).toBe(422);
  expect((await create({ event: 'bench', best: { bench: null } })).body).toMatchObject({
    result_kg: null,
    result_gl: null,
  });
});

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

function benchAttempts(padded = false) {
  const attempts = nine(true).map((a) => ({
    ...a,
    weight_kg: a.lift === 'bench' ? String(95 + 5 * a.attempt_no) : null,
    lights: a.attempt_no === 3 ? 'wrr' : 'wrw',
  }));
  return {
    entry_mode: 'attempts',
    best: null,
    attempts: padded ? attempts : attempts.filter((a) => a.lift === 'bench'),
  };
}

it.each([false, true])('105 A1 stores exactly three bench attempts (padded=%s)', async (padded) => {
  const saved = await create({ event: 'bench', ...benchAttempts(padded) });
  expect(saved.status).toBe(201);
  expect(saved.body).toMatchObject({
    result_kg: '105.00',
    result_gl: '80.87',
    total_kg: null,
    gl_points: null,
    squat_best_kg: null,
    bench_best_kg: '105.00',
    deadlift_best_kg: null,
    attempts: [
      { lift: 'bench', attempt_no: 1, weight_kg: '100.00', lights: 'wrw', good: true },
      { lift: 'bench', attempt_no: 2, weight_kg: '105.00', lights: 'wrw', good: true },
      { lift: 'bench', attempt_no: 3, weight_kg: '110.00', lights: 'wrr', good: false },
    ],
  });
  expect((await api('get', base + '/' + String(saved.body.id))).body).toEqual(saved.body);
});

it('105 A2 rejects weights outside the event and incomplete sets of attempts, including legacy padding', async () => {
  const three = benchAttempts();
  const extra = await create({ event: 'bench', ...three, attempts: nine(true) });
  expect(extra.status).toBe(422);
  expect(extra.body.fields).toEqual(['attempts']);
  expect((await create(three)).status).toBe(422);
  expect((await create({ event: 'deadlift', ...three })).status).toBe(422);
  const mixed = three.attempts.map((a) =>
    a.attempt_no === 1 ? { ...a, lift: 'squat', weight_kg: null } : a,
  );
  expect((await create({ event: 'bench', ...three, attempts: mixed })).status).toBe(422);
  const missed = await create({
    event: 'bench',
    ...three,
    lights_recorded: false,
    attempts: three.attempts.map(({ lift, attempt_no, weight_kg }) => ({
      lift,
      attempt_no,
      weight_kg,
      good: false,
    })),
  });
  expect(missed.status).toBe(201);
  expect(missed.body).toMatchObject({ result_kg: null, result_gl: null, bench_best_kg: null });
});

it('105 A3 preserves the stored event on legacy PUT and recomputes explicit event changes', async () => {
  const original = await create();
  expect(original.body.event).toBe('three_lift');
  const path = base + '/' + String(original.body.id);
  const edit = (patch: object) => api('put', path, ctx.boundStudentToken, { ...meet, ...patch });
  const single = await edit({ event: 'bench', best: { bench: 105 } });
  expect(single.body).toMatchObject({
    event: 'bench',
    result_kg: '105.00',
    result_gl: '80.87',
    total_kg: null,
    gl_points: null,
    squat_best_kg: null,
    deadlift_best_kg: null,
  });
  const legacy = await edit({ best: { squat: null, bench: 110, deadlift: null } });
  expect(legacy.body).toMatchObject({ event: 'bench', result_kg: '110.00', total_kg: null });
  const padded = await edit(benchAttempts(true));
  expect(padded.body).toMatchObject({ event: 'bench', result_kg: '105.00', result_gl: '80.87' });
  expect(padded.body.attempts).toHaveLength(3);
  for (const [patch, field] of [
    [{ best: { squat: 150, bench: 110, deadlift: null } }, 'best'],
    [{ ...benchAttempts(true), attempts: nine(true) }, 'attempts'],
    [
      {
        ...benchAttempts(true),
        attempts: benchAttempts(true).attempts.map((a, i) =>
          i === 0 ? { ...a, weight_kg: '100', lights: null } : a,
        ),
      },
      'attempts',
    ],
  ] as const) {
    const invalid = await edit(patch);
    expect(invalid.status).toBe(422);
    expect(invalid.body.fields).toEqual([field]);
    expect((await api('get', path)).body).toEqual(padded.body);
  }
  const restored = await edit({ event: 'three_lift' });
  expect(restored.body).toEqual(original.body);
});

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
it('105 A5 shares the target event with the coach, keeps it on old writes and clears it on removal or recording', async () => {
  const target = {
    is_competing: true,
    competition_event: 'bench',
    competition_date: meet.meet_date,
    target_weight_class: '76',
  };
  const put = (patch: object) =>
    api('put', '/students/me/onboarding', ctx.boundStudentToken, patch);
  expect((await put(target)).body).toMatchObject(target);
  expect((await put({ target_weight_class: '84' })).body.competition_event).toBe('bench');
  expect((await put({ competition_event: 'squat' })).status).toBe(400);
  for (const token of [ctx.boundStudentToken, ctx.coachToken]) {
    expect((await api('get', profilePath, token)).body.competition_event).toBe('bench');
  }
  expect((await api('get', base)).body).toEqual({
    items: [],
    events,
    target: {
      event: 'bench',
      competition_date: meet.meet_date,
      target_weight_class: '84',
      recorded: false,
    },
  });
  expect(
    (await put({ is_competing: false, competition_event: 'deadlift' })).body.competition_event,
  ).toBe('three_lift');
  expect((await api('get', base)).body.target).toBeNull();
  await setProfile({ ...target, competition_event: 'deadlift' });
  await create({ event: 'bench', best: { bench: 105 } });
  expect((await api('get', base)).body.target.event).toBe('deadlift');
  const saved = await create({ from_target: true, event: 'deadlift', best: { deadlift: 220 } });
  expect(saved.status).toBe(201);
  expect((await api('get', profilePath)).body).toMatchObject({
    competition_event: 'three_lift',
    is_competing: false,
    competition_date: null,
    target_weight_class: null,
  });
  expect((await api('get', base)).body.target).toBeNull();
});

it('A3/A4 saves a missing gender, clears only a created target, and reports a reselected recorded date', async () => {
  const target = {
    is_competing: true,
    competition_date: meet.meet_date,
    target_weight_class: '76',
  };
  await setProfile(target);
  expect((await api('get', base)).body).toEqual({
    items: [],
    events,
    target: {
      event: 'three_lift',
      competition_date: meet.meet_date,
      target_weight_class: '76',
      recorded: false,
    },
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
    event: 'three_lift',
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

it('105 A4 compares only earlier results in the same event, skipping misses and ties by date', async () => {
  const bench = (meet_date: string, kg: number | null) =>
    create({ meet_date, event: 'bench', best: { bench: kg } });
  const noRecords = { total: false, squat: false, bench: false, deadlift: false };
  const original = await create({ meet_date: '2025-01-01', best: { ...meet.best, bench: 140 } });
  const first = await bench('2025-02-01', 130);
  expect(first.body).toMatchObject({
    result_record: false,
    previous_result_delta_kg: null,
    previous_total_delta_kg: null,
    records: noRecords,
  });
  await bench('2025-02-03', null);
  const second = await bench('2025-03-01', 135);
  expect(second.body).toMatchObject({
    result_record: true,
    previous_result_delta_kg: '5.00',
    previous_total_delta_kg: null,
    records: noRecords,
  });
  await bench('2025-03-01', 160);
  expect((await api('get', base + '/' + String(second.body.id))).body).toEqual(second.body);
  await bench('2025-04-01', 100);
  expect((await bench('2025-05-01', 150)).body).toMatchObject({
    result_record: false,
    previous_result_delta_kg: '50.00',
  });
  const pull = await create({
    event: 'deadlift',
    meet_date: '2025-05-02',
    best: { deadlift: 580 },
  });
  expect(pull.body).toMatchObject({
    result_record: false,
    previous_result_delta_kg: null,
    records: noRecords,
  });
  const next = await create({ best: { ...meet.best, bench: 145 } });
  expect(next.body).toMatchObject({
    result_kg: '557.50',
    result_gl: next.body.gl_points,
    result_record: true,
    previous_result_delta_kg: '5.00',
    previous_total_delta_kg: '5.00',
    records: { total: true, squat: false, bench: true, deadlift: false },
  });
  const list = (await api('get', base)).body.items;
  expect(list.filter((item: { is_total_pr: boolean }) => item.is_total_pr)).toMatchObject([
    { id: next.body.id },
  ]);
  expect((await api('get', base + '/' + String(original.body.id))).body.is_total_pr).toBe(false);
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

async function promptSetup(oneRm = initialOneRm) {
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(ctx.db);
  await sql.raw(activityLedgerSchema()).execute(ctx.db);
  await sql`CREATE TABLE set_logs (id uuid, student_id uuid, logged_date date, logged_at timestamptz)`.execute(
    ctx.db,
  );
  await setProfile(oneRm);
}
async function prompts(): Promise<unknown> {
  const coach = await api('get', coachBase, ctx.coachToken);
  const overview = await api('get', '/coach/overview-alerts', ctx.coachToken);
  expect(coach.status).toBe(200);
  expect(overview.status).toBe(200);
  const prompt = coach.body.one_rm_prompt;
  expect(overview.body.meet_prompts).toEqual(
    prompt
      ? [
          {
            student_id: ids.boundStudent,
            meet_result_id: prompt.meet_result_id,
            meet_date: prompt.meet_date,
            name: prompt.name,
          },
        ]
      : [],
  );
  return prompt;
}

it('105 A7 keeps the legacy student order for same-day overview prompts', async () => {
  await promptSetup();
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.freeStudent,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  await api('put', '/students/me/onboarding', ctx.freeStudentToken, initialOneRm);
  await create({}, ctx.freeStudentToken);
  await create();
  const overview = await api('get', '/coach/overview-alerts', ctx.coachToken);
  expect(overview.body.meet_prompts).toMatchObject([
    { student_id: ids.freeStudent },
    { student_id: ids.boundStudent },
  ]);
});

it.each(['adopt', 'dismiss'])(
  '105 A6 uses the later bench-only title for %s even when both bests came from Saturday',
  async (action) => {
    await promptSetup();
    await create({ meet_date: '2025-12-06', best: { squat: 200, bench: 140, deadlift: 210 } });
    const sunday = await create({
      name: 'Bench',
      meet_date: '2025-12-07',
      event: 'bench',
      best: { bench: 110 },
    });
    // A newer deadlift that does not qualify must not take over the prompt title or be resolved.
    const monday = await create({
      meet_date: '2025-12-08',
      event: 'deadlift',
      best: { deadlift: 215 },
    });
    expect(await prompts()).toEqual({
      meet_result_id: sunday.body.id,
      meet_date: '2025-12-07',
      name: 'Bench',
      lifts: [
        { lift: 'squat', meet_kg: '200.00', current_one_rm_kg: '190.50', meet_date: '2025-12-06' },
        { lift: 'bench', meet_kg: '140.00', current_one_rm_kg: '100.00', meet_date: '2025-12-06' },
      ],
    });
    const changes = { squat_1rm_kg: '195.00', bench_1rm_kg: '105.00' };
    const decision = action === 'adopt' ? { action, one_rm: changes } : { action };
    expect((await act(String(sunday.body.id), decision)).status).toBe(200);
    expect(await prompts()).toBeNull();
    expect((await api('get', profilePath)).body).toMatchObject(
      action === 'adopt' ? { ...initialOneRm, ...changes } : initialOneRm,
    );
    await api('put', base + '/' + String(monday.body.id), ctx.boundStudentToken, {
      ...meet,
      meet_date: '2025-12-08',
      best: { deadlift: 230 },
    });
    expect(await prompts()).toMatchObject({
      meet_result_id: monday.body.id,
      lifts: [{ lift: 'deadlift' }],
    });
  },
);

const weekendOneRm = { ...initialOneRm, bench_1rm_kg: '95.00' };
const saturdayBench = {
  name: 'Saturday bench',
  meet_date: '2025-12-06',
  event: 'bench',
  best: { bench: 110 },
};
const sundayThreeLift = {
  name: 'Sunday three-lift',
  meet_date: '2025-12-07',
  best: { squat: 200, bench: 100, deadlift: 210 },
};

it.each(['Saturday', 'Sunday'])(
  '105 A6 shows the Saturday 110 under Sunday, then dismisses both (%s entered first)',
  async (first) => {
    await promptSetup(weekendOneRm);
    if (first === 'Saturday') await create(saturdayBench).expect(201);
    const sunday = await create(sundayThreeLift).expect(201);
    if (first === 'Sunday') await create(saturdayBench).expect(201);
    await create({ ...saturdayBench, meet_date: '2023-12-06', best: { bench: 150 } }).expect(201);
    expect(await prompts()).toEqual({
      meet_result_id: sunday.body.id,
      meet_date: '2025-12-07',
      name: 'Sunday three-lift',
      lifts: [
        { lift: 'squat', meet_kg: '200.00', current_one_rm_kg: '190.50', meet_date: '2025-12-07' },
        { lift: 'bench', meet_kg: '110.00', current_one_rm_kg: '95.00', meet_date: '2025-12-06' },
      ],
    });
    expect((await act(String(sunday.body.id), { action: 'dismiss' })).status).toBe(200);
    expect(await prompts()).toBeNull();
    expect((await api('get', profilePath)).body).toMatchObject(weekendOneRm);
  },
);

it('105 A6 still offers a backfilled Saturday after Sunday is dismissed without reopening older meets', async () => {
  await promptSetup(weekendOneRm);
  const sunday = await create(sundayThreeLift).expect(201);
  expect((await act(String(sunday.body.id), { action: 'dismiss' })).status).toBe(200);
  await create({ ...saturdayBench, meet_date: '2025-11-29', best: { bench: 150 } }).expect(201);
  expect(await prompts()).toBeNull();
  const saturday = await create(saturdayBench).expect(201);
  expect(await prompts()).toEqual({
    meet_result_id: saturday.body.id,
    meet_date: '2025-12-06',
    name: 'Saturday bench',
    lifts: [
      { lift: 'bench', meet_kg: '110.00', current_one_rm_kg: '95.00', meet_date: '2025-12-06' },
    ],
  });
});

it('105 A6 includes day 7 but not day 8 for each lift and takes the later tie in both views', async () => {
  await promptSetup();
  const sunday = await create({
    ...saturdayBench,
    name: 'Sunday bench',
    meet_date: '2025-12-07',
    best: { bench: null },
  }).expect(201);
  await create({ ...saturdayBench, meet_date: '2025-11-29', best: { bench: 150 } }).expect(201);
  await create({ ...saturdayBench, meet_date: '2025-11-30' }).expect(201);
  await create({ event: 'deadlift', meet_date: '2025-12-20', best: { deadlift: 210 } }).expect(201);
  const title = { meet_result_id: sunday.body.id, meet_date: '2025-12-07', name: 'Sunday bench' };
  const bench = { lift: 'bench', meet_kg: '110.00', current_one_rm_kg: '100.00' };
  expect(await prompts()).toEqual({
    ...title,
    lifts: [{ ...bench, meet_date: '2025-11-30' }],
  });
  await create(saturdayBench).expect(201);
  expect(await prompts()).toEqual({
    ...title,
    lifts: [{ ...bench, meet_date: '2025-12-06' }],
  });
});

it('A7/A8 excludes older meets outside the window, preserves training 1RMs on save and dismiss, and covers earlier dates', async () => {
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
    lifts: [
      { lift: 'squat', meet_kg: '192.50', current_one_rm_kg: '190.50', meet_date: meet.meet_date },
    ],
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
    events,
    target: {
      event: 'three_lift',
      competition_date: '2026-05-02',
      target_weight_class: '84',
      recorded: false,
    },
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
  const client = supertestApp(ctx.app);
  const response = await client
    .post(base)
    .set('Authorization', auth(ctx.boundStudentToken).Authorization)
    .set('Content-Type', 'application/json')
    .send('{"name":');
  expect(response.status).toBe(422);
  expect(response.body).toEqual({ error: 'VALIDATION_FAILED', fields: ['body'] });
});
