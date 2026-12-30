import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LiftFamily } from '../src/db/types';
import { detectSetLogPr } from '../src/handlers/pr-detection';
import {
  activityLedgerSchema,
  auth,
  ids,
  makeContext,
  signToken,
  type TestContext,
} from './helpers/bindEval';
import * as actions from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

const student = ids.boundStudent;
const path = '/coach/students/' + student;
const today = '2026-12-30';
const yesterday = '2026-12-29';
const now = '2026-12-30T10:00:00.123Z';
const earlier = '2026-12-29T01:00:00.456Z';
const later = '2026-12-30T10:01:00.789Z';
const initial = { squat_1rm_kg: '152.50', bench_1rm_kg: '95.00', deadlift_1rm_kg: '162.50' };
let ctx: TestContext;
let api: ReturnType<typeof supertestApp>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
  ctx = await makeContext();
  api = supertestApp(ctx.app);
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(ctx.db);
  await sql.raw(activityLedgerSchema()).execute(ctx.db);
  await sql
    .raw(
      `
    ALTER TABLE exercises ADD COLUMN competition_stance text;
    CREATE TABLE set_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), student_id uuid, exercise_id uuid,
      plan_exercise_id uuid, set_index int, weight_kg numeric(6,2), reps int,
      logged_date date, logged_at timestamptz DEFAULT now(), filled_by text,
      is_warmup boolean DEFAULT false, assumed boolean DEFAULT false,
      completed boolean DEFAULT true, failed boolean DEFAULT false
    );
  `,
    )
    .execute(ctx.db);
  await ctx.db
    .insertInto('student_onboarding_profiles')
    .values({ user_id: student, gender: 'female', ...initial })
    .execute();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx.db.destroy();
});

const overview = (token = ctx.coachToken) =>
  api.get('/coach/overview-alerts').set(auth(token)).expect(200);
interface Card {
  lift: LiftFamily;
  kg: string;
  seen_through: string;
}
async function cards(token = ctx.coachToken): Promise<Card[]> {
  const result = (await overview(token)).body.one_rm_suggestions;
  expect(result).toBeInstanceOf(Array);
  return result as Card[];
}
async function cardFor(lift: LiftFamily = 'squat') {
  const card = (await cards()).find((c) => c.lift === lift);
  if (!card) throw new Error('Missing suggestion for ' + lift);
  return card;
}
const profile = () =>
  api
    .get('/students/' + student + '/onboarding')
    .set(auth(ctx.coachToken))
    .expect(200);
const put = (patch: object, token = ctx.coachToken) =>
  api
    .put(path + '/one-rm')
    .set(auth(token))
    .send(patch);
const post = (lift: string, body: object, token = ctx.coachToken) =>
  api
    .post(path + '/one-rm-suggestions/' + lift)
    .set(auth(token))
    .send(body);
const answer = ({ lift, kg, seen_through }: Card, action = 'ignore', token = ctx.coachToken) =>
  post(lift, { action, kg, seen_through }, token);

