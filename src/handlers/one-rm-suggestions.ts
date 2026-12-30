import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';

import { hasAcceptedBond } from '../db/bonds';
import {
  LIFT_FAMILIES,
  type Database,
  type LiftFamily,
  type TrainingOneRmAnswersTable,
} from '../db/types';
import { localCalendarDate, normalizeDateOnly, utcDate, utcDateOnly } from '../utils/date';
import { DEFAULT_TIME_ZONE } from '../utils/timezone';
import {
  overviewMeetPrompts,
  overviewMeetRows,
  unresolvedMeetWindow,
  type TrainingOneRm,
} from './meet-results';
import { setStudentOneRm, type OneRmPatch } from './onboarding';

type Db = Kysely<Database>;
type Student = TrainingOneRm & { id: string; timezone: string };
interface Candidate {
  student_id: string;
  lift: LiftFamily;
  kg: number;
  source: 'meet' | 'training';
  source_id: string;
  source_date: string;
  at: number;
}

const actualPr = z.object({
  metric: z.literal('actual_weight'),
  family: z.enum(LIFT_FAMILIES),
  set_log_id: z.string().uuid(),
});

function parsePr(payload: Record<string, unknown> | string) {
  try {
    return actualPr.safeParse(typeof payload === 'string' ? JSON.parse(payload) : payload).data;
  } catch {
    return undefined;
  }
}

async function trainingCandidates(db: Db, students: Student[], now: Date): Promise<Candidate[]> {
  const windows = new Map<string, { from: string; today: string }>();
  for (const student of students) {
    const today = localCalendarDate(now, student.timezone || DEFAULT_TIME_ZONE);
    const start = utcDate(today);
    start.setUTCDate(start.getUTCDate() - 13);
    windows.set(student.id, { from: utcDateOnly(start), today });
  }
  const dates = [...windows.values()];
  const first = dates.map((d) => d.from).reduce((a, b) => (a < b ? a : b));
  const last = dates.map((d) => d.today).reduce((a, b) => (a > b ? a : b));
  // A PR keeps its original session_date when the set moves. Allow a UTC day
  // of padding for local midnight, then check the live date per student below.
  const prFrom = utcDate(first);
  prFrom.setUTCDate(prFrom.getUTCDate() - 1);
  const studentIds = [...windows.keys()];
  // Editing a date updates logged_at, but does not reissue the PR. Include
  // older events only for exact set IDs in the window, in the same statement.
  const recentSets = db
    .selectFrom('set_logs')
    .select(sql<string>`id::text`.as('id'))
    .where('student_id', 'in', studentIds)
    .where('logged_at', '>=', prFrom)
    .where('logged_date', '>=', first)
    .where('logged_date', '<=', last);
  const events = await db
    .selectFrom('student_events')
    .select(['student_id', 'session_date', 'event_type', 'created_at', 'payload'])
    .where('student_id', 'in', studentIds)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('event_type', '=', 'pr_e1rm'),
          eb.or([
            eb('created_at', '>=', prFrom),
            eb(sql<string>`payload->>'set_log_id'`, 'in', recentSets),
          ]),
        ]),
        eb.and([
          eb('event_type', 'in', ['session_completed', 'session_partial']),
          eb('session_date', '>=', first),
          eb('session_date', '<=', last),
        ]),
      ]),
    )
    .execute();

  const finished = new Map<string, number>();
  const prs = events.flatMap((event) => {
    const at = event.created_at.getTime();
    if (event.event_type !== 'pr_e1rm') {
      // A reopened day can have both terminal events. It first qualified at the earlier one.
      const key = event.student_id + ':' + normalizeDateOnly(event.session_date);
      finished.set(key, Math.min(at, finished.get(key) ?? Infinity));
      return [];
    }
    const pr = parsePr(event.payload);
    if (!pr) return [];
    return [{ student_id: event.student_id, lift: pr.family, source_id: pr.set_log_id, at }];
  });
  if (!prs.length) return [];
  const logs = await db
    .selectFrom('set_logs as l')
    .leftJoin('training_sessions as s', (join) =>
      join.onRef('s.student_id', '=', 'l.student_id').onRef('s.session_date', '=', 'l.logged_date'),
    )
    .select(['l.id', 'l.student_id', 'l.logged_date', 'l.weight_kg', 's.id as session_id'])
    .where(
      'l.id',
      'in',
      prs.map((pr) => pr.source_id),
    )
    .where('l.is_warmup', '=', false)
    .where('l.completed', '=', true)
    .where('l.failed', '=', false)
    .where('l.assumed', '=', false)
    .where('l.filled_by', 'is', null)
    .where('l.reps', '>=', 1)
    .where('l.weight_kg', 'is not', null)
    .execute();
  const byId = new Map(logs.map((log) => [log.id, log]));
  return prs.flatMap((pr) => {
    const log = byId.get(pr.source_id);
    if (log?.student_id !== pr.student_id) return [];
    const date = normalizeDateOnly(log.logged_date);
    const window = windows.get(pr.student_id);
    if (!window || date < window.from || date > window.today) return [];
    const backfill = log.session_id === null && date < window.today;
    const finishedAt = finished.get(pr.student_id + ':' + date);
    if (!backfill && finishedAt === undefined) return [];
    return [
      {
        ...pr,
        source: 'training',
        source_date: date,
        kg: Number(log.weight_kg),
        at: backfill ? pr.at : Math.max(pr.at, finishedAt ?? pr.at),
      },
    ];
  });
}

function better(candidate: Candidate, best: Candidate) {
  if (candidate.kg !== best.kg) return candidate.kg > best.kg;
  if (candidate.source !== best.source) return candidate.source === 'training';
  return candidate.source_date > best.source_date;
}

