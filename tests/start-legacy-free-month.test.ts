import { expect, it } from 'vitest';
import { sql } from 'kysely';
import { readFileSync } from 'node:fs';
import { makeContext, ids } from './helpers/studentActions';
import { startLegacyFreeMonth, parseLegacyArgs } from '../scripts/start-legacy-free-month';

it('previews and applies once only to coaches created before Shanghai launch midnight', async () => {
  const { db } = await makeContext();
  try {
    await sql.raw(readFileSync('db/migrations/0095-coach-entitlements.sql', 'utf8')).execute(db);
    await db
      .updateTable('users')
      .set({ created_at: new Date('2027-01-30T15:59:59.999Z') })
      .where('id', '=', ids.coach)
      .execute();
    await db
      .updateTable('users')
      .set({ created_at: new Date('2027-01-30T16:00:00Z') })
      .where('id', '=', ids.otherCoach)
      .execute();
    const revoked = await db
      .insertInto('users')
      .values({ role: 'coach', password_hash: 'disabled', created_at: new Date('2026-01-01') })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('coach_entitlements').values({ coach_user_id: revoked.id }).execute();
    await db
      .insertInto('coach_entitlement_events')
      .values({
        coach_user_id: revoked.id,
        kind: 'admin_set',
        before: JSON.stringify({ legacy_free_until: '2026-10-01' }),
        after: JSON.stringify({ legacy_free_until: null }),
      })
      .execute();
    const args = ['--launch=2027-01-31'];
    const list = [{ id: ids.coach, display_name: 'Coach A' }];
    const preview = () => startLegacyFreeMonth(db, parseLegacyArgs(args));
    const apply = () => startLegacyFreeMonth(db, parseLegacyArgs([...args, '--apply']));
    const events = () =>
      db
        .selectFrom('coach_entitlement_events')
        .selectAll()
        .where('kind', '=', 'legacy_backfill')
        .execute();
    expect(await preview()).toEqual(list);
    expect(await events()).toEqual([]);
    expect(
      (await db.selectFrom('coach_entitlements').selectAll().execute()).every(
        (r) => r.legacy_free_until === null,
      ),
    ).toBe(true);
    expect(await apply()).toEqual(list);
    expect(await apply()).toEqual([]);
    expect(await events()).toMatchObject([
      {
        kind: 'legacy_backfill',
        coach_user_id: ids.coach,
        after: { legacy_free_until: '2027-02-28' },
      },
    ]);
    await db
      .updateTable('coach_entitlements')
      .set({ legacy_free_until: null })
      .where('coach_user_id', '=', ids.coach)
      .execute();
    expect(await apply()).toEqual([]);
    expect((await events()).length).toBe(1);
    expect(() => parseLegacyArgs(['--launch=2027-02-30', '--apply'])).toThrow();
  } finally {
    await db.destroy();
  }
});
