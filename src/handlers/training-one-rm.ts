import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import {
  LIFT_FAMILIES,
  type Database,
  type LiftFamily,
  type TrainingOneRmChangesTable,
} from '../db/types';
import { includesLift, meetWindowStart } from '../domain/meet-result';
import { SIGNAL_POLICY } from '../domain/signal-policy';
import { trainingDay, utcDateOnly } from '../utils/date';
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
// An anchor fixes a value and records what was on record at that moment.
const ANCHORS: ReadonlySet<Change['source']> = new Set(['coach', 'baseline']);
// Automatic rows follow the evidence. backfill is the launch-time adoption:
// the same kind of row, just never shown to the coach as news.
const isAutomatic = (row: Pick<Change, 'source'>) => !ANCHORS.has(row.source);
const isNews = (row: Pick<Change, 'source'>) => row.source === 'training' || row.source === 'meet';
// 0013 caps every profile 1RM below 1000. Set logs allow up to 9999.99.
export const PROFILE_LIMIT_KG = 1000;
const same = (a: number, b: number) => a.toFixed(2) === b.toFixed(2);

/**
 * Every writer of a training 1RM, a binding or the training mode takes this
 * lock first, before any binding or profile row. Keep FK checks (KEY SHARE)
 * compatible.
 */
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

type Stance = Parameters<typeof trainingLogs>[2];

interface Meet {
  id: string;
  date: string;
  includes: (lift: LiftFamily) => boolean;
  /** The coach answered the legacy prompt for this meet (adopted or dismissed). */
  answered: boolean;
  kg: Record<LiftFamily, number>;
}

/** Everything a lift's value is computed from, read once under the student lock. */
export interface OneRmFacts {
  profile: Stance & Record<`${LiftFamily}_1rm_kg`, string | null>;
  /** Live audit rows, newest first. */
  history: Change[];
  logs: TrainingLog[];
  /** Newest meet first. */
  meets: Meet[];
  /** Training days that have a session: true while it is in progress. */
  days: Map<string, boolean>;
  /** Days that were completed or archived at least once, even if reopened since. */
  finishedOnce: Set<string>;
  /** A day without a session counts as finished once it is older than this. */
  closedBefore: string;
  coachedSince: Date;
}

type Seen = Pick<OneRmFacts, 'logs' | 'meets'>;

