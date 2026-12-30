// Spec 107. Default is read-only. Apply only after CSV approval and full database backup.
import { readFileSync } from 'node:fs';
import { sql, type Kysely, type Transaction } from 'kysely';
import { resolveCanonicalAcceptedBonds } from '../src/db/bonds';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import type { Database, LiftFamily } from '../src/db/types';
import {
  PROFILE_LIMIT_KG,
  bestEvidence,
  coachedStudents,
  insertBaseline,
  liftStates,
  markOneRmPending,
  readOneRmFacts,
  setStudentOneRm,
  type AnchorView,
  type OneRmFacts,
} from '../src/handlers/training-one-rm';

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
interface Plan {
  student_id: string;
  facts: OneRmFacts;
  lifts: { lift: LiftFamily; value: string; proposal?: Proposal; needsBaseline: boolean }[];
}

/**
 * A lift nobody has anchored yet is measured the way it was before this spec:
 * against all of its history. Any finished set above the current value counts,
 * and so does a meet whose legacy prompt the coach never answered.
 */
const LEGACY: AnchorView = { base: 0, best: 0, known: {}, autos: [] };

/** One snapshot per run: the CSV rows and what apply writes come from the same facts. */
async function plan(db: Db, mode: 'write' | 'read-only', now: Date) {
  const students = await coachedStudents(db).distinct().execute();
  const ids = students.map((s) => s.student_id);
  const coaches = await resolveCanonicalAcceptedBonds(db, ids);
  const bonds = ids.length
    ? await db
        .selectFrom('bind_requests')
        .select(['student_id', 'responded_at', 'submitted_at'])
        .where('student_id', 'in', ids)
        .where('status', '=', 'accepted')
        .execute()
    : [];
  const plans: Plan[] = [];
  for (const { student_id, coach_id } of coaches) {
    const accepted = bonds
      .filter((b) => b.student_id === student_id)
      .map((b) => (b.responded_at ?? b.submitted_at).getTime());
    const facts = await readOneRmFacts(db, student_id, new Date(Math.max(...accepted)), now, mode);
    if (!facts) continue;
    plans.push({
      student_id,
      facts,
      lifts: liftStates(facts).map(({ lift, value, current, anchor }) => {
        const best = bestEvidence(facts, lift, anchor ?? { ...LEGACY, base: current });
        const id = best?.set_log_id ?? best?.meet_result_id;
        const raise = best && id && best.kg > current && best.kg < PROFILE_LIMIT_KG;
        return {
          lift,
          value,
          needsBaseline: !anchor,
          ...(raise && {
            proposal: {
              student_id,
              coach_id,
              lift,
              current_kg: current.toFixed(2),
              to_kg: best.kg.toFixed(2),
              source: best.source,
              source_date: best.source_date,
              sourceId: id,
            },
          }),
        };
      }),
    });
  }
  return plans;
}

const proposals = (plans: Plan[]) =>
  plans.flatMap((p) => p.lifts.flatMap((l) => (l.proposal ? [l.proposal] : [])));

export async function preview(db: Db, now = new Date()): Promise<Proposal[]> {
  return proposals(await plan(db, 'read-only', now));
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

// Lock the whole candidate population, not just approved ids, so no value,
// binding or mode changes under the run.
async function lockPopulation(trx: Transaction<Database>) {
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
  }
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

/**
 * Gives every coached athlete's lifts a baseline and adopts the approved
 * raises on top of it. The raises are ordinary automatic rows (source
 * `backfill`, never shown to the coach as news): if the athlete later corrects
 * the set or meet behind one, the value follows like any other raise.
 *
 * Runs on one REPEATABLE READ snapshot, so the approved rows, the baselines
 * and the population cannot be assembled from different moments. A concurrent
 * change to a locked row fails the run with a serialization error: run it
 * again. Safe to repeat right before the switch is turned on, to cover
 * athletes bound since.
 */
export function apply(db: Db, confirm: number, approved: string, now = new Date()) {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      await lockPopulation(trx);
      const plans = await plan(trx, 'write', now);
      const rows = proposals(plans);
      verifyApproval(rows, confirm, approved);
      if (rows.length) {
        // The first copy of an athlete's values is the original. Never replace it.
        await sql`CREATE TABLE IF NOT EXISTS training_one_rm_backfill_20261229 (
          student_id uuid PRIMARY KEY, squat_1rm_kg numeric(6,2), bench_1rm_kg numeric(6,2), deadlift_1rm_kg numeric(6,2)
        )`.execute(trx);
        const ids = [...new Set(rows.map((r) => r.student_id))];
        await sql`INSERT INTO training_one_rm_backfill_20261229
          SELECT user_id,squat_1rm_kg,bench_1rm_kg,deadlift_1rm_kg
          FROM student_onboarding_profiles WHERE user_id IN (${sql.join(ids)})
          ON CONFLICT (student_id) DO NOTHING`.execute(trx);
      }
      let baselines = 0;
      for (const { student_id, facts, lifts } of plans) {
        for (const { lift, value, proposal, needsBaseline } of lifts) {
          if (needsBaseline) {
            await insertBaseline(trx, student_id, lift, value, facts, 'nothing');
            baselines++;
          }
          if (proposal)
            await setStudentOneRm(
              trx,
              student_id,
              { [`${lift}_1rm_kg`]: proposal.to_kg },
              {
                source: 'backfill',
                source_date: proposal.source_date,
                ...(proposal.source === 'training'
                  ? { set_log_id: proposal.sourceId }
                  : { meet_result_id: proposal.sourceId }),
              },
            );
        }
        // Whatever changes between this run and the switch is picked up by the
        // first sweep after the switch is on.
        await markOneRmPending(trx, student_id);
      }
      return { raised: rows.length, baselines };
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
    if (mode === '--apply' && path) {
      const done = await apply(db, Number(count), readFileSync(path, 'utf8'));
      console.log(`Applied ${done.raised} rows, wrote ${done.baselines} baselines`);
    } else
      console.log(
        formatCsv(
          await db
            .transaction()
            .setIsolationLevel('repeatable read')
            .setAccessMode('read only')
            .execute((trx) => preview(trx)),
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