async function log(kg: number, date: string, reps = 1) {
  const row = await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: student,
      exercise_id: ids.exercise,
      set_index: 0,
      weight_kg: String(kg),
      reps,
      completed: true,
      logged_date: date,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
async function pr(kg = 155, date = yesterday, at = earlier, lift: LiftFamily = 'squat', reps = 1) {
  const id = await log(kg, date, reps);
  await ctx.db
    .insertInto('student_events')
    .values({
      student_id: student,
      coach_id: ids.coach,
      event_type: 'pr_e1rm',
      session_date: date,
      occurred_at: new Date(earlier),
      created_at: new Date(at),
      dedup_key: randomUUID(),
      payload: JSON.stringify({
        metric: 'actual_weight',
        family: lift,
        set_log_id: id,
        weight_kg: kg,
      }),
    })
    .execute();
  return id;
}
async function start(date = today) {
  await ctx.db
    .insertInto('training_sessions')
    .values({
      student_id: student,
      session_date: date,
      status: 'in_progress',
      started_at: new Date(earlier),
      last_set_at: new Date(earlier),
    })
    .execute();
}
async function finish(
  at = now,
  type: 'session_completed' | 'session_partial' = 'session_completed',
  date = today,
) {
  await ctx.db
    .insertInto('student_events')
    .values({
      student_id: student,
      event_type: type,
      session_date: date,
      occurred_at: new Date(earlier),
      created_at: new Date(at),
      dedup_key: randomUUID(),
    })
    .execute();
}
async function meet(
  kg: number,
  date = '2025-01-10',
  event: 'deadlift' | 'three_lift' = 'three_lift',
  id?: string,
) {
  const base = '/students/me/meet-results';
  const res = await (id ? api.put(base + '/' + id) : api.post(base))
    .set(auth(ctx.boundStudentToken))
    .send({
      name: 'Open',
      meet_date: date,
      federation: 'IPF',
      weight_class: '76',
      bodyweight_kg: '75.40',
      equipment: 'raw',
      entry_mode: 'best',
      event,
      best: event === 'deadlift' ? { deadlift: kg } : { squat: kg, bench: null, deadlift: null },
    })
    .expect(id ? 200 : 201);
  return String(res.body.id);
}

it.each(['session_completed', 'session_partial'] as const)(
  '111 A1 waits for %s and never writes training 1RM',
  async (type) => {
    await log(150, yesterday);
    await start();
    const id = await log(155, today);
    await ctx.db.transaction().execute((trx) => detectSetLogPr(trx, student, id));
    expect(await cards()).toEqual([]);
    await finish(later, type);
    expect(await cards()).toEqual([
      {
        student_id: student,
        lift: 'squat',
        current_kg: '152.50',
        kg: '155.00',
        source: 'training',
        source_id: id,
        source_date: today,
        at: later,
        seen_through: later,
      },
    ]);
    expect((await profile()).body).toMatchObject(initial);
  },
);
it('111 A2 uses actual weight for triples and only the heaviest same-day PR', async () => {
  await pr(155, today, earlier, 'squat', 3);
  await finish();
  expect(await cards()).toMatchObject([{ kg: '155.00' }]);
  await pr(157.5, today, later);
  expect(await cards()).toMatchObject([{ kg: '157.50', at: later }]);
});
it('111 A3 rechecks the live set, ownership, flags, reps and weight even after a PR', async () => {
  const id = await pr();
  const change = () => ctx.db.updateTable('set_logs').where('id', '=', id);
  for (const patch of [
    { is_warmup: true },
    { failed: true },
    { assumed: true },
    { filled_by: 'silent' as const },
    { reps: 0 },
    { completed: false },
    { weight_kg: '152.50' },
    { weight_kg: null },
    { student_id: ids.freeStudent },
  ]) {
    await change().set(patch).execute();
    expect(await cards()).toEqual([]);
    await change()
      .set({
        is_warmup: false,
        failed: false,
        assumed: false,
        filled_by: null,
        reps: 1,
        completed: true,
        weight_kg: '153.5',
        student_id: student,
      })
      .execute();
    expect(await cards()).toMatchObject([{ kg: '153.50' }]);
  }
  await ctx.db.deleteFrom('set_logs').where('id', '=', id).execute();
  expect(await cards()).toEqual([]);
});
it('111 A3 excludes non-competition logs and legacy estimated PR events', async () => {
  await ctx.db
    .updateTable('exercises')
    .set({ is_competition_lift: false })
    .where('id', '=', ids.exercise)
    .execute();
  const id = await log(180, yesterday);
  await ctx.db.transaction().execute((trx) => detectSetLogPr(trx, student, id));
  await ctx.db
    .insertInto('student_events')
    .values({
      student_id: student,
      event_type: 'pr_e1rm',
      session_date: yesterday,
      occurred_at: new Date(),
      dedup_key: randomUUID(),
      payload: JSON.stringify({ set_log_id: id, family: 'squat', e1rm: 200 }),
    })
    .execute();
  expect(await cards()).toEqual([]);
});
it('111 A4 adopts once, updates onboarding and answers lighter training and meet results', async () => {
  await pr(154);
  const adopted = await pr(155);
  await meet(153);
  const result = await answer(await cardFor(), 'adopt').expect(200);
  const expected = { ...initial, squat_1rm_kg: '155.00' };
  expect(result.body).toEqual({ ...expected, updated_at: expect.any(String) });
  expect((await profile()).body).toMatchObject(expected);
  expect(await cards()).toEqual([]);
  // The raised baseline alone would hide all old candidates. An edit proves
  // adoption also recorded the answer against the original event.
  await ctx.db
    .updateTable('set_logs')
    .set({ weight_kg: '165' })
    .where('id', '=', adopted)
    .execute();
  expect(await cards()).toEqual([]);
});
it('111 A5 ignores through the newest lighter result, without regressing or suppressing tomorrow', async () => {
  await pr();
  await meet(154);
  const card = await cardFor();
  expect(card).toMatchObject({ kg: '155.00', at: earlier, seen_through: now });
  await answer(card).expect(204);
  await answer(card).expect(204);
  await answer({ ...card, seen_through: earlier }).expect(204);
  expect(await cards()).toEqual([]);
  expect((await profile()).body).toMatchObject(initial);
  await pr(160, today, later);
  await finish(later);
  expect(await cards()).toMatchObject([{ kg: '160.00' }]);
});
it('111 A6 keeps a later completed PR when ignoring a stale card', async () => {
  await pr();
  const card = await cardFor();
  await pr(160, today, now);
  await finish(later);
  vi.setSystemTime(new Date(later));
  await answer(card).expect(204);
  expect(await cards()).toMatchObject([{ kg: '160.00' }]);
});
it('111 A6 clamps future answers to the server clock', async () => {
  await pr();
  const card = await cardFor();
  await answer({ ...card, seen_through: '2099-01-01T00:00:00Z' }).expect(204);
  expect(await cards()).toEqual([]);
  vi.setSystemTime(new Date(later));
  await pr(160, today, later);
  await finish(later);
  expect(await cards()).toMatchObject([{ kg: '160.00' }]);
});
it.each(['manual', 'ignore'])(
  '111 A7 a %s answer before completion leaves the in-progress PR eligible',
  async (action) => {
    await meet(154);
    await start();
    await pr(155, today, earlier);
    if (action === 'manual') await put({ squat_1rm_kg: '153' }).expect(200);
    else await answer(await cardFor()).expect(204);
    expect(await cards()).toEqual([]);
    await finish(later);
    expect(await cards()).toMatchObject([{ kg: '155.00', at: later }]);
  },
);
it('111 A8 lowering squat only answers squat, with new records still eligible', async () => {
  await pr();
  await pr(100, yesterday, earlier, 'bench');
  await pr(170, yesterday, earlier, 'deadlift');
  await put({ squat_1rm_kg: '140' }).expect(200);
  expect((await cards()).map((c) => c.lift).sort()).toEqual(['bench', 'deadlift']);
  await pr(160, today, later);
  await finish(later);
  expect(await cards()).toContainEqual(
    expect.objectContaining({ kg: '160.00', current_kg: '140.00' }),
  );
});
it('111 A9 anchors each lift at its latest meet, includes day -7, excludes -8, and reopens edits', async () => {
  await meet(190, '2025-01-02', 'deadlift');
  const id = await meet(170, '2025-01-03', 'deadlift');
  await meet(165, '2025-01-10', 'deadlift');
  expect(await cards()).toMatchObject([
    {
      lift: 'deadlift',
      current_kg: '162.50',
      kg: '170.00',
      source: 'meet',
      source_id: id,
      source_date: '2025-01-03',
    },
  ]);
  await answer(await cardFor('deadlift')).expect(204);
  expect(await cards()).toEqual([]);
  vi.setSystemTime(new Date(later));
  await meet(175, '2025-01-03', 'deadlift', id);
  expect(await cards()).toMatchObject([{ kg: '175.00', at: later }]);
});
it('111 A10 compares both sources, breaking ties by training then newest date', async () => {
  await pr();
  const newer = await pr(155, today, now);
  await finish();
  await meet(155);
  expect(await cards()).toMatchObject([{ source: 'training', source_id: newer }]);
  await meet(156);
  expect(await cards()).toMatchObject([{ source: 'meet', kg: '156.00' }]);
});
it('111 A10 prefers yesterday’s 155 training PR but answers through today’s 155 meet', async () => {
  const id = await pr(155, yesterday, earlier);
  await meet(155, today);
  expect(await cards()).toMatchObject([
    { source: 'training', source_id: id, source_date: yesterday, at: earlier, seen_through: now },
  ]);
});
it('111 A11 rejects changed and already handled adopts without changing either value', async () => {
  await pr();
  const old = await cardFor();
  await pr(160, today, now);
  await finish();
  const conflict = { error: 'ONE_RM_SUGGESTION_CHANGED' };
  await answer({ ...old, seen_through: now }, 'adopt').expect(409, conflict);
  expect(await cards()).toMatchObject([{ kg: '160.00' }]);
  expect((await profile()).body).toMatchObject(initial);
  const current = await cardFor();
  await answer(current).expect(204);
  await answer(current, 'adopt').expect(409, conflict);
  expect((await profile()).body).toMatchObject(initial);
});
it('111 A11 rejects malformed answers before writing', async () => {
  const good = { action: 'adopt', kg: '155.00', seen_through: now };
  await post('press', good).expect(400);
  for (const body of [
    {},
    { ...good, action: 'copy' },
    { ...good, seen_through: 'bad' },
    { action: 'ignore', kg: '155' },
    ...['0', '1000', '1.001', 'NaN'].map((kg) => ({ ...good, kg })),
  ])
    await post('squat', body).expect(400);
});
it('111 A12 restricts both writes and overview to active coaches, answers follow the student', async () => {
  await pr();
  await pr(110, yesterday, earlier, 'bench');
  const card = await cardFor();
  const other = ctx.otherCoachToken;
  expect(await cards(other)).toEqual([]);
  await answer(card, 'ignore', other).expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  await put({ squat_1rm_kg: 120 }, other).expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  await answer(card).expect(204);
  await ctx.db
    .updateTable('bind_requests')
    .set({ status: 'ended' })
    .where('id', '=', ids.acceptedBindRequest)
    .execute();
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: student,
      coach_id: ids.otherCoach,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  expect(await cards(other)).toMatchObject([{ lift: 'bench' }]);
  expect(await cards()).toEqual([]);
  await answer(card).expect(403);
});
it.each(['unbind', 'delete'])(
  '111 R5 returns 403 on %s after the initial bond check',
  async (change) => {
    // Use the fixture with a query hook to interleave the change before the student lock.
    const trainee = actions.ids.trainee;
    let changed = false;
    const race = await actions.makeContext(undefined, {
      afterQuery: async (query) => {
        if (changed || !query.includes('from "bind_requests"')) return;
        changed = true;
        if (change === 'delete')
          await race.db.deleteFrom('users').where('id', '=', trainee).execute();
        else
          await race.db
            .updateTable('bind_requests')
            .set({ status: 'ended' })
            .where('student_id', '=', trainee)
            .execute();
      },
    });
    try {
      await supertestApp(race.app)
        .post('/coach/students/' + trainee + '/one-rm-suggestions/squat')
        .set(actions.auth(race.coachToken))
        .send({ action: 'ignore', kg: '155.00', seen_through: now })
        .expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
      expect(changed).toBe(true);
    } finally {
      await race.db.destroy();
    }
  },
);
it('111 A13 requires a current baseline and rejects 1000 kg', async () => {
  await ctx.db
    .updateTable('student_onboarding_profiles')
    .set({ squat_1rm_kg: null })
    .where('user_id', '=', student)
    .execute();
  await pr();
  await meet(160);
  await pr(1000, yesterday, earlier, 'bench');
  expect(await cards()).toEqual([]);
});
it('111 A14 uses local calendar days 0..13; only past dates without sessions qualify as backfills', async () => {
  vi.setSystemTime(new Date('2026-12-30T16:01:00Z'));
  ctx.coachToken = signToken(ids.coach, 'coach');
  await pr(190, '2026-12-17');
  await pr(180, '2026-12-31');
  await pr(175, '2027-01-01');
  await finish(now, 'session_completed', '2027-01-01');
  await start(today);
  await pr(170, today);
  await pr(155, '2026-12-18');
  expect(await cards()).toMatchObject([{ kg: '155.00', source_date: '2026-12-18', at: earlier }]);
});
it('111 A14a waits for the new date to finish even after ignoring another card', async () => {
  await start(yesterday);
  const id = await pr();
  await finish(earlier, 'session_completed', yesterday);
  await start();
  await ctx.db.updateTable('set_logs').set({ logged_date: today }).where('id', '=', id).execute();
  expect(await cards()).toEqual([]);
  await meet(154, today);
  const other = await cardFor();
  expect(other).toMatchObject({ source: 'meet', kg: '154.00', seen_through: now });
  await answer(other).expect(204);
  expect(await cards()).toEqual([]);
  vi.setSystemTime(new Date(later));
  await finish(later);
  expect(await cards()).toMatchObject([
    { source: 'training', source_id: id, source_date: today, at: later, seen_through: later },
  ]);
});
it('111 A14a drops a completed PR moved to tomorrow', async () => {
  const id = await pr(155, today, earlier);
  await finish();
  expect(await cards()).toMatchObject([{ source_id: id }]);
  await ctx.db
    .updateTable('set_logs')
    .set({ logged_date: '2026-12-31' })
    .where('id', '=', id)
    .execute();
  expect(await cards()).toEqual([]);
});
it('111 A14a finds a recent PR moved into the window and checks the new day for a session', async () => {
  const id = await pr(155, '2026-12-01', earlier);
  await ctx.db
    .updateTable('set_logs')
    .set({ logged_date: yesterday })
    .where('id', '=', id)
    .execute();
  expect(await cards()).toMatchObject([{ source_id: id, source_date: yesterday, at: earlier }]);
  await start(yesterday);
  expect(await cards()).toEqual([]);
});
it('111 A14a keeps the original appearance time when an old PR is moved into the window', async () => {
  const original = '2026-12-01T01:00:00.123Z';
  const id = await pr(155, '2026-12-01', original);
  await ctx.db
    .updateTable('set_logs')
    .set({ logged_date: yesterday, logged_at: new Date(now) })
    .where('id', '=', id)
    .execute();
  expect(await cards()).toMatchObject([{ source_id: id, source_date: yesterday, at: original }]);
});
it('111 A15 keeps legacy prompts and PUT responses and excludes legacy dismissals (A9)', async () => {
  const id = await meet(160);
  const prompt = { meet_result_id: id, meet_date: '2025-01-10', name: 'Open' };
  const legacy = path + '/meet-results';
  const coach = auth(ctx.coachToken);
  expect((await overview()).body.meet_prompts).toEqual([{ student_id: student, ...prompt }]);
  expect((await api.get(legacy).set(coach).expect(200)).body.one_rm_prompt).toEqual({
    ...prompt,
    lifts: [
      {
        lift: 'squat',
        meet_kg: '160.00',
        current_one_rm_kg: '152.50',
        meet_date: '2025-01-10',
      },
    ],
  });
  await api
    .post(legacy + '/' + id + '/one-rm-prompt')
    .set(coach)
    .send({ action: 'dismiss' })
    .expect(200, { one_rm: null });
  expect(await cards()).toEqual([]);
  expect((await overview()).body.meet_prompts).toEqual([]);
  expect((await put({ bench_1rm_kg: 100 }).expect(200)).body).toEqual({
    ...initial,
    bench_1rm_kg: '100.00',
    updated_at: expect.any(String),
  });
});

it('111 A7 reopening and finishing again does not revive an answered set', async () => {
  await start();
  await pr(155, today, earlier);
  await finish(now, 'session_partial');
  await answer(await cardFor()).expect(204);
  vi.setSystemTime(new Date(later));
  await finish(later);
  expect(await cards()).toEqual([]);
  await pr(160, today, later);
  expect(await cards()).toMatchObject([{ kg: '160.00', at: later }]);
});