async function readEvidence(db: Kysely<Database>, student: string, stance: Stance): Promise<Seen> {
  const logs = await trainingLogs(db, student, stance);
  const rows = await db
    .selectFrom('meet_results')
    .select([
      'id',
      'meet_date',
      'event',
      'one_rm_prompt_resolved_at',
      'squat_best_kg',
      'bench_best_kg',
      'deadlift_best_kg',
    ])
    .where('student_id', '=', student)
    .orderBy('meet_date', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const meets = rows.map(
    (row): Meet => ({
      id: row.id,
      date: dateOnly(row.meet_date),
      includes: (lift) => includesLift(row.event, lift),
      answered: row.one_rm_prompt_resolved_at !== null,
      kg: {
        squat: Number(row.squat_best_kg),
        bench: Number(row.bench_best_kg),
        deadlift: Number(row.deadlift_best_kg),
      },
    }),
  );
  return { logs, meets };
}

const PROFILE_COLUMNS = [
  'squat_stance',
  'deadlift_style',
  'squat_1rm_kg',
  'bench_1rm_kg',
  'deadlift_1rm_kg',
] as const;

function liveHistory(db: Kysely<Database>, student: string) {
  return db
    .selectFrom('training_one_rm_changes')
    .selectAll()
    .where('student_id', '=', student)
    .where('reverted_at', 'is', null)
    .orderBy('revision', 'desc')
    .execute();
}

/**
 * Null when the athlete has no profile. Writers hold the student lock and let
 * this lock the profile; the backfill preview reads without locks.
 */
export async function readOneRmFacts(
  db: Kysely<Database>,
  student: string,
  coachedSince: Date,
  now: Date,
  mode: 'write' | 'read-only' = 'write',
): Promise<OneRmFacts | null> {
  const profile = await db
    .selectFrom('student_onboarding_profiles')
    .select(PROFILE_COLUMNS)
    .where('user_id', '=', student)
    .$if(mode === 'write', (q) => q.forUpdate())
    .executeTakeFirst();
  if (!profile) return null;
  const history = await liveHistory(db, student);
  const sessions = await db
    .selectFrom('training_sessions')
    .select(['session_date', 'status'])
    .where('student_id', '=', student)
    .execute();
  // Written in the same transaction that completes or archives a day, and
  // kept when the day is reopened later.
  const finished = await db
    .selectFrom('student_events')
    .select('session_date')
    .where('student_id', '=', student)
    .where('event_type', 'in', ['session_completed', 'session_partial'])
    .execute();
  const user = await db
    .selectFrom('users')
    .select('timezone')
    .where('id', '=', student)
    .executeTakeFirstOrThrow();
  // The same grace an open session gets before the sweep archives it.
  const cutoff = new Date(now.getTime() - SIGNAL_POLICY.sessionTimeoutHours * 60 * 60 * 1000);
  let closedBefore: string;
  try {
    closedBefore = trainingDay(cutoff, user.timezone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    closedBefore = utcDateOnly(cutoff);
  }
  return {
    profile,
    history,
    ...(await readEvidence(db, student, profile)),
    days: new Map(sessions.map((s) => [dateOnly(s.session_date), s.status === 'in_progress'])),
    finishedOnce: new Set(
      finished.flatMap((e) => (e.session_date ? [dateOnly(e.session_date)] : [])),
    ),
    closedBefore,
    coachedSince,
  };
}

function knownMeets(row: Pick<Change, 'known_meets'>): Record<string, number> {
  const value = row.known_meets;
  if (value === null) return {};
  return typeof value === 'string' ? (JSON.parse(value) as Record<string, number>) : value;
}

/**
 * What an anchor written now has already seen: the heaviest set of the lift in
 * any stance or style, and every meet on record. None of it can raise the
 * value later. Only something heavier, or a meet that is new, can.
 */
function everythingSeen(evidence: Seen, lift: LiftFamily) {
  const known: Record<string, number> = {};
  for (const meet of evidence.meets) if (meet.includes(lift)) known[meet.id] = meet.kg[lift];
  const best = evidence.logs.reduce(
    (kg, log) => (log.lift === lift ? Math.max(kg, log.kg) : kg),
    0,
  );
  return { best, known };
}

const snapshot = (seen: { best: number; known: Record<string, number> }) => ({
  history_best_kg: seen.best.toFixed(2),
  known_meets: JSON.stringify(seen.known),
});

/**
 * The only writer of a completed profile's training 1RM. Callers lock the
 * student (and bindings) first. A coach write becomes an anchor and records
 * what is on record at that moment.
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
    .select(PROFILE_COLUMNS)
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
  const seen =
    changed.length && ANCHORS.has(origin.source)
      ? await readEvidence(trx, studentId, before)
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
        ...(seen && snapshot(everythingSeen(seen, lift))),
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

/** What a lift's value is measured against. */
export interface AnchorView {
  base: number;
  /** Heaviest set the anchor had seen. */
  best: number;
  /** Meets the anchor had seen, by id, with the weight it saw. */
  known: Record<string, number>;
  /** Automatic rows written since the anchor, newest first. */
  autos: Change[];
}

/**
 * A baseline keeps the value. `seen` is what it has seen: everything on
 * record (the normal case), or nothing, for the launch backfill, where a lift
 * nobody anchored yet is still measured against all of its history.
 */
export async function insertBaseline(
  trx: Transaction<Database>,
  student: string,
  lift: LiftFamily,
  value: string,
  facts: Pick<OneRmFacts, 'history' | 'logs' | 'meets'>,
  seen: 'everything' | 'nothing' = 'everything',
): Promise<AnchorView> {
  const view = seen === 'everything' ? everythingSeen(facts, lift) : { best: 0, known: {} };
  // A value that changed outside the audit trail shows up as from != to.
  const last = facts.history.find((row) => row.lift === lift);
  await trx
    .insertInto('training_one_rm_changes')
    .values({
      student_id: student,
      lift,
      from_kg: last ? last.to_kg : value,
      to_kg: value,
      source: 'baseline',
      ...snapshot(view),
    })
    .execute();
  return { base: Number(value), autos: [], ...view };
}

/**
 * Starts the given lifts (default: all with a value) over from what is on
 * record right now. Call it inside the transaction that makes the athlete
 * coached again or changes a value outside the audited writer, with the
 * student lock held: nothing can slip in between that change and its baseline.
 */
export async function rebaseOneRm(
  trx: Transaction<Database>,
  student: string,
  lifts: readonly LiftFamily[] = LIFT_FAMILIES,
) {
  const profile = await trx
    .selectFrom('student_onboarding_profiles')
    .select(PROFILE_COLUMNS)
    .where('user_id', '=', student)
    .forUpdate()
    .executeTakeFirst();
  if (!profile) return;
  const wanted = lifts.filter((lift) => profile[`${lift}_1rm_kg`] !== null);
  if (!wanted.length) return;
  const facts = {
    history: await liveHistory(trx, student),
    ...(await readEvidence(trx, student, profile)),
  };
  for (const lift of wanted)
    await insertBaseline(trx, student, lift, profile[`${lift}_1rm_kg`] ?? '', facts);
}

export interface LiftState {
  lift: LiftFamily;
  value: string;
  current: number;
  /** Missing when the lift needs a (new) baseline before anything can count. */
  anchor: AnchorView | null;
}

export function liftStates(facts: OneRmFacts): LiftState[] {
  return LIFT_FAMILIES.flatMap((lift): LiftState[] => {
    const value = facts.profile[`${lift}_1rm_kg`];
    if (value === null) return [];
    const current = Number(value);
    const live = facts.history.filter((row) => row.lift === lift);
    const row = live.find((r) => ANCHORS.has(r.source));
    const tracked = live[0] ? same(Number(live[0].to_kg), current) : false;
    // Bindings and untracked writes get their baseline in their own
    // transaction. This catches the ones made while the switch was off.
    if (!row || !tracked || row.effective_at < facts.coachedSince)
      return [{ lift, value, current, anchor: null }];
    const revision = Number(row.revision);
    return [
      {
        lift,
        value,
        current,
        anchor: {
          base: Number(row.to_kg),
          best: Number(row.history_best_kg ?? 0),
          known: knownMeets(row),
          autos: live.filter((r) => isAutomatic(r) && Number(r.revision) > revision),
        },
      },
    ];
  });
}

export interface Candidate extends Evidence {
  kg: number;
}

const sameEvidence = (row: Change, c: Candidate) =>
  c.source === 'training'
    ? row.set_log_id !== null && row.set_log_id === c.set_log_id
    : row.meet_result_id !== null && row.meet_result_id === c.meet_result_id;

/** A day counts once it was finished, even if the athlete reopened it later. */
function finished(facts: OneRmFacts, date: string) {
  const open = facts.days.get(date);
  if (open === undefined) return date < facts.closedBefore;
  return !open || facts.finishedOnce.has(date);
}

/** Sets that could raise the lift once their day is finished. */
const heavier = (facts: OneRmFacts, lift: LiftFamily, anchor: AnchorView) => {
  const floor = Math.max(anchor.base, anchor.best);
  return facts.logs.filter((log) => log.lift === lift && log.counts && log.kg > floor);
};

/**
 * The heaviest thing the anchor has not seen (spec 107 R2/R3):
 *
 *   sets   heavier than both the anchor value and the heaviest set it had
 *          seen, on a training day that was finished at least once;
 *   meets  inside the window of the lift's newest meet, above the anchor
 *          value, not answered by the coach before they were adopted, and
 *          either new or edited above what the anchor saw.
 *
 * Nothing here compares timestamps, so replays, date moves and the order in
 * which requests arrive cannot change the answer.
 */
export function bestEvidence(
  facts: OneRmFacts,
  lift: LiftFamily,
  anchor: AnchorView,
): Candidate | undefined {
  const training = heavier(facts, lift, anchor).flatMap((log): Candidate[] =>
    finished(facts, log.date)
      ? [{ source: 'training', source_date: log.date, set_log_id: log.id, kg: log.kg }]
      : [],
  );
  const mine = facts.meets.filter((meet) => meet.includes(lift));
  // Even an answered meet or a miss anchors the window, as the prompt did.
  const start = mine[0] && meetWindowStart(mine[0].date);
  const meets = mine.flatMap((meet): Candidate[] => {
    const kg = meet.kg[lift];
    const seen = anchor.known[meet.id];
    if (!start || meet.date < start || !(kg > anchor.base)) return [];
    // The coach's answer stops a meet from being adopted. One that already
    // was adopted stays: answering a later prompt answers the earlier meets too.
    if (meet.answered && !anchor.autos.some((row) => row.meet_result_id === meet.id)) return [];
    if (seen !== undefined && !(kg > seen)) return [];
    return [{ source: 'meet', source_date: meet.date, meet_result_id: meet.id, kg }];
  });
  const known = (c: Candidate) => anchor.autos.some((row) => sameEvidence(row, c));
  // Heaviest wins. On a tie keep the evidence already on record, then the oldest.
  return [...training, ...meets].reduce<Candidate | undefined>((top, c) => {
    if (!top || c.kg > top.kg) return c;
    if (c.kg < top.kg) return top;
    if (known(c) !== known(top)) return known(c) ? c : top;
    return c.source_date < top.source_date ? c : top;
  }, undefined);
}

interface ReconcileOptions {
  now: Date;
  /**
   * PR detection for one set. Runs for every set above the current value
   * before anything raises that value, whichever request triggers the raise
   * and whatever wins it: PR detection compares against the value.
   */
  pr: (setLogId: string) => Promise<void>;
}

/**
 * Recomputes every lift from scratch. Caller holds the student lock and runs
 * this in a transaction of its own, after the business write committed: a
 * failure here never fails a request, and the next run reaches the same answer.
 * Returns whether a heavier set is still waiting for its day to finish.
 */
export async function reconcileOneRm(
  trx: Transaction<Database>,
  student: string,
  options: ReconcileOptions,
): Promise<{ waiting: boolean }> {
  const coachedSince = await lockAutomaticEligibility(trx, student);
  if (!coachedSince) return { waiting: false };
  const facts = await readOneRmFacts(trx, student, coachedSince, options.now);
  if (!facts) return { waiting: false };

  let waiting = false;
  for (const { lift, value, current, ...state } of liftStates(facts)) {
    // Created late, a baseline has seen more: a raise can be missed, never invented.
    const anchor = state.anchor ?? (await insertBaseline(trx, student, lift, value, facts));
    waiting ||= heavier(facts, lift, anchor).some((log) => !finished(facts, log.date));
    const best = bestEvidence(facts, lift, anchor);
    const target = best ? best.kg : anchor.base;
    // The profile cannot store it. Leave the lift alone instead of guessing.
    if (target >= PROFILE_LIMIT_KG || same(target, current)) continue;

    const origin = (c: Candidate): Evidence => ({
      source: c.source,
      source_date: c.source_date,
      ...(c.set_log_id && { set_log_id: c.set_log_id }),
      ...(c.meet_result_id && { meet_result_id: c.meet_result_id }),
    });
    const write = (entry: Evidence & { reverted_at?: Date }) =>
      setStudentOneRm(trx, student, { [`${lift}_1rm_kg`]: target.toFixed(2) }, entry);
    if (best && target > current) {
      for (const log of facts.logs)
        if (log.lift === lift && log.counts && log.kg > current) await options.pr(log.id);
      await write(origin(best));
      continue;
    }
    // The evidence behind the current value is gone or lighter. Retire the
    // raises above the new value. Add a visible row only when the value now
    // rests on evidence that never had one; otherwise the entry is audit only.
    const stale = anchor.autos.filter((row) => Number(row.to_kg) > target);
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
    const last = anchor.autos[0];
    if (best) {
      const kept = anchor.autos.some(
        (row) => sameEvidence(row, best) && same(Number(row.to_kg), target),
      );
      await write({ ...origin(best), ...(kept && { reverted_at: new Date() }) });
    } else if (last) {
      await write({
        source: last.meet_result_id ? 'meet' : 'training',
        source_date: dateOnly(last.source_date ?? new Date()),
        ...(last.set_log_id && { set_log_id: last.set_log_id }),
        ...(last.meet_result_id && { meet_result_id: last.meet_result_id }),
        reverted_at: new Date(),
      });
    }
  }
  return { waiting };
}

/**
 * Notes that an athlete's training 1RMs must be recomputed. Inside a business
 * transaction it commits with the change; on its own it is the first thing a
 * post-commit hook does. Either way the sweep finds it if the recompute fails.
 */
export function markOneRmPending(db: Kysely<Database>, student: string) {
  return db
    .insertInto('training_one_rm_pending')
    .values({ student_id: student })
    .onConflict((oc) =>
      oc.column('student_id').doUpdateSet({
        seq: sql<string>`training_one_rm_pending.seq + 1`,
        requested_at: sql<Date>`now()`,
      }),
    )
    .execute();
}

/**
 * Runs `recompute` and settles the athlete's pending mark: cleared when
 * nothing is waiting and no other change was marked meanwhile, kept (or
 * created) while a heavier set waits for its day to finish.
 */
export async function settleOneRmPending(
  trx: Transaction<Database>,
  student: string,
  recompute: () => Promise<{ waiting: boolean }>,
) {
  const mark = await trx
    .selectFrom('training_one_rm_pending')
    .select('seq')
    .where('student_id', '=', student)
    .executeTakeFirst();
  const { waiting } = await recompute();
  if (waiting) {
    if (!mark) await markOneRmPending(trx, student);
  } else if (mark) {
    await trx
      .deleteFrom('training_one_rm_pending')
      .where('student_id', '=', student)
      .where('seq', '=', mark.seq)
      .execute();
  }
}

/**
 * Athletes the sweep recomputes: everyone with a pending mark, plus anyone
 * with a set, day or meet touched in the last two days, in case a hook died
 * before it could leave its mark.
 */
export async function studentsToReconcile(db: Kysely<Database>, now: Date) {
  const since = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const groups = await Promise.all([
    db.selectFrom('training_one_rm_pending').select('student_id').execute(),
    db
      .selectFrom('set_logs')
      .select('student_id')
      .distinct()
      .where('logged_at', '>=', since)
      .execute(),
    db
      .selectFrom('training_sessions')
      .select('student_id')
      .distinct()
      .where('updated_at', '>=', since)
      .execute(),
    db
      .selectFrom('meet_results')
      .select('student_id')
      .distinct()
      .where('updated_at', '>=', since)
      .execute(),
  ]);
  return [...new Set(groups.flat().map((row) => row.student_id))].sort();
}

/**
 * News for one coach: the newest live row of each bound athlete's lift, when
 * it is an automatic raise made during this coach's binding. One statement, so
 * the binding and the rows come from the same snapshot.
 */
export async function overviewOneRmUpdates(db: Kysely<Database>, coachId: string, now: Date) {
  const rows = await db
    .selectFrom('training_one_rm_changes as c')
    .innerJoin('bind_requests as br', (join) =>
      join
        .onRef('br.student_id', '=', 'c.student_id')
        .on('br.coach_id', '=', coachId)
        .on('br.status', '=', 'accepted'),
    )
    .select([
      'c.id',
      'c.student_id',
      'c.lift',
      'c.from_kg',
      'c.to_kg',
      'c.source',
      'c.source_date',
      'c.created_at',
      'br.responded_at',
      'br.submitted_at',
    ])
    .where('c.reverted_at', 'is', null)
    .where('c.created_at', '>=', new Date(now.getTime() - 14 * 86400000))
    .orderBy('c.revision', 'desc')
    .execute();
  const seen = new Set<string>();
  return rows.flatMap(({ responded_at, submitted_at, ...row }) => {
    const key = row.student_id + row.lift;
    if (seen.has(key)) return [];
    seen.add(key);
    // A coach edit, baseline or backfill on top hides the older raises. So
    // does a raise that predates this coach's binding.
    if (!isNews(row) || row.created_at < (responded_at ?? submitted_at)) return [];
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
