// Spec 107. Default is read-only. Apply only after CSV approval and full database backup.
import { readFileSync } from 'node:fs';
import { sql, type Kysely, type Transaction } from 'kysely';
import { resolveCanonicalAcceptedBonds } from '../src/db/bonds';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import { LIFT_FAMILIES, type Database, type LiftFamily } from '../src/db/types';
import { heaviest, trainingLogs } from '../src/handlers/competition-sets';
import { pendingMeetRaises } from '../src/handlers/meet-results';
import { coachedStudents, setStudentOneRm } from '../src/handlers/training-one-rm';

type Db = Kysely<Database>;
interface Proposal {
  student_id: string;
  coach_id: string;
  lift: LiftFamily;
  current_kg: string;
  to_kg: string;
  source: 'training' | 'meet';
  source_date: string;
  sourceId: string;
}

export async function preview(db: Db): Promise<Proposal[]> {
  const students = await coachedStudents(db).distinct().execute();
  const bonds = await resolveCanonicalAcceptedBonds(
    db,
    students.map((s) => s.student_id),
  );
  const proposals: Proposal[] = [];
  for (const { student_id, coach_id } of bonds) {
    const profile = await db
      .selectFrom('student_onboarding_profiles')
      .select(['squat_stance', 'deadlift_style', 'squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'])
      .where('user_id', '=', student_id)
      .executeTakeFirst();
    if (!profile) continue;
    const bests = heaviest(await trainingLogs(db, student_id, profile));
    // Once a lift has any audit row, the coach or the live rules own it.
    const owned = new Set(
      (
        await db
          .selectFrom('training_one_rm_changes')
          .select('lift')
          .distinct()
          .where('student_id', '=', student_id)
          .execute()
      ).map((row) => row.lift),
    );
    const prompt = await pendingMeetRaises(db, student_id);
    for (const lift of LIFT_FAMILIES) {
      const current = profile[`${lift}_1rm_kg`];
      if (current === null || owned.has(lift)) continue;
      const set = bests.get(lift);
      if (set && set.kg >= 1000) continue;
      const meet = prompt?.lifts.find((item) => item.lift === lift);
      const base = { student_id, coach_id, lift, current_kg: Number(current).toFixed(2) };
      if (set && set.kg > Number(current) && (!meet || set.kg >= Number(meet.meet_kg))) {
        proposals.push({
          ...base,
          to_kg: set.kg.toFixed(2),
          source: 'training',
          source_date: set.date,
          sourceId: set.id,
        });
      } else if (meet) {
        proposals.push({
          ...base,
          to_kg: meet.meet_kg,
          source: 'meet',
          source_date: meet.meet_date,
          sourceId: meet.sourceId,
        });
      }
    }
  }
  return proposals;
}

export function formatCsv(rows: Proposal[]) {
  return [
    'student_id,coach_id,lift,current_kg,to_kg,source,source_date,source_id',
    ...rows.map((r) =>
      [
        r.student_id,
        r.coach_id,
        r.lift,
        r.current_kg,
        r.to_kg,
        r.source,
        r.source_date,
        r.sourceId,
      ].join(','),
    ),
  ].join('\n');
}

// Apply runs under READ COMMITTED: after waiting for a writer, preview must
// see its commit. Lock the whole candidate population, not just approved ids,
// so newly qualifying students also participate in the comparison.
async function lockedPreview(trx: Transaction<Database>) {
  const users = await trx
    .selectFrom('users')
    .select('id')
    .where('role', '=', 'coached_student')
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  const students = users.map((row) => row.id);
  if (students.length) {
    await trx
      .selectFrom('bind_requests')
      .select('id')
      .where('student_id', 'in', students)
      .orderBy('id')
      .forShare()
      .execute();
    await trx
      .selectFrom('student_onboarding_profiles')
      .select('user_id')
      .where('user_id', 'in', students)
      .orderBy('user_id')
      .forUpdate()
      .execute();
    // Legacy updates of existing sets need not take the parent lock.
    await trx
      .selectFrom('set_logs')
      .select('id')
      .where('student_id', 'in', students)
      .orderBy('id')
      .forShare()
      .execute();
  }
  return { rows: await preview(trx), locked: new Set(students) };
}

