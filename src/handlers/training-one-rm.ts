import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import {
  LIFT_FAMILIES,
  type Database,
  type LiftFamily,
  type TrainingOneRmChangesTable,
} from '../db/types';
import { includesLift, meetWindowStart } from '../domain/meet-result';
import { trainingLogs, type TrainingLog } from './competition-sets';
import { dateOnly, decimal, timestamp } from './serialization';

export interface OneRmPatch {
  squat_1rm_kg?: string | undefined;
  bench_1rm_kg?: string | undefined;
  deadlift_1rm_kg?: string | undefined;
}

export interface OneRmResponse {
  squat_1rm_kg: string | null;
  bench_1rm_kg: string | null;
  deadlift_1rm_kg: string | null;
  updated_at: string;
}

interface Evidence {
  source: 'training' | 'meet';
  source_date: string;
  set_log_id?: string;
  meet_result_id?: string;
}

type Origin =
  | { source: 'coach'; actor_id: string }
  | ({ source: 'backfill' } & Omit<Evidence, 'source'>)
  // reverted_at marks a correction entry: audit only, never shown to the coach.
  | (Evidence & { reverted_at?: Date });

type Change = Selectable<TrainingOneRmChangesTable>;
const ANCHORS: ReadonlySet<Change['source']> = new Set(['coach', 'backfill', 'baseline']);
const isAutomatic = (row: Change) => row.source === 'training' || row.source === 'meet';
// 0013 caps every profile 1RM below 1000. Set logs allow up to 9999.99.
const PROFILE_LIMIT_KG = 1000;
const same = (a: number, b: number) => a.toFixed(2) === b.toFixed(2);