function answersFor(db: Db, studentIds: string[]) {
  return db.selectFrom('training_one_rm_answers').selectAll().where('student_id', 'in', studentIds);
}

// Both the polled overview and a locked adopt use this exact selection.
async function currentSuggestions(
  db: Db,
  students: Student[],
  now: Date,
  lockedAnswers?: TrainingOneRmAnswersTable[],
) {
  const profiles = new Map(students.map((student) => [student.id, student]));
  const ids = [...profiles.keys()];
  const [meets, candidates, answers] = await Promise.all([
    overviewMeetRows(db, ids),
    trainingCandidates(db, students, now),
    lockedAnswers ?? answersFor(db, ids).execute(),
  ]);
  for (const [student_id, rows] of meets) {
    for (const lift of LIFT_FAMILIES) {
      for (const { row, date } of unresolvedMeetWindow(rows, lift)) {
        const kg = row[`${lift}_best_kg`];
        if (kg !== null)
          candidates.push({
            student_id,
            lift,
            source: 'meet',
            source_id: row.id,
            source_date: date,
            kg: Number(kg),
            at: row.updated_at.getTime(),
          });
      }
    }
  }

  // pg timestamps may include microseconds. Compare at the same millisecond
  // precision as the token the client can echo, including for non-winning rows.
  const answered = new Map(
    answers.map((row) => [row.student_id + ':' + row.lift, row.answered_at.getTime()]),
  );
  const groups = new Map<string, { best: Candidate; current_kg: string; through: number }>();
  for (const c of candidates) {
    const current = profiles.get(c.student_id)?.[`${c.lift}_1rm_kg`];
    if (current == null || !(c.kg > Number(current) && c.kg < 1000)) continue;
    const key = c.student_id + ':' + c.lift;
    if (c.at <= (answered.get(key) ?? -Infinity)) continue;
    const group = groups.get(key);
    if (!group) groups.set(key, { best: c, current_kg: Number(current).toFixed(2), through: c.at });
    else {
      if (better(c, group.best)) group.best = c;
      group.through = Math.max(group.through, c.at);
    }
  }
  const one_rm_suggestions = [...groups.values()].map(({ best, current_kg, through }) => ({
    ...best,
    current_kg,
    kg: best.kg.toFixed(2),
    at: new Date(best.at).toISOString(),
    seen_through: new Date(through).toISOString(),
  }));
  return { one_rm_suggestions, meets, profiles };
}

export async function oneRmOverview(db: Db, students: Student[], now: Date) {
  const eligible = students.filter((s) =>
    LIFT_FAMILIES.some((lift) => s[`${lift}_1rm_kg`] !== null),
  );
  if (!eligible.length) return { one_rm_suggestions: [], meet_prompts: [] };
  const { one_rm_suggestions, meets, profiles } = await currentSuggestions(db, eligible, now);
  return { one_rm_suggestions, meet_prompts: overviewMeetPrompts(meets, profiles) };
}

type Decision =
  | { action: 'adopt' | 'ignore'; lift: LiftFamily; kg: string; seen_through: Date }
  | { action: 'manual'; patch: OneRmPatch };

async function recordAnswers(
  trx: Transaction<Database>,
  student_id: string,
  lifts: LiftFamily[],
  answered_at: Date,
) {
  await trx
    .insertInto('training_one_rm_answers')
    .values(lifts.map((lift) => ({ student_id, lift, answered_at })))
    .onConflict((oc) =>
      oc
        .columns(['student_id', 'lift'])
        .doUpdateSet({ answered_at })
        .where('training_one_rm_answers.answered_at', '<', answered_at),
    )
    .execute();
}

export function answerOneRm(db: Db, coach: string, id: string, decision: Decision) {
  return db.transaction().execute(async (trx) => {
    if (!(await hasAcceptedBond(trx, coach, id))) return 'forbidden' as const;
    // Account deletion locks the student before cascading to bindings. Follow
    // that order, then recheck authorization in case the bond ended while waiting.
    const student = await trx
      .selectFrom('users')
      .select(['id', 'timezone'])
      .where('id', '=', id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!student || !(await hasAcceptedBond(trx, coach, id, 'for share')))
      return 'forbidden' as const;
    const now = new Date();
    if (decision.action === 'manual') {
      const lifts = LIFT_FAMILIES.filter((lift) => decision.patch[`${lift}_1rm_kg`] !== undefined);
      await recordAnswers(trx, student.id, lifts, now);
      return setStudentOneRm(trx, student.id, decision.patch);
    }
    const through = new Date(Math.min(now.getTime(), decision.seen_through.getTime()));
    if (decision.action === 'ignore') {
      await recordAnswers(trx, student.id, [decision.lift], through);
      return 'ignored' as const;
    }
    const answers = await answersFor(trx, [student.id]).forUpdate().execute();
    const profile = await trx
      .selectFrom('student_onboarding_profiles')
      .select(['squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'])
      .where('user_id', '=', student.id)
      .forUpdate()
      .executeTakeFirst();
    if (!profile) return 'changed' as const;
    const { one_rm_suggestions } = await currentSuggestions(
      trx,
      [{ ...student, ...profile }],
      now,
      answers,
    );
    const current = one_rm_suggestions.find((card) => card.lift === decision.lift);
    if (current?.kg !== decision.kg) return 'changed' as const;
    await recordAnswers(trx, student.id, [decision.lift], through);
    return setStudentOneRm(trx, student.id, { [`${decision.lift}_1rm_kg`]: current.kg });
  });
}
