import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auth, ids, makeContext, signToken, type TestContext } from './helpers/studentActions';
import { supertestApp as request } from './helpers/supertest';

const path = '/coach/alert-states';
const now = new Date('2026-12-19T12:00:00Z');
const later = new Date('2026-12-19T12:05:00Z');
let ctx: TestContext;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now });
  ctx = await makeContext();
  const migration = readFileSync('db/migrations/0108-coach-alert-states.sql', 'utf8');
  await sql.raw(migration).execute(ctx.db);
});

afterEach(async () => {
  vi.useRealTimers();
  await ctx.db.destroy();
});

const get = (token = ctx.coachToken) => request(ctx.app).get(path).set(auth(token));
const post = (action: string, keys: string[], token = ctx.coachToken) =>
  request(ctx.app).post(path).set(auth(token)).send({ action, keys });

describe('coach alert states', () => {
  it('isolates coaches even when both use the same opaque key', async () => {
    const key = ' 计划:42 ';
    const response = await post('shown', [key]);
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect((await get(ctx.otherCoachToken)).body).toEqual({ states: [] });
    expect((await post('dismissed', [key], ctx.otherCoachToken)).status).toBe(204);
    expect((await get()).body).toEqual({
      states: [{ key, shown_at: now.toISOString(), dismissed_at: null }],
    });
    expect((await get(ctx.otherCoachToken)).body).toEqual({
      states: [{ key, shown_at: null, dismissed_at: now.toISOString() }],
    });
  });

  it.each(['shown', 'dismissed'])('preserves the first %s time across retries', async (action) => {
    expect((await post(action, ['a', 'a'])).status).toBe(204);
    vi.setSystemTime(later);
    expect((await post(action, ['a'])).status).toBe(204);
    expect((await get()).body).toEqual({
      states: [
        { key: 'a', shown_at: null, dismissed_at: null, [action + '_at']: now.toISOString() },
      ],
    });
  });

  it('records dismissal without losing the earlier shown time', async () => {
    expect((await post('shown', ['a'])).status).toBe(204);
    vi.setSystemTime(later);
    expect((await post('dismissed', ['a'])).status).toBe(204);
    expect((await get()).body).toEqual({
      states: [{ key: 'a', shown_at: now.toISOString(), dismissed_at: later.toISOString() }],
    });
  });

  it('requires a coach for both reads and writes', async () => {
    const admin = randomUUID();
    await ctx.db
      .insertInto('users')
      .values({ id: admin, role: 'admin', password_hash: 'disabled' })
      .execute();
    for (const token of [ctx.traineeToken, ctx.selfTrainStudentToken, signToken(admin, 'admin')]) {
      expect((await get(token)).status).toBe(403);
      expect((await post('shown', ['a'], token)).status).toBe(403);
    }
    expect((await request(ctx.app).get(path)).status).toBe(401);
    expect(
      (
        await request(ctx.app)
          .post(path)
          .send({ action: 'shown', keys: ['a'] })
      ).status,
    ).toBe(401);
  });

  it.each([
    { action: 'shown', keys: [], issue: ['keys'] },
    { action: 'shown', keys: Array<string>(201).fill('x'), issue: ['keys'] },
    { action: 'dismissed', keys: ['a', ''], issue: ['keys', 1] },
    { action: 'shown', keys: ['a\0b'], issue: ['keys', 0] },
    { action: 'dismissed', keys: ['x'.repeat(201)], issue: ['keys', 0] },
    { action: 'read', keys: ['a'], issue: ['action'] },
  ])(
    'rejects invalid inputs with a validation envelope (case %#)',
    async ({ action, keys, issue }) => {
      const response = await post(action, keys);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: 'VALIDATION_ERROR',
        issues: [{ path: issue, message: expect.any(String) }],
      });
    },
  );

  it('accepts 200 keys and a 200-character key', async () => {
    const keys = Array.from({ length: 199 }, (_, i) => String(i));
    keys.push('🔔'.repeat(200));
    expect((await post('shown', keys)).status).toBe(204);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.body.states).toHaveLength(200);
    expect(response.body.states).toContainEqual({
      key: keys[199],
      shown_at: now.toISOString(),
      dismissed_at: null,
    });
  });

  it('hides states older than 90 days but retains the old time on a new action', async () => {
    const cutoff = new Date(now.getTime() - 90 * 86400000);
    const old = new Date(cutoff.getTime() - 1);
    await ctx.db
      .insertInto('coach_alert_states')
      .values([
        { coach_id: ids.coach, alert_key: 'old', shown_at: old, dismissed_at: null },
        { coach_id: ids.coach, alert_key: 'boundary', shown_at: null, dismissed_at: cutoff },
      ])
      .execute();
    const boundary = { key: 'boundary', shown_at: null, dismissed_at: cutoff.toISOString() };
    expect((await get()).body).toEqual({ states: [boundary] });
    expect((await post('dismissed', ['old'])).status).toBe(204);
    expect((await get()).body.states).toEqual(
      expect.arrayContaining([
        boundary,
        { key: 'old', shown_at: old.toISOString(), dismissed_at: now.toISOString() },
      ]),
    );
  });
});
