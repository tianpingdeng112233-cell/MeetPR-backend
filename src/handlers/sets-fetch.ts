import { sql, type Kysely, type Selectable } from 'kysely';

import type { Database, SetLogsTable, UserRole } from '../db/types';
import { dateOnly, timestamp } from './serialization';
import { loadFailureLookup } from './set-failure';

type SetLogRow = Selectable<SetLogsTable>;
const setLogColumns = [
  'id',
  'student_id',
  'plan_exercise_id',
  'plan_day_id',
  'exercise_id',
  'set_index',
  'weight_kg',
  'reps',
  'rpe',
  'actual_rir',
  'coach_rpe',
  'completed',
  'failed',
  'filled_by',
  'assumed',
  'adhoc',
  'is_warmup',
  'logged_date',
  'logged_at',
] as const;
type SerializableSetLogRow = Pick<SetLogRow, (typeof setLogColumns)[number]>;

export interface SetLogResponse {
  ready_video_id?: string | null;
  plan_week_number?: number | null;
  plan_day_number?: number | null;
  plan_session_id?: string | null;
  id: string;
  student_id: string;
  plan_exercise_id: string | null;
  plan_day_id: string | null;
  exercise_id: string;
  set_index: number;
  weight_kg: string | null;
  reps: number;
  to_failure: boolean;
  rpe: string | null;
  actual_rir: number | null;
  coach_rpe: string | null;
  completed: boolean;
  failed: boolean;
  filled_by: SetLogRow['filled_by'];
  assumed: boolean;
  adhoc: boolean;
  is_warmup: boolean;
  logged_date: string;
  logged_at: string;
}

async function setLogSerializer(db: Kysely<Database>, rows: SerializableSetLogRow[]) {
  const toFailure = await loadFailureLookup(
    db,
    rows.map((row) => row.plan_exercise_id),
  );
  return (row: SerializableSetLogRow): SetLogResponse => ({
    id: row.id,
    student_id: row.student_id,
    plan_exercise_id: row.plan_exercise_id,
    plan_day_id: row.plan_day_id,
    exercise_id: row.exercise_id,
    set_index: row.set_index,
    weight_kg: row.weight_kg === null ? null : Number(row.weight_kg).toFixed(2),
    reps: row.reps,
    to_failure: !row.is_warmup && toFailure(row.plan_exercise_id, row.set_index),
    rpe: row.rpe == null ? null : Number(row.rpe).toFixed(1),
    actual_rir: row.actual_rir ?? null,
    coach_rpe: row.coach_rpe == null ? null : Number(row.coach_rpe).toFixed(1),
    completed: row.completed,
    failed: row.failed,
    filled_by: row.filled_by,
    assumed: row.assumed,
    adhoc: row.adhoc,
    is_warmup: row.is_warmup,
    logged_date: dateOnly(row.logged_date),
    logged_at: timestamp(row.logged_at),
  });
}

export type SetLogScope = 'plan' | 'all';

// Count the days a student sees in the plan (no rest days, no placeholders) through each day,
// so numbers match the ones the apps derive from the plan. UUIDs compare by byte, not collation.
// Rank the student's plan weeks before joining logs so repeated sets count once.
function numberedDays(db: Kysely<Database>, studentId: string) {
  const throughCurrentDay = sql<boolean>`(
    earlier.day_of_week < d.day_of_week or
    (earlier.day_of_week = d.day_of_week and (
      earlier.sort_order < d.sort_order or
      (earlier.sort_order = d.sort_order and earlier.id <= d.id)
    ))
  )`;
  return db
    .with('visible_days', (qb) =>
      qb
        .selectFrom('plans as p')
        .innerJoin('plan_days as d', 'd.plan_id', 'p.id')
        .where('p.imported_history', '=', false)
        .where('p.trainee_id', '=', studentId)
        .where('d.is_rest', '=', false)
        .where('d.is_placeholder', '=', false)
        .select(['d.id', 'd.plan_id', 'd.week_number', 'd.day_of_week', 'd.sort_order']),
    )
    .selectFrom('visible_days as d')
    .innerJoin('visible_days as earlier', (join) =>
      join
        .onRef('earlier.plan_id', '=', 'd.plan_id')
        .onRef('earlier.week_number', '=', 'd.week_number')
        .on(throughCurrentDay),
    )
    .groupBy(['d.id', 'd.week_number'])
    .select(['d.id', 'd.week_number', sql<number>`count(*)::int`.as('day_number')]);
}