function verifyApproval(rows: Proposal[], confirm: number, approved: string) {
  // The generated CSV contains only UUIDs, fixed decimals, enums and ISO dates.
  const expected = approved.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  const actual = formatCsv(rows).split('\n');
  const differences: string[] = [];
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    if (expected[i] === actual[i]) continue;
    const kind =
      expected[i] === undefined ? 'added' : actual[i] === undefined ? 'missing' : 'changed';
    differences.push(`line ${i + 1} ${kind}`);
  }
  if (differences.length) throw new Error('--approved mismatch: ' + differences.join(', '));
  if (rows.length !== confirm)
    throw new Error(`--confirm mismatch: expected ${confirm}, found ${rows.length}`);
}

export function apply(db: Db, confirm: number, approved: string) {
  return db.transaction().execute(async (trx) => {
    const { rows, locked } = await lockedPreview(trx);
    verifyApproval(rows, confirm, approved);
    const unlocked = rows.findIndex((row) => !locked.has(row.student_id));
    if (unlocked !== -1)
      throw new Error(`--approved population changed at line ${unlocked + 2}; repeat preview`);
    if (rows.length === 0) return 0;
    // Fail closed if an earlier run already created the backup. Never replace originals.
    await sql`CREATE TABLE training_one_rm_backfill_20261229 (
      student_id uuid PRIMARY KEY, squat_1rm_kg numeric(6,2), bench_1rm_kg numeric(6,2), deadlift_1rm_kg numeric(6,2)
    )`.execute(trx);
    const ids = [...new Set(rows.map((r) => r.student_id))];
    await sql`INSERT INTO training_one_rm_backfill_20261229
      SELECT user_id,squat_1rm_kg,bench_1rm_kg,deadlift_1rm_kg
      FROM student_onboarding_profiles WHERE user_id IN (${sql.join(ids)})`.execute(trx);
    for (const row of rows) {
      await setStudentOneRm(
        trx,
        row.student_id,
        { [`${row.lift}_1rm_kg`]: row.to_kg },
        {
          source: 'backfill',
          source_date: row.source_date,
          ...(row.source === 'training'
            ? { set_log_id: row.sourceId }
            : { meet_result_id: row.sourceId }),
        },
      );
    }
    return rows.length;
  });
}

async function main(args: string[]) {
  const [mode, approved, path, flag, count] = args;
  if (
    args.length &&
    (args.length !== 5 ||
      approved !== '--approved' ||
      !path ||
      mode !== '--apply' ||
      flag !== '--confirm' ||
      !count ||
      !/^\d+$/.test(count) ||
      !Number.isSafeInteger(Number(count)))
  ) {
    throw new Error(
      'Usage: backfill-training-one-rm.ts [--apply --approved <csv> --confirm <row count>]',
    );
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const db = createDb(createPool(process.env.DATABASE_URL, {}, process.env.DATABASE_CA_CERT));
  try {
    if (mode === '--apply' && path)
      console.log(`Applied ${await apply(db, Number(count), readFileSync(path, 'utf8'))} rows`);
    else
      console.log(
        formatCsv(
          await db
            .transaction()
            .setIsolationLevel('repeatable read')
            .setAccessMode('read only')
            .execute(preview),
        ),
      );
  } finally {
    await db.destroy();
  }
}
if (require.main === module) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '';
    console.error(
      /^(Usage:|--approved |--confirm mismatch|DATABASE_URL is required)/.test(message)
        ? message
        : 'Training 1RM backfill failed',
    );
    process.exitCode = 1;
  });
}