// Mode switches and unbinds take the same lock. Keep FK checks (KEY SHARE) compatible.
export function lockOneRmStudent(trx: Transaction<Database>, student: string) {
  return trx
    .selectFrom('users')
    .select('id')
    .where('id', '=', student)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Caller holds the student lock. Keeps the accepted bindings stable through
 * commit and returns when the athlete last became coached, or null when the
 * athlete is not eligible for automatic updates.
 */
export async function lockAutomaticEligibility(
  trx: Transaction<Database>,
  student: string,
): Promise<Date | null> {
  const bonds = await trx
    .selectFrom('bind_requests')
    .select(['responded_at', 'submitted_at'])
    .where('student_id', '=', student)
    .where('status', '=', 'accepted')
    .orderBy('id')
    .forShare()
    .execute();
  if (!bonds.length) return null;
  if (!(await coachedStudents(trx).where('u.id', '=', student).executeTakeFirst())) return null;
  return new Date(Math.max(...bonds.map((b) => (b.responded_at ?? b.submitted_at).getTime())));
}

export function coachedStudents(db: Kysely<Database>) {
  return db
    .selectFrom('users as u')
    .innerJoin('bind_requests as br', 'br.student_id', 'u.id')
    .leftJoin('self_train_profiles as mode', 'mode.user_id', 'u.id')
    .where('u.role', '=', 'coached_student')
    .where('br.status', '=', 'accepted')
    .where((eb) =>
      eb.or([eb('mode.training_mode', 'is', null), eb('mode.training_mode', '=', 'coached')]),
    )
    .select('u.id as student_id');
}

const heaviestKg = (logs: TrainingLog[]) => logs.reduce((kg, log) => Math.max(kg, log.kg), 0);

/**
 * The only writer of a completed profile's training 1RM. Callers lock the
 * student (and bindings) first. Coach and backfill writes become anchors: they
 * snapshot the heaviest set logged so far, so only later evidence can raise it.
 */
export async function setStudentOneRm(
  trx: Transaction<Database>,
  studentId: string,
  patch: OneRmPatch,
  origin: Origin,
): Promise<OneRmResponse> {
  if (origin.source === 'coach') {
    await trx
      .insertInto('student_onboarding_profiles')
      .values({ user_id: studentId })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .execute();
  }
  const before = await trx
    .selectFrom('student_onboarding_profiles')
    .select(['squat_stance', 'deadlift_style', 'squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'])
    .where('user_id', '=', studentId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const row = await trx
    .updateTable('student_onboarding_profiles')
    .set({ ...patch, updated_at: sql<Date>`now()` })
    .where('user_id', '=', studentId)
    .returning(['squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg', 'updated_at'])
    .executeTakeFirstOrThrow();
  const changed = LIFT_FAMILIES.filter(
    (lift) => decimal(before[`${lift}_1rm_kg`], 2) !== decimal(row[`${lift}_1rm_kg`], 2),
  );
  const logs =
    changed.length && ANCHORS.has(origin.source)
      ? await trainingLogs(trx, studentId, before)
      : null;
  for (const lift of changed) {
    await trx
      .insertInto('training_one_rm_changes')
      .values({
        student_id: studentId,
        lift,
        from_kg: before[`${lift}_1rm_kg`],
        to_kg: row[`${lift}_1rm_kg`],
        ...origin,
        ...(logs && {
          history_best_kg: heaviestKg(logs.filter((log) => log.lift === lift)).toFixed(2),
        }),
      })
      .execute();
  }
  return {
    squat_1rm_kg: decimal(row.squat_1rm_kg, 2),
    bench_1rm_kg: decimal(row.bench_1rm_kg, 2),
    deadlift_1rm_kg: decimal(row.deadlift_1rm_kg, 2),
    updated_at: timestamp(row.updated_at),
  };
}

interface Candidate extends Evidence {
  kg: number;
  /** When the evidence settled: day completion or archive, meet creation. */
  at: number;
}

const sameEvidence = (row: Change, c: Candidate) =>
  c.source === 'training'
    ? row.source === 'training' && row.set_log_id === c.set_log_id
    : row.source === 'meet' && row.meet_result_id === c.meet_result_id;

/**
 * Per training day: when it started and when it settled (completed or
 * archived). A day still in progress has not settled yet.
 */
async function trainingDays(trx: Transaction<Database>, student: string) {
  const sessions = await trx
    .selectFrom('training_sessions')
    .select(['session_date', 'status', 'started_at', 'completed_at', 'last_set_at'])
    .where('student_id', '=', student)
    .execute();
  return new Map(
    sessions.map((s) => [
      dateOnly(s.session_date),
      {
        started: s.started_at.getTime(),
        settled: s.status === 'in_progress' ? null : (s.completed_at ?? s.last_set_at).getTime(),
      },
    ]),
  );
}

/** Per lift, every meet inside the window of the newest meet that included it. */
async function meetCandidates(trx: Transaction<Database>, student: string) {
  const meets = await trx
    .selectFrom('meet_results')
    .select([
      'id',
      'meet_date',
      'event',
      'created_at',
      'squat_best_kg',
      'bench_best_kg',
      'deadlift_best_kg',
    ])
    .where('student_id', '=', student)
    .orderBy('meet_date', 'desc')
    .execute();
  return (lift: LiftFamily): Candidate[] => {
    const rows = meets.filter((meet) => includesLift(meet.event, lift));
    const newest = rows[0];
    if (!newest) return [];
    const start = meetWindowStart(dateOnly(newest.meet_date));
    return rows.flatMap((meet) => {
      const kg = Number(meet[`${lift}_best_kg`]);
      const date = dateOnly(meet.meet_date);
      if (date < start || !(kg > 0)) return [];
      return [
        {
          source: 'meet' as const,
          source_date: date,
          meet_result_id: meet.id,
          kg,
          at: meet.created_at.getTime(),
        },
      ];
    });
  };
}

interface ReconcileOptions {
  /** Runs before a training set raises the value PR detection compares against. */
  beforeRaise?: (setLogId: string) => Promise<void>;
  /**
   * When the evidence that triggered this run began (session start, meet
   * creation). A first baseline takes effect just before it, so the triggering
   * day or meet still counts while everything older stays history.
   */
  asOf?: Date;
  /** The triggering day is still in progress: only anchors can be missing. */
  dayOpen?: boolean;
}

/**
 * Recomputes every lift from scratch (spec 107 R2/R3/R5). Caller holds the
 * student lock. Per lift:
 *
 *   anchor   = newest coach / backfill / baseline row (value A, time T,
 *              heaviest earlier set H)
 *   evidence = sets on days that settled after T, meets created after T
 *   value    = the heaviest evidence above max(A, H), otherwise A
 *
 * There is no per-set state, so replays, date moves, corrections and failed
 * hooks all converge to the same answer on the next run.
 */
export async function reconcileOneRm(
  trx: Transaction<Database>,
  student: string,
  options: ReconcileOptions = {},
) {
  const coachedSince = await lockAutomaticEligibility(trx, student);
  if (!coachedSince) return;
  const profile = await trx
    .selectFrom('student_onboarding_profiles')
    .select(['squat_stance', 'deadlift_style', 'squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'])
    .where('user_id', '=', student)
    .forUpdate()
    .executeTakeFirst();
  if (!profile) return;
  const history = await trx
    .selectFrom('training_one_rm_changes')
    .selectAll()
    .where('student_id', '=', student)
    .where('reverted_at', 'is', null)
    .orderBy('revision', 'desc')
    .execute();

  const lifts = LIFT_FAMILIES.flatMap((lift) => {
    const value = profile[`${lift}_1rm_kg`];
    if (value === null) return [];
    const current = Number(value);
    const live = history.filter((row) => row.lift === lift);
    const anchor = live.find((row) => ANCHORS.has(row.source));
    // A write that bypassed the audit trail (onboarding before completion).
    const untracked = live[0] ? !same(Number(live[0].to_kg), current) : false;
    const rebound = anchor ? anchor.effective_at < coachedSince : false;
    return [{ lift, value, current, live, anchor, untracked, rebound }];
  });
  const anchored = lifts.every((l) => l.anchor && !l.untracked && !l.rebound);
  if (options.dayOpen && anchored && !history.some(isAutomatic)) return;

  const logs = await trainingLogs(trx, student, profile);
  const days = await trainingDays(trx, student);
  const meetsOf = await meetCandidates(trx, student);

  for (const { lift, value, current, live, untracked, rebound, ...state } of lifts) {
    const key = `${lift}_1rm_kg` as const;
    const mine = logs.filter((log) => log.lift === lift);
    let anchor = state.anchor;
    if (!anchor || untracked || rebound) {
      // The current value becomes the anchor. Sets from days that settled or
      // began earlier (or have no session at all) are history, not evidence.
      const now = new Date();
      const effective = rebound
        ? coachedSince
        : untracked
          ? now
          : new Date(Math.max(coachedSince.getTime(), (options.asOf ?? now).getTime() - 1));
      const earlier = mine.filter((log) => {
        const day = days.get(log.date);
        return !day || (day.settled ?? day.started) <= effective.getTime();
      });
      anchor = await trx
        .insertInto('training_one_rm_changes')
        .values({
          student_id: student,
          lift,
          from_kg: value,
          to_kg: value,
          source: 'baseline',
          effective_at: effective,
          history_best_kg: heaviestKg(earlier).toFixed(2),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    const anchorRevision = Number(anchor.revision);
    const since = anchor.effective_at.getTime();
    const base = Number(anchor.to_kg);
    const floor = Math.max(base, Number(anchor.history_best_kg ?? 0));
    const autos = live.filter((row) => isAutomatic(row) && Number(row.revision) > anchorRevision);
    const known = (c: Candidate) => autos.some((row) => sameEvidence(row, c));

    const candidates: Candidate[] = [
      ...mine.flatMap((log) => {
        const at = days.get(log.date)?.settled;
        if (at === undefined || at === null) return [];
        return [
          {
            source: 'training' as const,
            source_date: log.date,
            set_log_id: log.id,
            kg: log.kg,
            at,
          },
        ];
      }),
      ...meetsOf(lift),
    ].filter((c) => c.at > since && c.kg > floor);
    // Heaviest wins. On a tie keep the evidence already on record, then the oldest.
    const best = candidates.reduce<Candidate | undefined>((top, c) => {
      if (!top || c.kg > top.kg) return c;
      if (c.kg < top.kg) return top;
      if (known(c) !== known(top)) return known(c) ? c : top;
      return c.source_date < top.source_date ? c : top;
    }, undefined);
    const target = best ? best.kg : base;
    // The profile cannot store it. Leave the lift alone instead of guessing.
    if (target >= PROFILE_LIMIT_KG || same(target, current)) continue;

    const origin = (c: Candidate): Evidence => ({
      source: c.source,
      source_date: c.source_date,
      ...(c.set_log_id && { set_log_id: c.set_log_id }),
      ...(c.meet_result_id && { meet_result_id: c.meet_result_id }),
    });
    const write = (entry: Evidence & { reverted_at?: Date }) =>
      setStudentOneRm(trx, student, { [key]: target.toFixed(2) }, entry);
    if (best && target > current) {
      if (best.set_log_id) await options.beforeRaise?.(best.set_log_id);
      await write(origin(best));
      continue;
    }
    // The evidence behind the current value is gone or lighter. Retire the
    // raises above the new value. Add a visible row only when the value now
    // rests on evidence that never had one; otherwise the entry is audit only.
    const stale = autos.filter((row) => Number(row.to_kg) > target);
    if (stale.length)
      await trx
        .updateTable('training_one_rm_changes')
        .set({ reverted_at: new Date() })
        .where(
          'id',
          'in',
          stale.map((row) => row.id),
        )
        .execute();
    const last = autos[0];
    if (best) {
      const kept = autos.some((row) => sameEvidence(row, best) && same(Number(row.to_kg), target));
      await write({ ...origin(best), ...(kept && { reverted_at: new Date() }) });
    } else if (last) {
      await write({
        source: last.source === 'meet' ? 'meet' : 'training',
        source_date: dateOnly(last.source_date ?? new Date()),
        ...(last.set_log_id && { set_log_id: last.set_log_id }),
        ...(last.meet_result_id && { meet_result_id: last.meet_result_id }),
        reverted_at: new Date(),
      });
    }
  }
}

/**
 * Athletes whose evidence changed recently, or whose value currently rests on
 * a recent automatic raise. The sweep reconciles them again, so a hook that
 * failed after its set, day or meet committed is repaired without extra state.
 * `asOf` is when that recent evidence began: if the failed hook was also the
 * athlete's first, the baseline must still precede the day or meet it missed.
 */
export async function recentlyActiveStudents(db: Kysely<Database>, now: Date) {
  const since = new Date(now.getTime() - 36 * 60 * 60 * 1000);
  const [sessions, meets, raised] = await Promise.all([
    db
      .selectFrom('training_sessions')
      .select(['student_id', 'started_at as began'])
      .where('status', '!=', 'in_progress')
      .where('updated_at', '>=', since)
      .execute(),
    db
      .selectFrom('meet_results')
      .select(['student_id', 'created_at as began'])
      .where('updated_at', '>=', since)
      .execute(),
    db
      .selectFrom('training_one_rm_changes')
      .select('student_id')
      .distinct()
      .where('reverted_at', 'is', null)
      .where('source', 'in', ['training', 'meet'])
      .where('created_at', '>=', new Date(now.getTime() - 14 * 86400000))
      .execute(),
  ]);
  const students = new Map<string, Date | undefined>(
    raised.map((row) => [row.student_id, undefined]),
  );
  for (const { student_id, began } of [...sessions, ...meets]) {
    const earliest = students.get(student_id);
    // An old meet that was merely edited must not pull the baseline back.
    const recent = began >= since ? began : undefined;
    students.set(
      student_id,
      earliest && recent ? (recent < earliest ? recent : earliest) : (earliest ?? recent),
    );
  }
  return [...students]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([student, asOf]) => ({ student, asOf }));
}

export async function overviewOneRmUpdates(db: Kysely<Database>, students: string[], now: Date) {
  if (!students.length) return [];
  const rows = await db
    .selectFrom('training_one_rm_changes')
    .select(['id', 'student_id', 'lift', 'from_kg', 'to_kg', 'source', 'source_date', 'created_at'])
    .where('student_id', 'in', students)
    .where('reverted_at', 'is', null)
    .where('created_at', '>=', new Date(now.getTime() - 14 * 86400000))
    .orderBy('revision', 'desc')
    .execute();
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const key = row.student_id + row.lift;
    if (seen.has(key)) return [];
    seen.add(key);
    // A coach edit, backfill or new baseline hides the older automatic rows.
    if (row.source !== 'training' && row.source !== 'meet') return [];
    return [
      {
        ...row,
        from_kg: decimal(row.from_kg, 2),
        to_kg: decimal(row.to_kg, 2),
        source_date: dateOnly(row.source_date),
        created_at: timestamp(row.created_at),
      },
    ];
  });
}
