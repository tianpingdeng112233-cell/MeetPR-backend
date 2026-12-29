import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it } from 'vitest';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import { auth, config, ids, signToken } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

// Acceptance only. Like spec 082, use a new isolated schema on a disposable local database.
it.skipIf(process.env.SPEC103_TEST_POSTGRES !== '1')(
  'upgrades populated tables, serializes saves and assignments, rolls back and cascades',
  async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
      throw new Error('Local test database required');
    const schema = 'import_test_' + randomUUID().replaceAll('-', '');
    const admin = createPool(url.href);
    const pool = createPool(url.href, { options: '-c search_path=' + schema });
    const db = createDb(pool);
    const migration = (name: string) =>
      pool.query(readFileSync('db/migrations/' + name + '.sql', 'utf8'));
    const { coach, trainee, otherStudent } = ids;
    try {
      await admin.query('CREATE SCHEMA ' + schema);
      for (const name of [
        '0001-init-users',
        '0002-init-exercises',
        '0003-init-plans',
        '0003.6-init-bind-requests',
        '0010-add-plan-kind',
        '0044-add-admin-role',
        '0068-plan-pending-revisions',
        '0076-plan-import-runs',
      ])
        await migration(name);
      // Only the later columns and 0106 cascade used in this scenario.
      await pool.query(`ALTER TABLE users ADD suspended_at timestamptz, ADD timezone text DEFAULT 'Asia/Shanghai';
 ALTER TABLE plans ADD published_at timestamptz, ADD anchor_weekday smallint,
 DROP CONSTRAINT plans_trainee_id_fkey, ADD FOREIGN KEY(trainee_id) REFERENCES users(id) ON DELETE CASCADE;
 ALTER TABLE plan_days ADD is_placeholder boolean DEFAULT false;
 ALTER TABLE exercises ADD canonical_exercise_id uuid, ADD adopted_at timestamptz;
 CREATE TABLE plan_shift_batches(id uuid PRIMARY KEY, kind text);
 CREATE TABLE plan_day_shifts(plan_day_id uuid, batch_id uuid);
 ALTER TABLE plan_exercises ADD tempo jsonb, ADD target text;
 CREATE TABLE user_identities(user_id uuid,provider text,apple_refresh_token text);`);
      for (const user of [coach, trainee, otherStudent]) {
        await db
          .insertInto('users')
          .values({
            id: user,
            role: user === coach ? 'coach' : 'coached_student',
            phone: user,
            password_hash: 'unused',
          })
          .execute();
        if (user !== coach)
          await db
            .insertInto('bind_requests')
            .values({
              coach_id: coach,
              student_id: user,
              status: 'accepted',
              expired_at: new Date(),
            })
            .execute();
      }
      await db
        .insertInto('plans')
        .values({
          coach_id: coach,
          trainee_id: trainee,
          name: 'existing',
          start_date: '2026-01-01',
          end_date: '2026-01-07',
          plan_weeks: 1,
          source: 'coach',
        })
        .execute();
      await db
        .insertInto('plan_import_runs')
        .values({ coach_id: coach, trainee_id: trainee, source: 'file', input_chars: 1 })
        .execute();
      await migration('0118-batch-import');
      expect((await pool.query('SELECT imported_history,date_estimated FROM plans')).rows).toEqual([
        { imported_history: false, date_estimated: false },
      ]);
      expect((await pool.query('SELECT mode,week_call_limit FROM plan_import_runs')).rows).toEqual([
        { mode: 'single', week_call_limit: 8 },
      ]);
      const checks = await pool.query<{ convalidated: boolean }>(`
        SELECT convalidated FROM pg_constraint
        WHERE conrelid IN ('plans'::regclass, 'plan_import_runs'::regclass)
          AND conname IN ('plans_imported_history_check', 'plan_import_runs_mode_check',
            'plan_import_runs_week_call_limit_check', 'plan_import_runs_single_trainee')`);
      expect(checks.rows).toHaveLength(4);
      expect(checks.rows.every((row) => row.convalidated)).toBe(true);
      expect((await pool.query("SELECT 'plan_import_batch_quota_idx'::regclass")).rowCount).toBe(1);
      const api = supertestApp(
        createApp({
          config: { ...config, DEEPSEEK_API_KEY: 'test-placeholder' },
          db,
          logger: pino({ level: 'silent' }),
        }),
      );
      const headers = auth(signToken(coach, 'coach'));
      const post = (body: object) => api.post('/coach/plan-imports/items').set(headers).send(body);
      const assign = (trainee_id: string, student_label = 'X') =>
        api.post('/coach/plan-imports/assign').set(headers).send({ trainee_id, student_label });
      const item = {
        client_key: randomUUID(),
        student_label: 'X',
        name: 'sample',
        start_date: '2020-01-01',
        plan_weeks: 1,
        date_estimated: false,
        content_hash: 'same',
        content: {
          upsert_days: [{ week_number: 1, day_of_week: 1, sort_order: 0, exercises: [] }],
        },
        review: null,
      };
      const draftReview = { version: 1, content_hash: 'v1', content: { pctLift: 'squat' } };
      const assertFreshReview = async (planId: string) => {
        const result = await pool.query<{ updated_at: Date; saved_at: Date; later: boolean }>(
          `
          SELECT p.updated_at, r.saved_at, r.saved_at >= p.updated_at + interval '1 millisecond' AS later
          FROM plans p JOIN plan_pending_revisions r ON r.plan_id=p.id WHERE p.id=$1`,
          [planId],
        );
        const row = result.rows[0];
        if (!row) throw new Error('Missing imported draft revision');
        expect(row.later).toBe(true);
        expect(row.saved_at.getTime()).toBeGreaterThan(row.updated_at.getTime());
      };
      const save = () =>
        post({ ...item, trainee_id: trainee, start_date: '2099-01-01', review: draftReview });
      const pair = await Promise.all([save(), save()]);
      expect(pair.map((r) => r.status).sort()).toEqual([200, 201]);
      expect(pair[0].body).toEqual(pair[1].body);
      await assertFreshReview(String(pair[0].body.plan_id));
      await post({ ...item, client_key: randomUUID() }).expect(201);
      const race = await Promise.all([assign(trainee), assign(otherStudent)]);
      expect(race.map((r) => r.status)).toEqual([200, 200]);
      expect(race.map((r) => (r.body.plans as unknown[]).length).sort()).toEqual([0, 1]);
      const count = async () =>
        (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM plans')).rows;
      expect(await count()).toEqual([{ n: 3 }]);
      // Make the last plan fail after the preceding plan has been written.
      await pool.query("ALTER TABLE plans ADD CHECK (name <> 'reject')");
      for (const name of ['reject', 'ok'])
        await post({ ...item, student_label: 'Y', name, client_key: randomUUID() }).expect(201);
      await pool.query("UPDATE plan_import_items SET created_at='2000-01-01' WHERE name='reject'");
      await assign(trainee, 'Y').expect(500);
      expect(await count()).toEqual([{ n: 3 }]);
      expect((await pool.query('SELECT count(*)::int n FROM plan_days')).rows).toEqual([{ n: 2 }]);
      // The newest item uses B, but a competing catalog writer locks A then B.
      // Hold A until assign is waiting. B must still be available to the writer.
      const [a, b] = await db.selectFrom('exercises').select('id').orderBy('id').limit(2).execute();
      if (!a || !b) throw new Error('Expected seeded exercises');
      const prescription = (exercise_id: string) => ({
        upsert_days: [
          {
            ...item.content.upsert_days[0],
            exercises: [{ exercise_id, is_main_lift: false, sort_order: 0, sets: [] }],
          },
        ],
      });
      const withExercise = (exercise_id: string) =>
        post({
          ...item,
          client_key: randomUUID(),
          student_label: 'ordered',
          start_date: '2099-01-01',
          content: prescription(exercise_id),
          review: draftReview,
        }).expect(201);
      const first = await withExercise(a.id);
      await pool.query("UPDATE plan_import_items SET created_at='2000-01-01' WHERE id=$1", [
        first.body.id,
      ]);
      await withExercise(b.id);
      const writer = await pool.connect();
      const waitForBlocked = async (blocker?: number, excludePid?: number) => {
        const end = Date.now() + 5000;
        while (Date.now() < end) {
          const { rows } = await writer.query<{ pid: number }>(
            'SELECT pid FROM pg_locks WHERE NOT granted AND coalesce($1::int,pg_backend_pid())=ANY(pg_blocking_pids(pid))',
            [blocker ?? null],
          );
          const waiter = rows.find(({ pid }) => pid !== excludePid);
          if (waiter) return waiter.pid;
        }
        throw new Error('Expected a blocked transaction');
      };
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT id FROM exercises WHERE id=$1 FOR UPDATE', [a.id]);
        const assigning = assign(trainee, 'ordered').then((r) => r);
        const assigningPid = await waitForBlocked();
        await writer.query('SELECT id FROM exercises WHERE id=$1 FOR UPDATE NOWAIT', [b.id]);
        // A third connection begins deleting a still-unassigned item. Once assign
        // commits, the deletion must follow the new plan's legacy-client guard.
        const deleting = api
          .delete('/coach/plan-imports/items/' + String(first.body.id))
          .set(headers)
          .then((r) => r);
        await waitForBlocked(assigningPid);
        await writer.query('COMMIT');
        const [assigned, deleted] = await Promise.all([assigning, deleting]);
        expect(assigned.status).toBe(200);
        expect(assigned.body.plans).toHaveLength(2);
        for (const plan of assigned.body.plans) await assertFreshReview(String(plan.id));
        expect(deleted.status).toBe(409);
        expect(deleted.body).toEqual({ error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
        expect(await count()).toEqual([{ n: 5 }]);

        // Three real HTTP transactions. A control lock pauses days/batch
        // after it has B. Adopt holds A while waiting on B. The importer
        // must wait on A, not queue for the student ahead of its exercises.
        const adminId = randomUUID();
        await db
          .insertInto('users')
          .values({ id: adminId, phone: adminId, password_hash: 'unused', role: 'admin' })
          .execute();
        const catalog = await db
          .selectFrom('exercises')
          .select('id')
          .orderBy('id')
          .offset(2)
          .limit(5)
          .execute();
        const official = catalog.pop();
        if (!official) throw new Error('Missing official exercise');
        for (const mode of ['assign', 'direct'] as const) {
          const low = catalog.shift();
          const high = catalog.shift();
          if (!low || !high) throw new Error('Missing adoption sources');
          await db
            .updateTable('exercises')
            .set({ created_by_coach_id: coach })
            .where('id', 'in', [low.id, high.id])
            .execute();
          const input = {
            ...item,
            client_key: randomUUID(),
            student_label: mode,
            content: prescription(low.id),
          };
          if (mode === 'assign') await post(input).expect(201);

          await writer.query('BEGIN');
          await writer.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [trainee]);
          // A stale version lets the batch exit after acquiring the plan lock,
          // without requiring the full calendar/serialization fixture.
          const batch = api
            .post('/plans/' + String(pair[0].body.plan_id) + '/days/batch')
            .set(headers)
            .send({ ...prescription(high.id), expected_updated_at: '2000-01-01T00:00:00.000Z' })
            .then((r) => r);
          const batchPid = await waitForBlocked();
          const adopting = api
            .post('/admin/custom-exercises/adopt')
            .set(auth(signToken(adminId, 'admin')))
            .send({ exercise_ids: [low.id, high.id], target_exercise_id: official.id })
            .then((r) => r);
          const adoptPid = await waitForBlocked(batchPid);
          const importing = (
            mode === 'assign' ? assign(trainee, mode) : post({ ...input, trainee_id: trainee })
          ).then((r) => r);
          await waitForBlocked(adoptPid);
          await writer.query('COMMIT');
          const [edited, adopted, imported] = await Promise.all([batch, adopting, importing]);
          expect(edited.status).toBe(409);
          expect(edited.body.error).toBe('PLAN_VERSION_CONFLICT');
          expect(adopted.status).toBe(200);
          expect(imported.status).toBe(mode === 'assign' ? 200 : 201);
          if (mode === 'assign') expect(imported.body.plans).toHaveLength(1);
          else expect(imported.body.plan_id).toBeTruthy();
        }
        expect(await count()).toEqual([{ n: 7 }]);
        // A group with 66,000 missing exercises must still reach validation,
        // even though a single IN list would exceed the bind-parameter limit.
        const oversizedGroup = Array.from({ length: 22 }, () => ({
          ...item,
          coach_id: coach,
          client_key: randomUUID(),
          student_label: 'large',
          // Keep this group with the other unassigned rows until coach deletion.
          content: JSON.stringify({
            upsert_days: Array.from({ length: 100 }, (_, index) => ({
              week_number: 1,
              day_of_week: 1,
              sort_order: index,
              exercises: Array.from({ length: 30 }, (_, sort_order) => ({
                exercise_id: randomUUID(),
                is_main_lift: false,
                sort_order,
                sets: [],
              })),
            })),
          }),
        }));
        await db.insertInto('plan_import_items').values(oversizedGroup).execute();
        await assign(trainee, 'large').expect(422, { error: 'invalid_exercise' });
        // Pause the winning assignment at its final item UPDATE, once it
        // holds both coach and student locks. Queue two distinct waiters:
        // logout on the student, and the competing import on the coach.
        for (const [student, action] of [
          [trainee, 'repeat'],
          [otherStudent, 'delete'],
        ] as const) {
          const label = 'logout-' + action;
          const pending = await post({
            ...item,
            client_key: randomUUID(),
            student_label: label,
            content: prescription(a.id),
          }).expect(201);
          const itemId = String(pending.body.id);
          await writer.query('BEGIN');
          await writer.query('SELECT id FROM plan_import_items WHERE id=$1 FOR NO KEY UPDATE', [
            itemId,
          ]);
          const assigning = assign(student, label).then((r) => r);
          const ownerPid = await waitForBlocked();
          const logout = api
            .delete('/me')
            .set(auth(signToken(student, 'coached_student')))
            .then((r) => r);
          const logoutPid = await waitForBlocked(ownerPid);
          const competing = (
            action === 'repeat'
              ? assign(student, label)
              : api.delete('/coach/plan-imports/items/' + itemId).set(headers)
          ).then((r) => r);
          await waitForBlocked(ownerPid, logoutPid);
          await writer.query('COMMIT');
          const [winner, removed, second] = await Promise.all([assigning, logout, competing]);
          expect(winner.status).toBe(200);
          expect(winner.body.plans).toHaveLength(1);
          expect(winner.body.items[0].id).toBe(itemId);
          expect(removed.status).toBe(204);
          // The binding may disappear between reading the new plan ID
          // and checking access. Neither path may keep a stale item lock.
          if (action === 'repeat' || second.status === 403) {
            expect(second.status).toBe(403);
            expect(second.body.error).toBe('AUTHORIZATION_FORBIDDEN');
          } else {
            expect(second.status).toBe(404);
            expect(second.body.error).toBe('IMPORT_ITEM_NOT_FOUND');
          }
          expect((await writer.query('SELECT id FROM users WHERE id=$1', [student])).rowCount).toBe(
            0,
          );
          expect(
            (await writer.query('SELECT id FROM plans WHERE trainee_id=$1', [student])).rowCount,
          ).toBe(0);
          expect(
            (await writer.query('SELECT id FROM plan_import_items WHERE id=$1', [itemId])).rowCount,
          ).toBe(0);
        }
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
      expect(
        (
          await pool.query(
            'SELECT name,count(*)::int AS n FROM plan_import_items GROUP BY name ORDER BY name',
          )
        ).rows,
      ).toEqual([
        { name: 'ok', n: 1 },
        { name: 'reject', n: 1 },
        { name: 'sample', n: 22 },
      ]);
      // 0003 restricts a coach with existing plans. Test the new coach cascade after removing students.
      await db.deleteFrom('users').where('id', '=', coach).execute();
      expect((await pool.query('SELECT id FROM plan_import_items')).rows).toEqual([]);
    } finally {
      await db.destroy();
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await admin.end();
      }
    }
  },
  30000,
);
