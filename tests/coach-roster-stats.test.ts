import { coachRosterStats } from '../src/handlers/coach-roster-stats';
import { listCoachStudents } from '../src/handlers/coach-students';
import { expect, it } from 'vitest';

import { request } from './helpers/inMemoryRequest';
import { auth, ids, makeContext } from './helpers/studentActions';

const path = '/coach/roster-stats';

it('defaults to six consecutive months ending in the coach’s current month', async () => {
  const ctx = await makeContext();
  const response = await request(ctx.app).get(path).set(auth(ctx.coachToken));
  expect(response.status).toBe(200);
  expect(response.body.months).toHaveLength(6);
  expect(response.body.months[5].month).toBe(
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }).slice(0, 7),
  );
});

it('counts each binding and ending in local time and counts distinct active students', async () => {
  const { db } = await makeContext();
  const now = new Date('2026-08-01T00:00:00Z');
  await db.updateTable('users').set({ suspended_at: now }).where('id', '=', ids.trainee).execute();
  const pair = { coach_id: ids.coach, student_id: ids.trainee, expired_at: now };
  await db
    .updateTable('bind_requests')
    .set({ submitted_at: new Date('2026-07-31T16:00:00Z') })
    .where('coach_id', '=', ids.coach)
    .execute();
  await db
    .insertInto('bind_requests')
    .values([
      {
        ...pair,
        status: 'ended',
        submitted_at: new Date('2026-06-15Z'),
        responded_at: new Date('2026-07-31T15:30:00Z'),
        ended_at: new Date('2026-07-31T16:00:00Z'),
      },
      {
        ...pair,
        status: 'ended',
        submitted_at: new Date('2026-07-10Z'),
        ended_at: new Date('2026-07-11Z'),
      },
      { ...pair, status: 'pending', submitted_at: now },
      { ...pair, coach_id: ids.otherCoach, status: 'ended', submitted_at: now, ended_at: now },
    ])
    .execute();
  const stats = await coachRosterStats(db, ids.coach, 3, now);
  expect(stats.months).toEqual([
    { month: '2026-06', active_at_end: 0, added: 0, ended: 0 },
    { month: '2026-07', active_at_end: 1, added: 2, ended: 1 },
    { month: '2026-08', active_at_end: 1, added: 1, ended: 1 },
  ]);
  expect(stats.months.at(-1)?.active_at_end).toBe((await listCoachStudents(db, ids.coach)).length);
  await db
    .updateTable('users')
    .set({ timezone: 'America/Los_Angeles' })
    .where('id', '=', ids.coach)
    .execute();
  expect((await coachRosterStats(db, ids.coach, 1, now)).months).toEqual([
    { month: '2026-07', active_at_end: 1, added: 3, ended: 2 },
  ]);
});

it('requires coach authorization and rejects invalid months', async () => {
  const ctx = await makeContext();
  expect((await request(ctx.app).get(path)).status).toBe(401);
  expect((await request(ctx.app).get(path).set(auth(ctx.traineeToken))).status).toBe(403);
  for (const months of ['0', '13', 'abc', '1.5']) {
    const response = await request(ctx.app)
      .get(path + '?months=' + months)
      .set(auth(ctx.coachToken));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_months' });
  }
});

it('deduplicates overlapping historical bonds and evaluates the current snapshot at request time', async () => {
  const { db } = await makeContext();
  const now = new Date('2026-01-01T00:00:00Z');
  await db
    .updateTable('bind_requests')
    .set({ submitted_at: new Date('2025-11-01Z') })
    .where('coach_id', '=', ids.coach)
    .execute();
  await db
    .insertInto('bind_requests')
    .values({
      coach_id: ids.coach,
      student_id: ids.trainee,
      status: 'ended',
      submitted_at: new Date('2025-12-01Z'),
      ended_at: now,
      expired_at: now,
    })
    .execute();
  await db
    .insertInto('bind_requests')
    .values({
      coach_id: ids.coach,
      student_id: ids.otherStudent,
      status: 'ended',
      submitted_at: new Date('2026-01-01T01:00:00Z'),
      ended_at: new Date('2026-01-01T02:00:00Z'),
      expired_at: now,
    })
    .execute();
  expect((await coachRosterStats(db, ids.coach, 2, now)).months).toEqual([
    { month: '2025-12', active_at_end: 1, added: 1, ended: 0 },
    { month: '2026-01', active_at_end: 1, added: 1, ended: 2 },
  ]);
});
