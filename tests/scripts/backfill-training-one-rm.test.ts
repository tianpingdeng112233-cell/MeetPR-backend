import { sql } from 'kysely';
import { it, expect, onTestFinished } from 'vitest';
import { ids, makeContext } from '../helpers/studentActions';
import { preview, apply, formatCsv } from '../../scripts/backfill-training-one-rm';

it('13: read-only CSV, count gate, all three originals backed up before changes, rerun is empty', async () => {
  const { db } = await makeContext(undefined, { config: { ONE_RM_AUTO_UPDATE: true } });
  onTestFinished(() => db.destroy());
  const student_id = ids.trainee;
  await db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
  await db
    .insertInto('student_onboarding_profiles')
    .values(
      [student_id, ids.otherStudent].map((user_id) => ({
        user_id,
        squat_1rm_kg: '152.50',
        bench_1rm_kg: '90',
        deadlift_1rm_kg: '162.50',
      })),
    )
    .execute();
  const sets = await db
    .insertInto('set_logs')
    .values(
      [student_id, ids.otherStudent].map((id) => ({
        student_id: id,
        plan_exercise_id: null,
        exercise_id: ids.exercise,
        logged_date: '2025-01-01',
        set_index: 0,
        weight_kg: '160',
        completed: true,
        reps: 3,
        adhoc: true,
      })),
    )
    .returning('id')
    .execute();
  const meet = {
    student_id,
    name: 'Private',
    meet_date: '2025-02-01',
    federation: 'IPF',
    weight_class: '83',
    bodyweight_kg: 82,
    entry_mode: 'best',
    lights_recorded: false,
  } as const;
  const meets = await db
    .insertInto('meet_results')
    .values([
      { ...meet, squat_best_kg: 155, deadlift_best_kg: 170 },
      {
        ...meet,
        meet_date: '2025-02-02',
        bench_best_kg: 110,
        deadlift_best_kg: 200,
        one_rm_prompt_resolved_at: new Date(),
      },
      { ...meet, meet_date: '2024-02-02', bench_best_kg: 130 },
    ])
    .returning('id')
    .execute();
  const expected = [
    'student_id,coach_id,lift,current_kg,to_kg,source,source_date,source_id',
    [
      student_id,
      ids.coach,
      'squat',
      '152.50',
      '160.00',
      'training',
      '2025-01-01',
      sets[0]?.id,
    ].join(','),
    [
      student_id,
      ids.coach,
      'deadlift',
      '162.50',
      '170.00',
      'meet',
      '2025-02-01',
      meets[0]?.id,
    ].join(','),
  ].join('\n');
  expect(formatCsv(await preview(db))).toEqual(expected);
  await expect(apply(db, 1, expected)).rejects.toThrow(/confirm/);
  expect(await db.selectFrom('training_one_rm_changes').selectAll().execute()).toEqual([]);
  expect(formatCsv(await preview(db))).toEqual(expected);
  expect(await apply(db, 2, expected + '\n')).toBe(2);
  const backup = await sql`SELECT * FROM training_one_rm_backfill_20261229`.execute(db);
  expect(backup.rows).toEqual([
    { student_id, squat_1rm_kg: 152.5, bench_1rm_kg: 90, deadlift_1rm_kg: 162.5 },
  ]);
  expect(
    await db
      .selectFrom('training_one_rm_changes')
      .select(['lift', 'source', 'from_kg', 'to_kg'])
      .orderBy('lift')
      .execute(),
  ).toEqual([
    { lift: 'deadlift', source: 'backfill', from_kg: 162.5, to_kg: 170 },
    { lift: 'squat', source: 'backfill', from_kg: 152.5, to_kg: 160 },
  ]);
  expect(await preview(db)).toEqual([]);
  expect(await apply(db, 0, formatCsv([]))).toBe(0);
});

async function oneCandidate() {
  const locks: string[] = [];
  const { db } = await makeContext(undefined, {
    config: { ONE_RM_AUTO_UPDATE: true },
    afterQuery: (text) => {
      const match = /from "(\w+)".* for (?:no key update|share|update)$/.exec(text);
      if (match?.[1])
        locks.push(
          match[1] === 'users' && !text.endsWith('for no key update')
            ? 'incompatible user lock'
            : match[1],
        );
      return Promise.resolve();
    },
  });
  onTestFinished(() => db.destroy());
  await db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
  for (const student_id of [ids.trainee, ids.otherStudent]) {
    await db
      .insertInto('student_onboarding_profiles')
      .values({ user_id: student_id, squat_1rm_kg: '100' })
      .execute();
    await db
      .insertInto('set_logs')
      .values({
        student_id,
        exercise_id: ids.exercise,
        plan_exercise_id: null,
        adhoc: true,
        logged_date: '2026-01-01',
        set_index: 0,
        completed: true,
        reps: 1,
        weight_kg: '120',
      })
      .execute();
  }
  const csv = formatCsv(await preview(db));
  return { db, locks, csv };
}

it('F4: unchanged count cannot transfer approval to a different student', async () => {
  const { db, csv } = await oneCandidate();
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await db
    .insertInto('bind_requests')
    .values({
      student_id: ids.otherStudent,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  await expect(apply(db, 1, csv)).rejects.toThrow(/line 2/);
  expect(await db.selectFrom('training_one_rm_changes').selectAll().execute()).toEqual([]);
  expect(
    await db.selectFrom('student_onboarding_profiles').select('squat_1rm_kg').execute(),
  ).toEqual([{ squat_1rm_kg: 100 }, { squat_1rm_kg: 100 }]);
});

it('S3: apply locks users, accepted bonds and profiles before recomputing', async () => {
  const { db, csv, locks } = await oneCandidate();
  await apply(db, 1, csv);
  expect(locks.slice(0, 3)).toEqual(['users', 'bind_requests', 'student_onboarding_profiles']);
});

it('F5: no runner up in backfill when the maximum is out of range', async () => {
  const { db } = await oneCandidate();
  await db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      exercise_id: ids.exercise,
      plan_exercise_id: null,
      adhoc: true,
      logged_date: '2025-01-01',
      set_index: 1,
      completed: true,
      reps: 1,
      weight_kg: '1000',
    })
    .execute();
  expect(await preview(db)).toEqual([]);
});

it('F4: every approved column, header and extra/missing lines are checked before backup', async () => {
  const { db, csv } = await oneCandidate();
  const [header, line] = csv.split('\n') as [string, string];
  for (let column = 0; column < 8; column++) {
    const fields = line.split(',');
    fields[column] = 'different';
    await expect(apply(db, 1, header + '\n' + fields.join(','))).rejects.toThrow(/line 2/);
  }
  await expect(apply(db, 1, '')).rejects.toThrow(/line 1/);
  await expect(apply(db, 0, header)).rejects.toThrow(/line 2/);
  await expect(apply(db, 2, csv + '\n' + line)).rejects.toThrow(/line 3/);
  expect(await apply(db, 1, csv)).toBe(1);
});

it('13: a lift that already has an audit row is left to the coach and the live rules', async () => {
  const { db, csv } = await oneCandidate();
  expect(csv).toContain(ids.trainee + ',');
  await db
    .insertInto('training_one_rm_changes')
    .values({
      student_id: ids.trainee,
      lift: 'squat',
      source: 'coach',
      actor_id: ids.coach,
      from_kg: 130,
      to_kg: 100,
      history_best_kg: 120,
    })
    .execute();
  expect(formatCsv(await preview(db))).not.toContain(ids.trainee + ',');
});