function readySetVideos(db: Kysely<Database>, studentId: string) {
  return db
    .selectFrom('attachments as a')
    .where('a.owner_id', '=', studentId)
    .where('a.kind', '=', 'set_video')
    .where('a.status', '=', 'ready')
    .where('a.is_unlinked_explicit', '=', false);
}

async function fetchStudentHistory(
  db: Kysely<Database>,
  studentId: string,
  from: string,
  to: string,
) {
  const latest = readySetVideos(db, studentId)
    .where('a.set_log_id', 'is not', null)
    .distinctOn('a.set_log_id')
    .select(['a.set_log_id', 'a.id'])
    .orderBy('a.set_log_id')
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc');
  // Join exercises to the numbered days once. Added exercises already point to a day.
  const rows = await db
    .with('days', () => numberedDays(db, studentId))
    .with('slots', (qb) =>
      qb
        .selectFrom('days')
        .innerJoin('plan_exercises as pe', 'pe.plan_day_id', 'days.id')
        .select(['pe.id', 'days.id as day_id', 'days.week_number', 'days.day_number']),
    )
    .selectFrom('set_logs')
    .select(setLogColumns.map((column) => `set_logs.${column}` as const))
    .where('set_logs.student_id', '=', studentId)
    .leftJoin('slots', 'slots.id', 'set_logs.plan_exercise_id')
    .leftJoin('days', 'days.id', 'set_logs.plan_day_id')
    .leftJoin(latest.as('video'), (join) =>
      join.onRef('video.set_log_id', '=', 'set_logs.id').on('set_logs.is_warmup', '=', false),
    )
    .select(({ fn }) => [
      fn.coalesce('slots.week_number', 'days.week_number').as('plan_week_number'),
      fn.coalesce('slots.day_number', 'days.day_number').as('plan_day_number'),
      fn.coalesce('slots.day_id', 'days.id').as('plan_session_id'),
      'video.id as ready_video_id',
    ])
    .where('set_logs.logged_date', '>=', from)
    .where('set_logs.logged_date', '<', to)
    .orderBy('set_logs.logged_date', 'desc')
    .orderBy('set_logs.logged_at', 'desc')
    .execute();
  const toSetLog = await setLogSerializer(db, rows);
  return rows.map((row) => ({
    ...toSetLog(row),
    ready_video_id: row.ready_video_id,
    plan_week_number: row.plan_week_number,
    plan_day_number: row.plan_day_number,
    plan_session_id: row.plan_session_id,
  }));
}

