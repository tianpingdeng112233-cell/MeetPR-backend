import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { beforeEach, afterEach, it, expect } from 'vitest';
import {
  createPublishedPlan,
  makeContext,
  ids,
  auth,
  type TestContext,
} from '../helpers/studentActions';
import { request } from '../helpers/inMemoryRequest';
import { supertestApp } from '../helpers/supertest';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await makeContext();
  await ctx.db
    .updateTable('bind_requests')
    .set({ status: 'ended' })
    .where('coach_id', '=', ids.otherCoach)
    .execute();
  await sql.raw(readFileSync('db/migrations/0102-plan-groups.sql', 'utf8')).execute(ctx.db);
});
afterEach(async () => ctx.db.destroy());
const plans = [1, 8, 15].map((d, i) => ({
  name: 'cycle ' + String(i + 1),
  start_date: '2027-02-' + String(d).padStart(2, '0'),
  plan_weeks: 1,
}));
const body = { trainee_id: ids.trainee, name: '  Spring  ', plans };
function post(payload: object = body) {
  return supertestApp(ctx.app).post('/plan-groups').set(auth(ctx.coachToken)).send(payload);
}
it('creates three successive drafts, and recalculates positions across coach reads after deletion', async () => {
  const res = await post();
  expect(res.status).toBe(201);
  const group = { id: expect.any(String), name: 'Spring' };
  expect(res.body.group).toEqual(group);
  expect(res.body.plans).toMatchObject(
    plans.map((p, i) => ({
      name: p.name,
      status: 'draft',
      source: 'coach',
      kind: 'regular',
      group: { ...res.body.group, position: i + 1, size: 3 },
    })),
  );
  const [first, middle, last] = res.body.plans as [{ id: string }, { id: string }, { id: string }];
  expect(
    (
      await request(ctx.app)
        .delete('/plans/' + middle.id)
        .set(auth(ctx.coachToken))
    ).status,
  ).toBe(204);
  const expected = { ...res.body.group, position: 2, size: 2 };
  expect(
    (
      await request(ctx.app)
        .get('/plans/' + last.id + '?include_rest_days=true')
        .set(auth(ctx.coachToken))
    ).body.group,
  ).toEqual(expected);
  expect(
    (
      await request(ctx.app)
        .get('/students/' + ids.trainee + '/plans')
        .set(auth(ctx.coachToken))
    ).body.plans,
  ).toEqual(expect.arrayContaining([expect.objectContaining({ id: last.id, group: expected })]));
  const fixture = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plan_days')
    .set({ plan_id: last.id })
    .where('id', '=', fixture.dayId)
    .execute();
  const published = await request(ctx.app)
    .post('/plans/' + last.id + '/publish')
    .set(auth(ctx.coachToken));
  expect(published.status).toBe(200);
  expect(published.body.group).toEqual(expected);
  const handoff = await request(ctx.app)
    .get('/students/' + ids.trainee + '/plan-handoff')
    .set(auth(ctx.coachToken));
  expect(handoff.body.plans).toContainEqual(
    expect.objectContaining({ id: last.id, group: expected }),
  );
  expect(
    (
      await request(ctx.app)
        .get('/students/' + ids.trainee + '/plan-handoff')
        .set(auth(ctx.traineeToken))
    ).body.plans.find((p: { id: string }) => p.id === last.id),
  ).not.toHaveProperty('group');
  expect(
    (
      await request(ctx.app)
        .delete('/plans/' + first.id)
        .set(auth(ctx.coachToken))
    ).status,
  ).toBe(204);
  expect(
    (
      await request(ctx.app)
        .patch('/plans/' + last.id)
        .set(auth(ctx.coachToken))
        .send({ name: 'updated' })
    ).body.group,
  ).toEqual({ ...res.body.group, position: 1, size: 1 });
});
it('rejects published overlap without saving the group or any drafts', async () => {
  const solo = await request(ctx.app)
    .post('/plans')
    .set(auth(ctx.coachToken))
    .send({ ...plans[2], trainee_id: ids.trainee, source: 'coach' });
  expect(solo.body.group).toBeNull();
  await ctx.db
    .updateTable('plans')
    .set({ status: 'published' })
    .where('id', '=', String(solo.body.id))
    .execute();
  const res = await post();
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({
    error: 'PLAN_DATES_OVERLAP',
    conflicts: [
      { id: solo.body.id, name: 'cycle 3', start_date: '2027-02-15', end_date: '2027-02-21' },
    ],
  });
  expect(await ctx.db.selectFrom('plans').select('id').execute()).toHaveLength(1);
  expect(await ctx.db.selectFrom('plan_groups').select('id').execute()).toHaveLength(0);
});
it('allows gaps of one and six days in the same group and preserves cycle order', async () => {
  const members = [
    plans[0],
    { ...plans[1], start_date: '2027-02-09' },
    { ...plans[2], start_date: '2027-02-22' },
  ];
  const res = await post({ ...body, plans: members });
  expect(res.status, res.text).toBe(201);
  expect(res.body.plans).toMatchObject(
    plans.map((plan, i) => ({
      name: plan.name,
      group: { ...res.body.group, position: i + 1, size: 3 },
    })),
  );
});
it.each([
  ['a seven-day gap', '2027-02-15'],
  ['a one-day overlap', '2027-02-07'],
])('rejects %s without saving the group or any drafts', async (_, start_date) => {
  const res = await post({ ...body, plans: [plans[0], { ...plans[1], start_date }] });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('plan_group_not_contiguous');
  expect(await ctx.db.selectFrom('plans').select('id').execute()).toHaveLength(0);
  expect(await ctx.db.selectFrom('plan_groups').select('id').execute()).toHaveLength(0);
});
it('rejects a published plan entirely inside the gap between cycles', async () => {
  const { planId } = await createPublishedPlan(ctx);
  const dates = { start_date: '2027-02-10', end_date: '2027-02-11' };
  await ctx.db
    .updateTable('plans')
    .set({ ...dates, plan_weeks: 1 })
    .where('id', '=', planId)
    .execute();
  const res = await post({
    ...body,
    plans: [plans[0], { ...plans[1], start_date: '2027-02-14' }],
  });
  expect(res.status, res.text).toBe(409);
  expect(res.body).toEqual({
    error: 'PLAN_DATES_OVERLAP',
    conflicts: [{ id: planId, name: 'Published Block', ...dates }],
  });
  expect(await ctx.db.selectFrom('plans').select('id').execute()).toEqual([{ id: planId }]);
  expect(await ctx.db.selectFrom('plan_groups').select('id').execute()).toHaveLength(0);
});
it.each([1, 7])('rejects %i members', async (n) => {
  expect((await post({ ...body, plans: Array(n).fill(plans[0]) })).status).toBe(400);
});
it('requires an accepted relationship and coach authentication', async () => {
  expect((await post({ ...body, trainee_id: ids.otherStudent })).status).toBe(403);
  expect((await request(ctx.app).post('/plan-groups').send(body)).status).toBe(401);
});