export async function fetchOwnSetLogs(
  db: Kysely<Database>,
  studentId: string,
  from: string,
  to: string,
  scope: SetLogScope,
  role: UserRole,
): Promise<SetLogResponse[]> {
  if (scope === 'all' && (role === 'coached_student' || role === 'self_train_student')) {
    return fetchStudentHistory(db, studentId, from, to);
  }
  const base = db.selectFrom('set_logs').selectAll().where('student_id', '=', studentId);

  // scope=plan preserves the pre-0031 visible set: plan-linked
  // rows only. Deployed builds decode plan_exercise_id
  // as a non-optional UUID, so null rows (adhoc/orphaned) must stay out of
  // their responses. Both scopes use the student's gym-day logged_date so
  // local calendar windows cannot drift at UTC midnight. scope=all additionally
  // includes adhoc/orphaned rows.
  const rows =
    scope === 'plan'
      ? await base
          .where('plan_exercise_id', 'is not', null)
          .where('logged_date', '>=', from)
          .where('logged_date', '<', to)
          .orderBy('logged_at', 'desc')
          .execute()
      : await base
          .where('logged_date', '>=', from)
          .where('logged_date', '<', to)
          .orderBy('logged_date', 'desc')
          .orderBy('logged_at', 'desc')
          .execute();

  if (!rows.length) return [];

  // The wall is capped at 100. Resolve the owner's actual date window in one
  // pass, without signing URLs or issuing one request per set. The coach query
  // deliberately has no such projection, even for a bonded coach.
  const videos = await readySetVideos(db, studentId)
    .innerJoin('set_logs as s', 's.id', 'a.set_log_id')
    .select(['s.id as log', 'a.id as video'])
    .where('s.student_id', '=', studentId)
    .where('s.logged_date', '>=', from)
    .where('s.logged_date', '<', to)
    .where('s.is_warmup', '=', false)
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .execute();
  const latest = new Map<string, string>();
  for (const row of videos) if (!latest.has(row.log)) latest.set(row.log, row.video);
  const toSetLog = await setLogSerializer(db, rows);
  return rows.map((row) => ({ ...toSetLog(row), ready_video_id: latest.get(row.id) ?? null }));
}

export async function fetchCoachSetLogs(
  db: Kysely<Database>,
  coachId: string,
  studentId: string,
  from: string,
  to: string,
  scope: SetLogScope = 'plan',
): Promise<SetLogResponse[]> {
  const rows = await db
    .selectFrom('set_logs as sl')
    .where('sl.is_warmup', '=', false)
    .innerJoin('plan_exercises as pe', 'pe.id', 'sl.plan_exercise_id')
    .innerJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
    .innerJoin('plans as p', 'p.id', 'pd.plan_id')
    .select([
      'sl.id as id',
      'sl.student_id as student_id',
      'sl.plan_exercise_id as plan_exercise_id',
      'sl.plan_day_id as plan_day_id',
      'sl.exercise_id as exercise_id',
      'sl.set_index as set_index',
      'sl.weight_kg as weight_kg',
      'sl.reps as reps',
      'sl.rpe as rpe',
      'sl.actual_rir as actual_rir',
      'sl.coach_rpe as coach_rpe',
      'sl.completed as completed',
      'sl.failed as failed',
      'sl.assumed as assumed',
      'sl.filled_by',
      'sl.adhoc as adhoc',
      'sl.is_warmup as is_warmup',
      'sl.logged_date as logged_date',
      'sl.logged_at as logged_at',
    ])
    .where('sl.student_id', '=', studentId)
    .where('p.coach_id', '=', coachId)
    .where('p.trainee_id', '=', studentId)
    .where('p.status', '=', 'published')
    .where('sl.logged_date', '>=', from)
    .where('sl.logged_date', '<', to)
    .orderBy('sl.logged_at', 'desc')
    .execute();

  const toSetLog = await setLogSerializer(db, rows);
  if (scope === 'plan') return rows.map(toSetLog);

  const added = await db
    .selectFrom('set_logs as sl')
    .where('sl.is_warmup', '=', false)
    .innerJoin('plan_days as pd', 'pd.id', 'sl.plan_day_id')
    .innerJoin('plans as p', 'p.id', 'pd.plan_id')
    .selectAll('sl')
    .where('sl.student_id', '=', studentId)
    .where('sl.adhoc', '=', true)
    .where('p.coach_id', '=', coachId)
    .where('p.trainee_id', '=', studentId)
    .where('p.status', '=', 'published')
    .where('sl.logged_date', '>=', from)
    .where('sl.logged_date', '<', to)
    .execute();
  return [...rows, ...added]
    .sort((left, right) => right.logged_at.getTime() - left.logged_at.getTime())
    .map(toSetLog);
}