it('rejects a member addressed to a different student', async () => {
  expect(
    (await post({ ...body, plans: [{ ...plans[0], trainee_id: ids.otherStudent }, plans[1]] }))
      .status,
  ).toBe(400);
});
it('returns the effective end when a published training day extends into the group', async () => {
  const fixture = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2027-01-25', end_date: '2027-01-31' })
    .where('id', '=', fixture.planId)
    .execute();
  await ctx.db
    .updateTable('plan_days')
    .set({ week_number: 2, day_of_week: 1 })
    .where('id', '=', fixture.dayId)
    .execute();
  const response = await post();
  expect(response.status).toBe(409);
  expect(response.body.conflicts).toEqual([
    {
      id: fixture.planId,
      name: 'Published Block',
      start_date: '2027-01-25',
      end_date: '2027-02-01',
    },
  ]);
});

it('accepts four-digit calendar years supported by single-plan creation', async () => {
  const members = ['0099-12-27', '0100-01-03'].map((start_date) => ({
    name: 'Winter',
    plan_weeks: 1,
    start_date,
  }));
  expect((await post({ ...body, plans: members })).status).toBe(201);
});
it.each(['   ', 'x'.repeat(61)])('rejects an invalid group name', async (name) => {
  expect((await post({ ...body, name })).status).toBe(400);
});

it('returns the group on coach plan detail', async () => {
  const created = await post();
  expect(created.status).toBe(201);
  const path = '/plans/' + String(created.body.plans[1].id);
  const coach = await request(ctx.app).get(path).set(auth(ctx.coachToken));
  expect(coach.status).toBe(200);
  expect(coach.body.group).toEqual({ ...created.body.group, position: 2, size: 3 });
});
