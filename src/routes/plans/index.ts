import { daySkips, clearDaySkips, transferDaySkips } from '../../handlers/day-skips';
import type { ZodError } from 'zod';
import {
  applyWarmupOverrides,
  validWarmupReferences,
  completeWarmup,
  planWarmups,
  supportsWarmup,
} from '../../handlers/warmups';
import { slotKey } from '../../handlers/day-completion-sets';
import { requirePlan } from '../../services/coach-entitlements';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Router, type Request, type Router as ExpressRouter } from 'express';
import type { Kysely, Selectable, Transaction, Updateable } from 'kysely';
import { sql } from 'kysely';

import {
  currentPlanId,
  handoffOrder,
  handoffStatus,
  trainingProgress,
  visibleToLegacyStudent,
} from '../../domain/plan-handoff';
import { trainingExtended } from '../../domain/plan-notice';
import {
  lockPlanShiftContext,
  lockPlanCalendarChange,
  readCalendar,
  studentDateOptions,
  assertPlanDates,
  planDatesErrorHandler,
} from '../../handlers/plan-dates';
import { readHandoffPlans } from '../../handlers/plan-handoff';
import { hasAcceptedBond, resolveCanonicalAcceptedBond } from '../../db/bonds';
import { planIdForDay, planIdForExercise, planIdForSet } from '../../db/planOwnership';
import type {
  Database,
  PlanDayShiftsTable,
  PlanDaysTable,
  PlanExercisesTable,
  PlanShiftBatchesTable,
  PlansTable,
  PlanSetsTable,
  PlanStatus,
  UserRole,
} from '../../db/types';
import {
  effectiveDateBeforeBatch,
  effectivePlanDays,
  planDayDates,
  latestShiftBatch,
  plannedDate as plannedDayDate,
  totalEffectivePlanShiftDays,
} from '../../domain/plan-calendar';
import { hasActiveEvaluation } from '../../handlers/evaluations';
import {
  lockCompletionContext,
  manuallyCompletePlanDay,
  undoPlanDayCompletion,
} from '../../handlers/plan-day-completions';
import type { PreferredLocale } from '../../i18n/locale';
import type { Logger } from '../../logger';
import { requireRole } from '../../middleware/auth';
import { notifyPlanPublished } from '../../services/notifications';
import { pushDisplayNameFields, tryEnqueuePushOutbox } from '../../services/push-outbox';
import { draftAccess, insertPlan, trainingMaxWrite } from './drafts';
import {
  validateCoachEdit,
  studentWeekDates,
  completedDayIds as readCompletedDayIds,
  resetStudentMoves,
  deleteStudentMoves,
} from './student-week-dates';
import { planGroup, planGroups } from './groups';
import { uuidEquals } from '../../utils/uuid';
import {
  isoWeekday,
  localCalendarDate,
  normalizeDateOnly,
  utcDate,
  utcDateOnly,
} from '../../utils/date';
import { lockVisibleMainLiftFlags } from '../exercises';
import { mainLiftFlags } from '../exercises/main-lift';
import { route, validationEnvelope } from '../http';
import {
  assertEditableTargets,
  assertEditableReferences,
  checkLockedRevision,
  lockEditableRevision,
  supportsTargets,
  targetsVersion,
  targetsErrorHandler,
} from './target-compatibility';
import { isPurePlanExtension, withPlanEndDate } from './plan-extension';
import {
  restoreOmittedTempos,
  ExerciseIdParamSchema,
  BatchDaysBodySchema,
  CoachPlanShiftBodySchema,
  CoachNoteSchema,
  CompletePlanDayBodySchema,
  CreatePlanBodySchema,
  CreatePlanDayBodySchema,
  CreatePlanExerciseBodySchema,
  CreatePlanSetBodySchema,
  DayIdParamSchema,
  IdParamSchema,
  ImportedHistoryBodySchema,
  PatchPlanBodySchema,
  PatchPlanDayBodySchema,
  PatchPlanExerciseBodySchema,
  PatchPlanSetBodySchema,
  PendingRevisionBodySchema,
  SetIdParamSchema,
  StudentPlansParamSchema,
  StudentPlansQuerySchema,
  type CreatePlanSetBody,
  type BatchDaysBody,
} from './schemas';
import {
  batchUsesNewIntensityShape,
  intensityState,
  intensityWrite,
  legacyIntensityPatch,
  mergedIntensityState,
  referencesSelf,
  normalizeLegacyBodyweightSets,
  stripDropHint,
  usesLegacyIntensityShape,
  usesNewIntensityShape,
  validateIntensityState,
} from './intensity';
import {
  projectPlanSnapshot,
  normalizePlanSnapshot,
  type PlanExerciseResponse,
  type PlanShiftSummaryResponse,
  type PlanSetResponse,
  type StudentReference,
  type PlanWithChildrenResponse,
  toImportedHistory,
  toPlan,
  toPlanDay,
  toPlanDayCompletion,
  toPlanExercise,
  toPlanShiftSummary,
  toPlanSet,
} from './serialization';

interface PlansRouterDeps {
  billingEnforced?: boolean;
  db: Kysely<Database>;
  logger: Logger;
  pushEnabled?: boolean;
  coachPlanShiftEnabled?: boolean;
  studentDaySkipEnabled?: boolean;
  studentWeekDatesEnabled?: boolean;
  restDaysEnabled?: boolean;
}

type DbExecutor = Kysely<Database> | Transaction<Database>;
type PlanRow = Selectable<PlansTable>;
type PlanDayRow = Selectable<PlanDaysTable>;
type PlanDayShiftRow = Omit<Selectable<PlanDayShiftsTable>, 'seq'> & {
  seq: number;
  kind?: PlanShiftBatchRow['kind'] | null;
};
type PlanShiftBatchRow = Selectable<PlanShiftBatchesTable>;
type PlanSetRow = Selectable<PlanSetsTable>;
type OwnedPlanWithPendingRevision = PlanRow & {
  pending_revision_saved_at: Date | null;
};
type PlanSetValidationShape = Pick<
  PlanSetRow,
  'target_reps' | 'target_reps_max' | 'intensity_mode' | 'target_value'
>;

interface PublishCounts {
  day_count: number;
  exercise_count: number;
  set_count: number;
  empty_day_count: number;
  empty_exercise_count: number;
}

interface ImportedHistorySetRow {
  plan_day_id: string;
  plan_exercise_id: string;
  exercise_id: string;
  week_number: number;
  day_of_week: number;
  set_number: number;
  target_reps: number;
  intensity_mode: PlanSetRow['intensity_mode'];
  target_value: string | null;
}

interface ImportedHistoryCandidate {
  set: ImportedHistorySetRow;
  plannedDate: string;
}

function validationIssue(path: string[], message: string) {
  return { error: 'VALIDATION_ERROR', issues: [{ path, message }] };
}

function supportsTempo(req: Request): boolean {
  return (
    req
      .get('X-MeetPR-Caps')
      ?.split(',')
      .some((cap) => cap.trim() === 'tempo') ?? false
  );
}

function exerciseValidationStatus(error: ZodError) {
  return error.issues.some(({ path }) => path[0] === 'row_key' || path[0] === 'tempo') ? 422 : 400;
}

interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

function ensureUser(req: { user?: AuthenticatedUser }): AuthenticatedUser | null {
  return req.user ?? null;
}

function isAllowedPlanStatusTransition(from: PlanStatus, to: PlanStatus): boolean {
  return (
    (from === 'published' && to === 'paused') ||
    (from === 'paused' && to === 'published') ||
    (from === 'published' && to === 'completed')
  );
}

async function selectOwnedPlan(
  db: DbExecutor,
  planId: string,
  coachId: string,
): Promise<PlanRow | undefined> {
  return db
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', planId)
    .where('coach_id', '=', coachId)
    .executeTakeFirst();
}

async function selectOwnedPlanWithPendingRevision(
  db: DbExecutor,
  planId: string,
  coachId: string,
): Promise<OwnedPlanWithPendingRevision | undefined> {
  return db
    .selectFrom('plans')
    .leftJoin('plan_pending_revisions', 'plan_pending_revisions.plan_id', 'plans.id')
    .selectAll('plans')
    .select('plan_pending_revisions.saved_at as pending_revision_saved_at')
    .where('plans.id', '=', planId)
    .where('plans.coach_id', '=', coachId)
    .executeTakeFirst();
}

function timestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

export function parsedJson(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

async function studentReferences(
  db: Kysely<Database>,
  studentId: string,
  version: number,
  days: PlanDayRow[],
  exercises: Selectable<PlanExercisesTable>[],
  sets: PlanSetRow[],
) {
  const result = new Map<string, StudentReference>();
  if (!sets.some((set) => set.ref_row_key != null)) return result;
  const byId = new Map(exercises.map((exercise) => [exercise.id, exercise]));
  // Sets are ordered by set_number. Logs use the zero-based position within
  // each exercise, even when numbers have gaps.
  const nextIndex = new Map<string, number>();
  const targets = new Map<string, { exercise: Selectable<PlanExercisesTable>; index: number }>();
  for (const set of sets) {
    const exercise = byId.get(set.plan_exercise_id);
    if (!exercise) continue;
    const index = nextIndex.get(exercise.id) ?? 0;
    targets.set(slotKey(exercise.row_key, set.set_number), { exercise, index });
    nextIndex.set(exercise.id, index + 1);
  }
  const resolved = sets.flatMap((set) => {
    if (set.ref_row_key == null || set.ref_set_number == null) return [];
    const target = targets.get(slotKey(set.ref_row_key, set.ref_set_number));
    if (!target) return [];
    const sameDay = target.exercise.plan_day_id === byId.get(set.plan_exercise_id)?.plan_day_id;
    return [{ set, ...target, sameDay }];
  });
  if (!resolved.length) return result;
  if (version < 3) {
    const rows = await db
      .selectFrom('exercises')
      .select(['id', 'name'])
      .where('id', 'in', [...new Set(resolved.map((entry) => entry.exercise.exercise_id))])
      .execute();
    const names = new Map(rows.map((row) => [row.id, row.name]));
    const byDay = new Map(days.map((day) => [day.id, day]));
    for (const { set, exercise, sameDay } of resolved) {
      const day = byDay.get(exercise.plan_day_id);
      const name = names.get(exercise.exercise_id);
      if (!day || !name) continue;
      const prefix = sameDay
        ? ''
        : `W${String(day.week_number)} 周${'一二三四五六日'.charAt(day.day_of_week - 1)} `;
      result.set(set.id, { label: `${prefix}${name} 第 ${String(set.ref_set_number)} 组` });
    }
    return result;
  }
  const crossDay = resolved.filter((entry) => !entry.sameDay);
  if (!crossDay.length) return result;
  const logs = await db
    .selectFrom('set_logs')
    .select(['plan_exercise_id', 'set_index', 'weight_kg'])
    .where('student_id', '=', studentId)
    .where('plan_exercise_id', 'in', [...new Set(crossDay.map((entry) => entry.exercise.id))])
    .where('completed', '=', true)
    .where('failed', '=', false)
    .where('weight_kg', '>', '0')
    .where('reps', '>=', 1)
    .execute();
  const weights = new Map(
    logs.flatMap((log) =>
      log.plan_exercise_id
        ? [[slotKey(log.plan_exercise_id, log.set_index), log.weight_kg] as const]
        : [],
    ),
  );
  for (const { set, exercise, index } of crossDay)
    result.set(set.id, { actualKg: weights.get(slotKey(exercise.id, index)) ?? null });
  return result;
}

export async function getPlanWithChildren(
  db: Kysely<Database>,
  plan: PlanRow,
  includeRestDays = false,
  studentView = false,
  version = 1,
  studentWeekDatesEnabled = false,
  tempoView: 'structured' | PreferredLocale = studentView ? 'zh-Hans' : 'structured',
  includeWarmups = false,
): Promise<PlanWithChildrenResponse> {
  const dayRows = await db
    .selectFrom('plan_days as pd')
    .leftJoin('plan_day_completions as pdc', 'pdc.plan_day_id', 'pd.id')
    .selectAll('pd')
    .select([
      'pdc.completed_at as completion_completed_at',
      'pdc.source as completion_source',
      'pdc.actual_completion_date',
    ])
    .where('pd.plan_id', '=', plan.id)
    .$if(!includeRestDays, (query) => query.where('pd.is_rest', '=', false))
    .$if(studentView, (query) => query.where('pd.is_placeholder', '=', false))
    .orderBy('pd.week_number', 'asc')
    .orderBy('pd.day_of_week', 'asc')
    .orderBy('pd.sort_order', 'asc')
    .orderBy('pd.id', 'asc')
    .execute();

  const dayIds = dayRows.map((day) => day.id);
  const skips = await daySkips(db, dayIds);
  const exerciseRows =
    dayIds.length === 0
      ? []
      : await db
          .selectFrom('plan_exercises')
          .selectAll()
          .where('plan_day_id', 'in', dayIds)
          .orderBy('sort_order', 'asc')
          .execute();

  const shiftData = await planShiftSummaries(db, [plan], includeRestDays, studentView);
  const shiftRows = shiftData.shiftsByPlan.get(plan.id) ?? [];

  const exerciseIds = exerciseRows.map((exercise) => exercise.id);
  const loggedExerciseIds = await planExercisesWithLogs(db, exerciseIds, studentView);
  const setRows =
    exerciseIds.length === 0
      ? []
      : await db
          .selectFrom('plan_sets')
          .selectAll()
          .where('plan_exercise_id', 'in', exerciseIds)
          .orderBy('set_number', 'asc')
          .execute();

  const filled =
    studentView && exerciseIds.length
      ? await db
          .selectFrom('set_logs')
          .select(['plan_exercise_id', 'set_index', 'filled_by'])
          .where('student_id', '=', plan.trainee_id)
          .where('plan_exercise_id', 'in', exerciseIds)
          .where('filled_by', 'is not', null)
          .execute()
      : [];
  const origins = new Map(
    filled.flatMap((row) =>
      row.plan_exercise_id
        ? [[slotKey(row.plan_exercise_id, row.set_index), row.filled_by] as const]
        : [],
    ),
  );
  const references = studentView
    ? await studentReferences(db, plan.trainee_id, version, dayRows, exerciseRows, setRows)
    : undefined;
  const setsByExercise = new Map<string, PlanSetResponse[]>();
  for (const set of setRows) {
    const sets = setsByExercise.get(set.plan_exercise_id) ?? [];
    const response = toPlanSet(set, version, studentView, references?.get(set.id));
    const filledBy = origins.get(slotKey(set.plan_exercise_id, sets.length));
    if (filledBy) response.filled_by = filledBy;
    sets.push(response);
    setsByExercise.set(set.plan_exercise_id, sets);
  }

  const exercisesByDay = new Map<string, PlanExerciseResponse[]>();
  for (const exercise of exerciseRows) {
    const exercises = exercisesByDay.get(exercise.plan_day_id) ?? [];
    exercises.push(
      toPlanExercise(
        exercise,
        setsByExercise.get(exercise.id) ?? [],
        loggedExerciseIds.has(exercise.id),
        version,
        tempoView,
      ),
    );
    exercisesByDay.set(exercise.plan_day_id, exercises);
  }

  const warmups = includeWarmups
    ? await planWarmups(db, plan.coach_id, dayRows, studentView)
    : null;
  const dated = planDayDates(plan, dayRows, shiftRows);
  const options =
    studentWeekDatesEnabled && studentView && plan.status === 'published' && plan.coach_id != null
      ? studentDateOptions(
          await readCalendar(db, plan, 'student', { days: dayRows, shifts: shiftRows }),
          dated,
          new Set(
            dayRows.filter((day) => day.completion_completed_at != null).map((day) => day.id),
          ),
        )
      : undefined;
  const shiftSummary = shiftData.summaries.get(plan.id) ?? toPlanShiftSummary(plan, [], [], []);

  return {
    ...toPlan(plan),
    ...shiftSummary,
    ...options,
    ...(warmups && { warmup_contents: warmups.warmup_contents }),
    days: dated.map(({ day, effectiveDate, coachDate }) => ({
      ...warmups?.byDay.get(day.id),
      coach_date: coachDate === effectiveDate ? null : coachDate,
      ...(includeRestDays ? { is_rest: day.is_rest } : {}),
      ...(!studentView && day.is_placeholder ? { is_placeholder: true } : {}),
      ...toPlanDay(
        day,
        exercisesByDay.get(day.id) ?? [],
        effectiveDate === plannedDayDate(plan.start_date, day.week_number, day.day_of_week)
          ? null
          : effectiveDate,
        day.completion_completed_at ?? null,
        day.completion_source ?? null,
        day.actual_completion_date,
      ),
      skip: day.completion_completed_at != null ? null : (skips.get(day.id) ?? null),
    })),
  };
}

async function planShiftSummaries(
  db: Kysely<Database>,
  plans: Pick<PlanRow, 'id' | 'start_date'>[],
  includeRestDays = false,
  studentView = false,
): Promise<{
  summaries: Map<string, PlanShiftSummaryResponse>;
  shiftsByPlan: Map<string, PlanDayShiftRow[]>;
}> {
  if (plans.length === 0) {
    return { summaries: new Map(), shiftsByPlan: new Map() };
  }

  const rows = await db
    .selectFrom('plan_day_shifts as pds')
    .innerJoin('plan_days as pd', 'pd.id', 'pds.plan_day_id')
    .$if(!includeRestDays, (query) => query.where('pd.is_rest', '=', false))
    .$if(studentView, (query) => query.where('pd.is_placeholder', '=', false))
    .leftJoin('plan_shift_batches as psb', 'psb.id', 'pds.batch_id')
    .select([
      'pd.plan_id as plan_id',
      'pd.week_number as week_number',
      'pd.day_of_week as day_of_week',
      'pds.id as shift_id',
      'pds.seq as shift_seq',
      'pds.plan_day_id as plan_day_id',
      'pds.student_id as student_id',
      'pds.batch_id as batch_id',
      'pds.shifted_to_date as shifted_to_date',
      'pds.created_at as shift_created_at',
      'psb.id as metadata_id',
      'psb.kind as kind',
      'psb.actor_role as actor_role',
      'psb.anchor_date as anchor_date',
      'psb.offset_days as offset_days',
      'psb.created_at as batch_created_at',
    ])
    .where(
      'pd.plan_id',
      'in',
      plans.map((plan) => plan.id),
    )
    .execute();
  const rowsByPlan = new Map<
    string,
    {
      batches: Pick<
        PlanShiftBatchRow,
        'id' | 'actor_role' | 'anchor_date' | 'offset_days' | 'created_at'
      >[];
      batchIds: Set<string>;
      days: Pick<PlanDayRow, 'id' | 'week_number' | 'day_of_week'>[];
      dayIds: Set<string>;
      shifts: PlanDayShiftRow[];
    }
  >();
  for (const row of rows) {
    const planRows = rowsByPlan.get(row.plan_id) ?? {
      batches: [],
      batchIds: new Set<string>(),
      days: [],
      dayIds: new Set<string>(),
      shifts: [],
    };
    if (
      row.metadata_id !== null &&
      row.actor_role !== null &&
      row.anchor_date !== null &&
      row.offset_days !== null &&
      row.batch_created_at !== null &&
      !planRows.batchIds.has(row.metadata_id)
    ) {
      planRows.batchIds.add(row.metadata_id);
      planRows.batches.push({
        id: row.metadata_id,
        actor_role: row.actor_role,
        anchor_date: row.anchor_date,
        offset_days: row.offset_days,
        created_at: row.batch_created_at,
      });
    }
    if (!planRows.dayIds.has(row.plan_day_id)) {
      planRows.dayIds.add(row.plan_day_id);
      planRows.days.push({
        id: row.plan_day_id,
        week_number: row.week_number,
        day_of_week: row.day_of_week,
      });
    }
    planRows.shifts.push({
      id: row.shift_id,
      kind: row.kind,
      seq: Number(row.shift_seq),
      plan_day_id: row.plan_day_id,
      student_id: row.student_id,
      batch_id: row.batch_id,
      shifted_to_date: row.shifted_to_date,
      created_at: row.shift_created_at,
    });
    rowsByPlan.set(row.plan_id, planRows);
  }

  return {
    summaries: new Map(
      plans.map((plan) => {
        const planRows = rowsByPlan.get(plan.id);
        return [
          plan.id,
          toPlanShiftSummary(
            plan,
            planRows?.days ?? [],
            planRows?.shifts.filter((row) => row.kind !== 'student_week') ?? [],
            planRows?.batches ?? [],
          ),
        ];
      }),
    ),
    shiftsByPlan: new Map(plans.map((plan) => [plan.id, rowsByPlan.get(plan.id)?.shifts ?? []])),
  };
}

async function prescribedSets(db: DbExecutor, exerciseIds: string[]) {
  if (!exerciseIds.length) return [];
  return db
    .selectFrom('plan_sets')
    .select('plan_exercise_id')
    .where('plan_exercise_id', 'in', exerciseIds)
    .execute();
}

async function publishCounts(db: DbExecutor, planId: string): Promise<PublishCounts> {
  const days = await db
    .selectFrom('plan_days')
    .where('is_rest', '=', false)
    .select(['id'])
    .where('plan_id', '=', planId)
    .execute();
  const dayIds = days.map((day) => day.id);

  const exercises =
    dayIds.length === 0
      ? []
      : await db
          .selectFrom('plan_exercises')
          .select(['id', 'plan_day_id'])
          .where('plan_day_id', 'in', dayIds)
          .execute();
  const exerciseIds = exercises.map((exercise) => exercise.id);

  const sets = await prescribedSets(db, exerciseIds);
  const daysWithExercises = new Set(exercises.map((exercise) => exercise.plan_day_id));
  const exercisesWithSets = new Set(sets.map((set) => set.plan_exercise_id));

  return {
    day_count: days.length,
    exercise_count: exercises.length,
    set_count: sets.length,
    empty_day_count: days.filter((day) => !daysWithExercises.has(day.id)).length,
    empty_exercise_count: exercises.filter((exercise) => !exercisesWithSets.has(exercise.id))
      .length,
  };
}

function isPublishIncomplete(counts: PublishCounts, allowEmptyDays: boolean): boolean {
  return (
    counts.exercise_count === 0 ||
    counts.empty_exercise_count > 0 ||
    (!allowEmptyDays && counts.empty_day_count > 0)
  );
}

function normalizeTargetValue(value: string): string {
  return Number(value).toFixed(2);
}

function setIntensityWrite(set: CreatePlanSetBody): ReturnType<typeof intensityWrite> {
  if (usesNewIntensityShape(set) && !usesLegacyIntensityShape(set))
    return intensityWrite(intensityState(set));
  if (set.intensity_mode === undefined || set.target_value === undefined) {
    throw new Error('validated legacy intensity is incomplete');
  }
  return {
    intensity_mode: set.intensity_mode,
    target_value: normalizeTargetValue(set.target_value),
  };
}

// Call only after acquiring the parent exercise lock (or creating a new
// exercise in batch). Read the final row, then normalize all its sets together.
async function normalizeLegacyBodyweightExercise(
  db: DbExecutor,
  exerciseId: string,
  writes: Pick<CreatePlanSetBody, 'intensity_mode' | 'target_value'>[],
): Promise<void> {
  // intensityWrite projects new-system values over the old fields. A conflicting
  // old field in the original request must still disqualify the entire exercise.
  if (
    writes.some(
      (set) =>
        (set.intensity_mode !== undefined && set.intensity_mode !== 'rpe') ||
        (set.target_value !== undefined && Number(set.target_value) !== 10),
    )
  )
    return;
  const sets = await db
    .selectFrom('plan_sets')
    .selectAll()
    .where('plan_exercise_id', '=', exerciseId)
    .execute();
  const normalized = normalizeLegacyBodyweightSets(sets);
  if (normalized === sets) return;
  for (const set of normalized) {
    await db
      .updateTable('plan_sets')
      .set({ load_mode: set.load_mode, target_rpe: set.target_rpe, coach_note: set.coach_note })
      .where('id', '=', set.id)
      .execute();
  }
}

type BatchDay = BatchDaysBody['upsert_days'][number];

export async function writeBatchDays(
  trx: Transaction<Database>,
  plan: PlanRow,
  days: BatchDay[],
  flags: Map<string, boolean>,
  warmupEdits: Parameters<typeof applyWarmupOverrides>[1],
  {
    refills,
    dateSources,
    warmupSources,
    skipSources,
    allowEmptyDays = false,
    legacyTargets = false,
  }: {
    refills?: Map<BatchDay, string>;
    dateSources?: Map<BatchDay, string>;
    warmupSources?: Map<BatchDay, string>;
    skipSources?: Map<BatchDay, string>;
    allowEmptyDays?: boolean;
    legacyTargets?: boolean;
  } = {},
) {
  const replacements = new Map<string, { id: string; resetDate: boolean }>();
  let exercisesCreated = 0;
  let setsCreated = 0;
  for (const day of days) {
    const refillId = refills?.get(day);
    const createdDay = refillId
      ? await trx
          .updateTable('plan_days')
          .set({ is_placeholder: false, is_rest: false, sort_order: day.sort_order })
          .where('id', '=', refillId)
          .where('plan_id', '=', plan.id)
          .returning('id')
          .executeTakeFirstOrThrow()
      : await trx
          .insertInto('plan_days')
          .values({
            plan_id: plan.id,
            ...(day.is_rest !== undefined ? { is_rest: day.is_rest } : {}),
            is_placeholder:
              allowEmptyDays &&
              plan.status === 'published' &&
              !day.is_rest &&
              !day.exercises.length,
            week_number: day.week_number,
            day_of_week: day.day_of_week,
            sort_order: day.sort_order,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

    // Reparent before the old day's cascading delete. Updating the FK
    // in place preserves each batch's seq, including stacked shifts.
    const sourceId = dateSources?.get(day);
    if (sourceId) {
      await trx
        .updateTable('plan_day_shifts')
        .set({ plan_day_id: createdDay.id })
        .where('plan_day_id', '=', sourceId)
        .execute();
    }

    const skipSource = skipSources?.get(day);
    if (skipSource)
      replacements.set(skipSource, { id: createdDay.id, resetDate: day.reset_date === true });

    const warmupSource = warmupSources?.get(day);
    if (warmupSource) {
      await trx
        .updateTable('plan_day_warmups')
        .set({ plan_day_id: createdDay.id })
        .where('plan_day_id', '=', warmupSource)
        .execute();
      if (warmupEdits.has(warmupSource))
        warmupEdits.set(createdDay.id, warmupEdits.get(warmupSource) ?? null);
      warmupEdits.delete(warmupSource);
    }
    if (day.warmup_overrides !== undefined) warmupEdits.set(createdDay.id, day.warmup_overrides);

    for (const exercise of day.exercises) {
      const createdExercise = await trx
        .insertInto('plan_exercises')
        .values({
          plan_day_id: createdDay.id,
          ...(exercise.row_key && { row_key: exercise.row_key }),
          exercise_id: exercise.exercise_id,
          is_main_lift: flags.get(exercise.exercise_id) === true,
          sort_order: exercise.sort_order,
          tempo: exercise.tempo ? JSON.stringify(exercise.tempo) : null,
          notes: exercise.notes ?? null,
          target: exercise.target ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      exercisesCreated += 1;

      if (exercise.sets.length > 0) {
        await trx
          .insertInto('plan_sets')
          .values(
            exercise.sets.map((set) => ({
              plan_exercise_id: createdExercise.id,
              set_number: set.set_number,
              target_reps: set.target_reps,
              target_reps_max: set.target_reps_max ?? null,
              ...setIntensityWrite(set),
              set_type: set.set_type,
              rest_seconds: set.rest_seconds ?? null,
              coach_note: set.coach_note ?? null,
            })),
          )
          .execute();
        if (legacyTargets)
          await normalizeLegacyBodyweightExercise(trx, createdExercise.id, exercise.sets);
        setsCreated += exercise.sets.length;
      }
    }
  }

  await transferDaySkips(trx, replacements);
  return { exercisesCreated, setsCreated };
}

async function planExercisesWithLogs(
  db: DbExecutor,
  exerciseIds: string[],
  includeWarmups = true,
): Promise<Set<string>> {
  if (exerciseIds.length === 0) return new Set();

  const rows = await db
    .selectFrom('set_logs')
    .select('plan_exercise_id')
    .$if(!includeWarmups, (query) => query.where('is_warmup', '=', false))
    .where('plan_exercise_id', 'in', exerciseIds)
    .where((eb) =>
      eb.or([
        eb('completed', '=', true),
        eb('failed', '=', true),
        eb('filled_by', 'is not', null),
        eb('coach_rpe', 'is not', null),
        // 0088 requires a plan link even for a cancelled warm-up.
        eb('is_warmup', '=', true),
        eb(
          'id',
          'in',
          eb.selectFrom('attachments').select('set_log_id').where('set_log_id', 'is not', null),
        ),
        eb(
          sql<string>`set_logs.id::text`,
          'in',
          eb
            .selectFrom('messages')
            .select(sql<string>`lower(set_ref ->> 'set_log_id')`.as('log_id'))
            .where('set_ref', 'is not', null),
        ),
      ]),
    )
    .groupBy('plan_exercise_id')
    .orderBy('plan_exercise_id', 'asc')
    .execute();

  return new Set(
    rows.flatMap((row) => (row.plan_exercise_id === null ? [] : [row.plan_exercise_id])),
  );
}

// The caller holds the parent exercises FOR UPDATE (blocks new FK links).
// A re-tick can update an existing log without taking that FK lock. Lock all
// linked rows first, then use a fresh statement snapshot for the history check.
async function lockAndReadExerciseHistory(trx: Transaction<Database>, exerciseIds: string[]) {
  if (!exerciseIds.length) return new Set<string>();
  const logs = await trx
    .selectFrom('set_logs')
    .select('id')
    .where('plan_exercise_id', 'in', exerciseIds)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  return logs.length ? planExercisesWithLogs(trx, exerciseIds) : new Set<string>();
}

async function planExerciseHasLogs(trx: Transaction<Database>, exerciseId: string) {
  return (await lockAndReadExerciseHistory(trx, [exerciseId])).size > 0;
}

// Only after lockAndReadExerciseHistory found no history for these exercises.
// Every linked row is then a locked cancellation. Keep the original log intact.
async function detachCancelledLogs(trx: Transaction<Database>, exerciseIds: string[]) {
  if (!exerciseIds.length) return;
  await trx
    .updateTable('set_logs')
    .set({ plan_exercise_id: null })
    .where('plan_exercise_id', 'in', exerciseIds)
    .execute();
}

// Shift context has already locked these days.
async function planDaysHaveLogs(trx: Transaction<Database>, dayIds: string[]) {
  const exercises = await lockExercisesForDays(trx, dayIds);
  const ids = exercises.map((row) => row.id);
  return (await lockAndReadExerciseHistory(trx, ids)).size > 0;
}

interface ShiftedDayResponse {
  day_id: string;
  shifted_to_date: string;
}

type PlanShiftError =
  | 'ALREADY_STARTED'
  | 'NO_ACTIVE_SHIFT'
  | 'NOT_PLAN_STUDENT'
  | 'PLAN_NOT_ACTIVE'
  | 'SHIFT_ONLY_TODAY'
  | 'SHIFT_OWNED_BY_COACH'
  | 'UNDO_WINDOW_PASSED';

function addUtcDaysToDateOnly(value: string, days: number): string {
  const date = utcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return utcDateOnly(date);
}

async function createWholePlanShift(
  db: Transaction<Database>,
  planId: string,
  studentId: string,
): Promise<
  | {
      type: 'shifted';
      batchId: string;
      shiftedDays: ShiftedDayResponse[];
      totalOffsetDays: number;
      coachId: string;
    }
  | { type: 'error'; error: PlanShiftError }
> {
  const owner = await db
    .selectFrom('plans')
    .select('coach_id')
    .where('id', '=', planId)
    .where('trainee_id', '=', studentId)
    .executeTakeFirst();
  if (owner?.coach_id == null) return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  const calendar = await lockPlanCalendarChange(db, planId, owner.coach_id, 'student_shift');
  if (!calendar) return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  const context = await lockPlanShiftContext(db, calendar.plan);
  if (context.plan.coach_id == null || !uuidEquals(context.plan.trainee_id, studentId)) {
    return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  }
  if (context.plan.status !== 'published') {
    return { type: 'error', error: 'PLAN_NOT_ACTIVE' };
  }
  const coachId = context.plan.coach_id;

  const today = localCalendarDate(new Date(), context.timezone);
  const effectiveDays = effectivePlanDays(
    context.plan,
    context.days.filter((day) => !day.is_rest),
    context.shifts,
  );
  const todayDay = effectiveDays.find((item) => item.effectiveDate === today);
  if (!todayDay) {
    return { type: 'error', error: 'SHIFT_ONLY_TODAY' };
  }
  if (await planDaysHaveLogs(db, [todayDay.day.id])) {
    return { type: 'error', error: 'ALREADY_STARTED' };
  }

  const batchId = randomUUID();
  const shiftedDays = effectiveDays
    .filter((item) => item.effectiveDate >= today)
    .map((item) => ({
      day_id: item.day.id,
      shifted_to_date: addUtcDaysToDateOnly(item.effectiveDate, 1),
    }));
  const nextSeq = Math.max(0, ...calendar.shifts.map((shift) => shift.seq)) + 1;
  assertPlanDates(
    calendar,
    context.plan,
    calendar.days,
    [
      ...calendar.shifts,
      ...shiftedDays.map((day) => ({
        id: randomUUID(),
        seq: nextSeq,
        plan_day_id: day.day_id,
        batch_id: batchId,
        shifted_to_date: day.shifted_to_date,
        created_at: new Date(),
      })),
    ],
    true,
  );
  await db
    .insertInto('plan_shift_batches')
    .values({
      id: batchId,
      plan_id: planId,
      actor_id: studentId,
      actor_role: 'coached_student',
      anchor_date: today,
      offset_days: 1,
    })
    .execute();
  await db
    .insertInto('plan_day_shifts')
    .values(
      shiftedDays.map((day) => ({
        plan_day_id: day.day_id,
        student_id: studentId,
        batch_id: batchId,
        shifted_to_date: day.shifted_to_date,
      })),
    )
    .execute();

  return {
    type: 'shifted',
    batchId,
    shiftedDays,
    totalOffsetDays: new Set(context.shifts.map((shift) => shift.batch_id)).size + 1,
    coachId,
  };
}

async function undoLatestWholePlanShift(
  db: Transaction<Database>,
  planId: string,
  studentId: string,
): Promise<{ type: 'deleted'; batchId: string } | { type: 'error'; error: PlanShiftError }> {
  const owner = await db
    .selectFrom('plans')
    .select('coach_id')
    .where('id', '=', planId)
    .where('trainee_id', '=', studentId)
    .executeTakeFirst();
  if (owner?.coach_id == null) return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  const calendar = await lockPlanCalendarChange(db, planId, owner.coach_id, 'student_shift');
  if (!calendar) return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  const context = await lockPlanShiftContext(db, calendar.plan);
  if (context.plan.coach_id == null || !uuidEquals(context.plan.trainee_id, studentId)) {
    return { type: 'error', error: 'NOT_PLAN_STUDENT' };
  }

  const batchRows = latestShiftBatch(context.shifts);
  const firstBatchRow = batchRows[0];
  if (!firstBatchRow) {
    return { type: 'error', error: 'NO_ACTIVE_SHIFT' };
  }
  // A coach batch (spec 045) is the coach's decision: the student V2 undo
  // keeps its pre-045 reach and never removes it. Orphan rows without a
  // parent batch are legacy student writes and stay undoable.
  const parentBatch = await db
    .selectFrom('plan_shift_batches')
    .select('actor_role')
    .where('id', '=', firstBatchRow.batch_id)
    .executeTakeFirst();
  if (parentBatch?.actor_role === 'coach') {
    return { type: 'error', error: 'SHIFT_OWNED_BY_COACH' };
  }
  const today = localCalendarDate(new Date(), context.timezone);
  if (localCalendarDate(firstBatchRow.created_at, context.timezone) !== today) {
    return { type: 'error', error: 'UNDO_WINDOW_PASSED' };
  }

  const daysById = new Map(context.days.map((day) => [day.id, day]));
  const restoredToday = batchRows.flatMap((row) => {
    const day = daysById.get(row.plan_day_id);
    return day &&
      effectiveDateBeforeBatch(context.plan, day, context.shifts, row.batch_id) === today
      ? [day.id]
      : [];
  });
  if (await planDaysHaveLogs(db, restoredToday)) return { type: 'error', error: 'ALREADY_STARTED' };

  assertPlanDates(
    calendar,
    context.plan,
    calendar.days,
    calendar.shifts.filter((shift) => shift.batch_id !== firstBatchRow.batch_id),
  );
  if (context.days.length > 0) {
    await db
      .deleteFrom('plan_day_shifts')
      .where('batch_id', '=', firstBatchRow.batch_id)
      .where(
        'plan_day_id',
        'in',
        context.days.map((day) => day.id),
      )
      .execute();
  }
  await db
    .deleteFrom('plan_shift_batches')
    .where('id', '=', firstBatchRow.batch_id)
    .where('plan_id', '=', planId)
    .execute();
  return { type: 'deleted', batchId: firstBatchRow.batch_id };
}

type CoachPlanShiftError =
  | 'NO_ACTIVE_SHIFT'
  | 'PLAN_NOT_ACTIVE'
  | 'PLAN_NOT_FOUND'
  | 'SHIFT_NO_TARGET_DAYS';

async function createCoachPlanShift(
  db: Transaction<Database>,
  planId: string,
  coachId: string,
  anchorDate: string,
  offsetDays: number,
): Promise<
  | {
      type: 'shifted';
      batchId: string;
      shiftedDays: ShiftedDayResponse[];
      skippedCompletedDayIds: string[];
      totalShiftDays: number;
      traineeId: string;
    }
  | { type: 'error'; error: CoachPlanShiftError }
> {
  const calendar = await lockPlanCalendarChange(db, planId, coachId);
  if (!calendar) return { type: 'error', error: 'PLAN_NOT_FOUND' };
  const context = await lockPlanShiftContext(db, calendar.plan);
  if (context.plan.coach_id === null || !uuidEquals(context.plan.coach_id, coachId)) {
    return { type: 'error', error: 'PLAN_NOT_FOUND' };
  }
  if (context.plan.status !== 'published') {
    return { type: 'error', error: 'PLAN_NOT_ACTIVE' };
  }

  const completedDayIds = await readCompletedDayIds(
    db,
    context.days.map((day) => day.id),
  );
  const reset = resetStudentMoves(calendar.shifts, completedDayIds);
  const effectiveDays = effectivePlanDays(
    context.plan,
    context.days.filter((day) => !day.is_rest),
    calendar.shifts.filter((row) => row.kind !== 'student_week'),
  );
  const anchoredDays = effectiveDays.filter((item) => item.effectiveDate >= anchorDate);
  const candidates = anchoredDays.filter((item) => !completedDayIds.has(item.day.id));
  if (candidates.length === 0) {
    return { type: 'error', error: 'SHIFT_NO_TARGET_DAYS' };
  }

  const batchId = randomUUID();
  const shiftedDays = candidates.map((item) => ({
    day_id: item.day.id,
    shifted_to_date: addUtcDaysToDateOnly(item.effectiveDate, offsetDays),
  }));
  const nextSeq = Math.max(0, ...calendar.shifts.map((shift) => shift.seq)) + 1;
  assertPlanDates(
    calendar,
    context.plan,
    calendar.days,
    [
      ...reset.kept,
      ...shiftedDays.map((day) => ({
        id: randomUUID(),
        seq: nextSeq,
        plan_day_id: day.day_id,
        batch_id: batchId,
        shifted_to_date: day.shifted_to_date,
        created_at: new Date(),
      })),
    ],
    true,
  );
  await deleteStudentMoves(db, reset.removed);
  await db
    .insertInto('plan_shift_batches')
    .values({
      id: batchId,
      plan_id: planId,
      actor_id: coachId,
      actor_role: 'coach',
      anchor_date: anchorDate,
      offset_days: offsetDays,
    })
    .execute();
  await db
    .insertInto('plan_day_shifts')
    .values(
      shiftedDays.map((day) => ({
        plan_day_id: day.day_id,
        student_id: context.plan.trainee_id,
        batch_id: batchId,
        shifted_to_date: day.shifted_to_date,
      })),
    )
    .execute();

  const shiftedDates = new Map(shiftedDays.map((day) => [day.day_id, day.shifted_to_date]));
  const totalShiftDays = totalEffectivePlanShiftDays(
    context.plan,
    effectiveDays.map((item) => ({
      ...item,
      effectiveDate: shiftedDates.get(item.day.id) ?? item.effectiveDate,
    })),
  );
  return {
    type: 'shifted',
    batchId,
    shiftedDays,
    skippedCompletedDayIds: anchoredDays
      .filter((item) => completedDayIds.has(item.day.id))
      .map((item) => item.day.id),
    totalShiftDays,
    traineeId: context.plan.trainee_id,
  };
}

async function undoLatestCoachPlanShift(
  db: Transaction<Database>,
  planId: string,
  coachId: string,
): Promise<
  | { type: 'deleted'; batchId: string; traineeId: string }
  | { type: 'error'; error: CoachPlanShiftError }
> {
  const calendar = await lockPlanCalendarChange(db, planId, coachId);
  if (!calendar) return { type: 'error', error: 'PLAN_NOT_FOUND' };
  const context = await lockPlanShiftContext(db, calendar.plan);
  if (context.plan.coach_id === null || !uuidEquals(context.plan.coach_id, coachId)) {
    return { type: 'error', error: 'PLAN_NOT_FOUND' };
  }
  const dayIds = new Set(context.days.map((day) => day.id));
  const latestBatchRows = latestShiftBatch(
    calendar.shifts.filter((row) => dayIds.has(row.plan_day_id) && row.kind !== 'student_week'),
  );
  const latestBatch = latestBatchRows[0];
  if (latestBatch === undefined) {
    return { type: 'error', error: 'NO_ACTIVE_SHIFT' };
  }
  const completed = await readCompletedDayIds(db, [...dayIds]);
  const reset = resetStudentMoves(calendar.shifts, completed);
  assertPlanDates(
    calendar,
    context.plan,
    calendar.days,
    reset.kept.filter((shift) => shift.batch_id !== latestBatch.batch_id),
  );
  await deleteStudentMoves(db, reset.removed);
  if (context.days.length > 0) {
    await db
      .deleteFrom('plan_day_shifts')
      .where('batch_id', '=', latestBatch.batch_id)
      .where(
        'plan_day_id',
        'in',
        context.days.map((day) => day.id),
      )
      .execute();
  }
  await db
    .deleteFrom('plan_shift_batches')
    .where('id', '=', latestBatch.batch_id)
    .where('plan_id', '=', planId)
    .execute();
  return {
    type: 'deleted',
    batchId: latestBatch.batch_id,
    traineeId: context.plan.trainee_id,
  };
}

export async function createImportedHistory(
  db: Transaction<Database>,
  planRef: Pick<PlanRow, 'id'>,
  requesterTimezone = 'Asia/Shanghai',
): Promise<{ created: number; existing: number }> {
  // Re-read the full row under the lock: the caller's pre-transaction read may
  // carry a stale start_date if a concurrent PATCH committed in between, and
  // every date below must come from the locked row.
  const plan = await db
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', planRef.id)
    .forUpdate()
    .executeTakeFirstOrThrow();

  if (plan.imported_history) return { created: 0, existing: 0 };

  // Logs take exercise FK locks; completions take day FK locks. Acquire the
  // tree top-down first so a concurrent day deletion cannot invert that order.
  await lockPlanDescendants(db, plan.id);

  const rows = await db
    .selectFrom('plan_days as pd')
    .where('pd.is_rest', '=', false)
    .innerJoin('plan_exercises as pe', 'pe.plan_day_id', 'pd.id')
    .innerJoin('plan_sets as ps', 'ps.plan_exercise_id', 'pe.id')
    .select([
      'pd.id as plan_day_id',
      'pe.id as plan_exercise_id',
      'pe.exercise_id as exercise_id',
      'pd.week_number as week_number',
      'pd.day_of_week as day_of_week',
      'ps.set_number as set_number',
      'ps.target_reps as target_reps',
      'ps.intensity_mode as intensity_mode',
      'ps.target_value as target_value',
    ])
    .where('pd.plan_id', '=', plan.id)
    .orderBy('pd.week_number', 'asc')
    .orderBy('pd.day_of_week', 'asc')
    .orderBy('pe.sort_order', 'asc')
    .orderBy('ps.set_number', 'asc')
    .execute();

  const today = localCalendarDate(new Date(), requesterTimezone);
  const setsByExercise = new Map<string, ImportedHistoryCandidate[]>();
  const plannedDateByDay = new Map<string, string>();
  for (const row of rows) {
    const plannedDate = plannedDayDate(plan.start_date, row.week_number, row.day_of_week);
    if (plannedDate >= today) continue;
    plannedDateByDay.set(row.plan_day_id, plannedDate);
    const sets = setsByExercise.get(row.plan_exercise_id) ?? [];
    sets.push({ set: row, plannedDate });
    setsByExercise.set(row.plan_exercise_id, sets);
  }

  const values = [...setsByExercise.values()].flatMap((sets) =>
    sets.map(({ set, plannedDate }, setIndex) => ({
      student_id: plan.trainee_id,
      plan_exercise_id: set.plan_exercise_id,
      exercise_id: set.exercise_id,
      logged_date: plannedDate,
      set_index: setIndex,
      weight_kg:
        set.intensity_mode === 'rpe' ? '0.00' : normalizeTargetValue(set.target_value ?? '0'),
      reps: set.target_reps,
      rpe: set.intensity_mode === 'rpe' ? Number(set.target_value).toFixed(1) : null,
      completed: true,
      failed: false,
      assumed: true,
      logged_at: new Date(`${plannedDate}T12:00:00.000Z`),
    })),
  );

  if (values.length === 0) return { created: 0, existing: 0 };

  const existingRows = await db
    .selectFrom('set_logs')
    .select(['plan_exercise_id', 'set_index'])
    .where('student_id', '=', plan.trainee_id)
    .where('plan_exercise_id', 'in', [...setsByExercise.keys()])
    .execute();
  const existingKeys = new Set(
    existingRows.map((row) => `${String(row.plan_exercise_id)}:${String(row.set_index)}`),
  );
  const missingValues = values.filter(
    (value) => !existingKeys.has(`${value.plan_exercise_id}:${String(value.set_index)}`),
  );

  let created = 0;
  if (missingValues.length > 0) {
    const inserted = await db
      .insertInto('set_logs')
      .values(missingValues)
      .onConflict((oc) => oc.columns(['student_id', 'plan_exercise_id', 'set_index']).doNothing())
      .returning(['id'])
      .execute();
    created = inserted.length;
  }

  const candidateDayIds = [...plannedDateByDay.keys()];
  const assumedDays = await db
    .selectFrom('set_logs as sl')
    .innerJoin('plan_exercises as pe', 'pe.id', 'sl.plan_exercise_id')
    .select('pe.plan_day_id')
    .where('sl.student_id', '=', plan.trainee_id)
    .where('sl.assumed', '=', true)
    .where('sl.is_warmup', '=', false)
    .where('pe.plan_day_id', 'in', candidateDayIds)
    .groupBy('pe.plan_day_id')
    .execute();
  if (assumedDays.length > 0) {
    await clearDaySkips(
      db,
      assumedDays.map((day) => day.plan_day_id),
    );
    await db
      .insertInto('plan_day_completions')
      .values(
        assumedDays.map((day) => ({
          plan_day_id: day.plan_day_id,
          student_id: plan.trainee_id,
          source: 'backfill' as const,
          completed_at: new Date(`${String(plannedDateByDay.get(day.plan_day_id))}T00:00:00.000Z`),
        })),
      )
      .onConflict((oc) => oc.column('plan_day_id').doNothing())
      .execute();
  }

  return { created, existing: values.length - created };
}

async function planHistoryLocked(trx: Transaction<Database>, lockedExerciseIds: string[]) {
  return (await lockAndReadExerciseHistory(trx, lockedExerciseIds)).size > 0;
}

// All writers supplying keys hold the plan lock. Check the resulting tree,
// excluding only rows that this transaction replaces.
async function duplicateRowKey(
  trx: Transaction<Database>,
  planId: string,
  incoming: (string | undefined)[],
  replaced: string[] = [],
) {
  const keys = incoming.filter((key) => key !== undefined);
  if (!keys.length) return false;
  if (new Set(keys).size !== keys.length) return true;
  const existing = await trx
    .selectFrom('plan_exercises as pe')
    .innerJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
    .select('pe.id')
    .where('pd.plan_id', '=', planId)
    .where('pe.row_key', 'in', keys)
    .$if(replaced.length > 0, (q) => q.where('pe.id', 'not in', replaced))
    .executeTakeFirst();
  return existing !== undefined;
}

// Phase history uses the parent plan clock. Batch writes already advance it.
async function touchPlanForTempo(trx: Transaction<Database>, planId: string) {
  await trx
    .updateTable('plans')
    .set({
      updated_at: sql<Date>`greatest(clock_timestamp(), updated_at + interval '1 millisecond')`,
    })
    .where('id', '=', planId)
    .execute();
}

async function lockPlanExercise(db: Transaction<Database>, planId: string, exerciseId: string) {
  // Completion fills can update several logs in slot order, not log id order.
  // Serialize with them on the same plan before taking any descendant lock.
  const plan = await db
    .selectFrom('plans')
    .select('id')
    .where('id', '=', planId)
    .forUpdate()
    .executeTakeFirst();
  if (!plan) return undefined;

  return db
    .selectFrom('plan_exercises')
    .select(['plan_day_id', 'exercise_id', 'row_key', 'tempo', 'sort_order', 'target'])
    .where('id', '=', exerciseId)
    .forUpdate()
    .executeTakeFirst();
}

async function lockExercisesForDays(db: Transaction<Database>, dayIds: string[]) {
  if (!dayIds.length) return [];
  return db
    .selectFrom('plan_exercises')
    .select(['id', 'plan_day_id'])
    .where('plan_day_id', 'in', dayIds)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
}

async function lockPlanDayTree(
  db: Transaction<Database>,
  dayId: string,
): Promise<{ day: PlanDayRow; exerciseIds: string[] } | null> {
  const day = await db
    .selectFrom('plan_days')
    .selectAll()
    .where('id', '=', dayId)
    .forUpdate()
    .executeTakeFirst();
  if (!day) return null;

  const exercises = await lockExercisesForDays(db, [dayId]);
  return { day, exerciseIds: exercises.map((exercise) => exercise.id) };
}

/** Caller must already hold the plan lock; lock descendants before checking history or writing logs. */
async function lockPlanDescendants(db: Transaction<Database>, planId: string, dayIds?: string[]) {
  if (dayIds?.length === 0) return [];
  const days = await db
    .selectFrom('plan_days')
    .select('id')
    .where('plan_id', '=', planId)
    .$if(dayIds !== undefined, (q) => q.where('id', 'in', dayIds ?? []))
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  return lockExercisesForDays(
    db,
    days.map((day) => day.id),
  );
}

// Lock the student before the plan, as publish does. Re-read status under lock.
export async function deleteOwnedPlan(
  trx: Transaction<Database>,
  planId: string,
  coachId: string,
  req: Request,
) {
  const owner = await selectOwnedPlan(trx, planId, coachId);
  if (!owner) return { type: 'not-found' } as const;
  if (await draftAccess(trx, coachId, owner.trainee_id)) return { type: 'forbidden' } as const;
  const plan = await trx
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', planId)
    .where('coach_id', '=', coachId)
    .forUpdate()
    .executeTakeFirst();
  if (!plan) return { type: 'not-found' } as const;
  if (plan.status !== 'draft' && !plan.imported_history)
    return { type: 'tree-immutable', status: plan.status } as const;
  await checkLockedRevision(trx, req, planId, 'delete');
  const exerciseIds = (await lockPlanDescendants(trx, planId)).map((row) => row.id);
  const days = trx.selectFrom('plan_days').select('id').where('plan_id', '=', planId);
  if (
    (await planHistoryLocked(trx, exerciseIds)) ||
    (await trx
      .selectFrom('set_logs')
      .select('id')
      .where('plan_day_id', 'in', days)
      .executeTakeFirst()) ||
    (await trx
      .selectFrom('plan_day_completions')
      .select('id')
      .where('plan_day_id', 'in', days)
      .executeTakeFirst())
  ) {
    return { type: 'history-immutable' } as const;
  }
  await assertEditableReferences(trx, req, planId, exerciseIds);
  await detachCancelledLogs(trx, exerciseIds);
  await trx.deleteFrom('plans').where('id', '=', planId).execute();
  return { type: 'deleted' } as const;
}

function exerciseHistoryImmutable(exerciseIds: string[]) {
  return {
    error: 'EXERCISE_HISTORY_IMMUTABLE',
    details: { exercise_ids: exerciseIds },
  };
}

function dayHistoryImmutable(dayId: string, exerciseIds: string[]) {
  return {
    error: 'DAY_HISTORY_IMMUTABLE',
    details: { day_id: dayId, exercise_ids: exerciseIds },
  };
}

function mergedSetValidation(
  existing: PlanSetValidationShape,
  patch: Partial<PlanSetValidationShape>,
) {
  const merged = { ...existing, ...patch };
  if (merged.target_reps_max !== null && merged.target_reps_max < merged.target_reps) {
    return validationIssue(
      ['target_reps_max'],
      'target_reps_max must be greater than or equal to target_reps',
    );
  }

  const numericValue = Number(merged.target_value);
  if (merged.intensity_mode === 'rpe' && (numericValue < 1 || numericValue > 10)) {
    return validationIssue(['target_value'], 'RPE target_value must be between 1.0 and 10.0');
  }
  if (merged.intensity_mode === 'weight' && (numericValue <= 0 || numericValue >= 1000)) {
    return validationIssue(
      ['target_value'],
      'Weight target_value must be greater than 0 and less than 1000',
    );
  }

  return null;
}

export function plansRouter(deps: PlansRouterDeps): ExpressRouter {
  const router = Router();

  router.use((_req, res, next) => {
    res.vary('X-MeetPR-Targets');
    next();
  });

  // Every nested plan mutation passes through one of these public identifiers.
  // Keep ownership-based 404s; an ended relationship gets a write-only 403.
  for (const name of ['id', 'dayId', 'exerciseId', 'setId']) {
    router.param(name, (req, res, next, value: string) => {
      const user = req.user;
      if (
        user?.role !== 'coach' ||
        req.method === 'GET' ||
        req.method === 'HEAD' ||
        (req.method === 'POST' &&
          (req.path.endsWith('/publish') || req.path.endsWith('/imported-history'))) ||
        !IdParamSchema.safeParse({ id: value }).success
      ) {
        next();
        return;
      }
      void (async () => {
        const planId =
          name === 'dayId'
            ? await planIdForDay(deps.db, value, user.id)
            : name === 'exerciseId'
              ? await planIdForExercise(deps.db, value, user.id)
              : name === 'setId'
                ? await planIdForSet(deps.db, value, user.id)
                : value;
        const plan = planId ? await selectOwnedPlan(deps.db, planId, user.id) : undefined;
        if (plan && !(await hasAcceptedBond(deps.db, user.id, plan.trainee_id))) {
          res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
          return;
        }
        const routePath = (req.route as { path: string }).path;
        if (plan?.imported_history && !(routePath === '/:id' && req.method === 'DELETE')) {
          res.status(409).json({ error: 'PLAN_NOT_EDITABLE' });
          return;
        }
        if (
          plan &&
          deps.billingEnforced &&
          routePath !== '/:id/pending-revision' &&
          routePath !== '/days/:dayId/complete' &&
          !(routePath === '/:id' && req.method === 'DELETE') &&
          (plan.status === 'published' ||
            (plan.status === 'paused' &&
              req.method === 'PATCH' &&
              routePath === '/:id' &&
              (req.body as { status?: unknown } | undefined)?.status === 'published'))
        ) {
          await requirePlan(deps.db, deps.billingEnforced, user);
        }
        next();
      })().catch(next);
    });
  }

  router.put(
    '/:id/weeks/:week_number/dates',
    requireRole('coached_student'),
    studentWeekDates(deps),
  );
  router.put('/:id/training-dates', requireRole('coached_student'), studentWeekDates(deps));

  router.post(
    '/',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      await requirePlan(deps.db, deps.billingEnforced, user);
      const body = CreatePlanBodySchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const denied = await draftAccess(trx, user.id, body.data.trainee_id);
        if (denied) return { denied };
        return { plan: await insertPlan(trx, user.id, body.data) };
      });
      if (result.denied) {
        res.status(result.denied.status).json({ error: result.denied.error });
        return;
      }
      const plan = result.plan;

      deps.logger.info(
        {
          planId: plan.id,
          coachId: user.id,
          traineeId: plan.trainee_id,
          planWeeks: plan.plan_weeks,
          source: plan.source,
        },
        'plan_created',
      );

      res.status(201).json({ ...toPlan(plan), group: null });
    }),
  );

  router.put(
    '/:id/pending-revision',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      const body = PendingRevisionBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const content = JSON.stringify(normalizePlanSnapshot(body.data.content));
      if (Buffer.byteLength(content, 'utf8') > 8 * 1024 * 1024) {
        res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
        return;
      }

      const plan = await selectOwnedPlan(deps.db, params.data.id, user.id);
      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }
      if (plan.status === 'completed' || plan.status === 'paused') {
        res.status(409).json({ error: 'PLAN_NOT_EDITABLE' });
        return;
      }

      const revision = await deps.db.transaction().execute(async (trx) => {
        await lockEditableRevision(trx, req, plan.id);
        return trx
          .insertInto('plan_pending_revisions')
          .values({
            plan_id: plan.id,
            coach_id: user.id,
            version: body.data.version,
            content_hash: body.data.content_hash,
            content,
          })
          .onConflict((conflict) =>
            conflict.column('plan_id').doUpdateSet({
              coach_id: user.id,
              version: body.data.version,
              content_hash: body.data.content_hash,
              content,
              saved_at: sql<Date>`now()`,
            }),
          )
          .returning(['plan_id', 'version', 'content_hash', 'saved_at'])
          .executeTakeFirstOrThrow();
      });

      res.status(200).json({
        plan_id: revision.plan_id,
        version: revision.version,
        content_hash: revision.content_hash,
        saved_at: timestamp(revision.saved_at),
      });
    }),
  );

  router.get(
    '/:id/pending-revision',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const plan = await selectOwnedPlan(deps.db, params.data.id, user.id);
      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      const revision = await deps.db
        .selectFrom('plan_pending_revisions')
        .selectAll()
        .where('plan_id', '=', plan.id)
        .executeTakeFirst();
      if (!revision) {
        res.status(404).json({ error: 'PENDING_REVISION_NOT_FOUND' });
        return;
      }

      res.status(200).json({
        plan_id: revision.plan_id,
        version: revision.version,
        content_hash: revision.content_hash,
        content: supportsTargets(req)
          ? parsedJson(revision.content)
          : projectPlanSnapshot(parsedJson(revision.content)),
        saved_at: timestamp(revision.saved_at),
      });
    }),
  );

  router.delete(
    '/:id/pending-revision',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const plan = await selectOwnedPlan(deps.db, params.data.id, user.id);
      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      await deps.db.transaction().execute(async (trx) => {
        await lockEditableRevision(trx, req, plan.id);
        await trx.deleteFrom('plan_pending_revisions').where('plan_id', '=', plan.id).execute();
      });
      res.status(204).send();
    }),
  );

  router.get(
    '/:id',
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      let plan: PlanRow | undefined;
      let pendingRevisionSavedAt: Date | null = null;
      if (user.role === 'coach') {
        const ownedPlan = await selectOwnedPlanWithPendingRevision(
          deps.db,
          params.data.id,
          user.id,
        );
        plan = ownedPlan;
        pendingRevisionSavedAt = ownedPlan?.pending_revision_saved_at ?? null;
      } else {
        plan = await deps.db
          .selectFrom('plans')
          .selectAll()
          .where('id', '=', params.data.id)
          .where('trainee_id', '=', user.id)
          .where('status', '=', 'published')
          .executeTakeFirst();
      }

      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      const includeRestDays = user.role === 'coach' && req.query.include_rest_days === 'true';
      if (user.role !== 'coach') res.vary('X-MeetPR-Caps').vary('X-MeetPR-Locale');
      const response = await getPlanWithChildren(
        deps.db,
        plan,
        includeRestDays,
        user.role !== 'coach',
        targetsVersion(req),
        user.role === 'coached_student' && deps.studentWeekDatesEnabled === true,
        user.role === 'coach' || supportsTempo(req) ? 'structured' : (req.locale ?? 'zh-Hans'),
        user.role === 'coach' || supportsWarmup(req.get('X-MeetPR-Caps')),
      );
      res.status(200).json(
        user.role === 'coach'
          ? {
              ...response,
              imported_history: plan.imported_history,
              date_estimated: plan.date_estimated,
              group: await planGroup(deps.db, plan),
              ...(includeRestDays
                ? {
                    rest_days_enabled: deps.restDaysEnabled === true,
                    partial_plan_publication_enabled: true,
                  }
                : {}),
              pending_revision_saved_at:
                pendingRevisionSavedAt === null ? null : timestamp(pendingRevisionSavedAt),
            }
          : {
              ...response,
              actual_completion_date_enabled: true,
              ...(user.role === 'coached_student' &&
                deps.studentDaySkipEnabled &&
                plan.coach_id && { day_skip_enabled: true }),
            },
      );
    }),
  );

  router.patch(
    '/:id',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      const body = PatchPlanBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const hasCalendarMetadataMutation =
        body.data.start_date !== undefined ||
        body.data.end_date !== undefined ||
        body.data.plan_weeks !== undefined ||
        body.data.source_template_id !== undefined;

      const result = await deps.db.transaction().execute(async (trx) => {
        const calendar = await lockPlanCalendarChange(trx, params.data.id, user.id);
        if (!calendar) return { type: 'not-found' } as const;
        const existing = calendar.plan;
        const changes = withPlanEndDate(existing, body.data);
        const lockedExerciseIds = hasCalendarMetadataMutation
          ? (await lockPlanDescendants(trx, existing.id)).map((row) => row.id)
          : null;

        if (changes.status && !isAllowedPlanStatusTransition(existing.status, changes.status)) {
          return { type: 'invalid-status' } as const;
        }

        if (
          hasCalendarMetadataMutation &&
          lockedExerciseIds &&
          (changes.source_template_id !== undefined || !isPurePlanExtension(existing, changes)) &&
          (await planHistoryLocked(trx, lockedExerciseIds))
        ) {
          return { type: 'history-immutable' } as const;
        }

        const mergedStartDate = changes.start_date ?? normalizeDateOnly(existing.start_date);
        const mergedEndDate = changes.end_date ?? normalizeDateOnly(existing.end_date);
        if (mergedEndDate < mergedStartDate) return { type: 'invalid-date-order' } as const;

        if (changes.source_template_id !== undefined) {
          if (existing.source === 'template' && changes.source_template_id === null) {
            return { type: 'template-id-required' } as const;
          }
          if (existing.source !== 'template' && changes.source_template_id !== null) {
            return { type: 'template-id-must-be-null' } as const;
          }
        }

        const patch: Record<string, unknown> = { updated_at: sql<Date>`now()` };
        if (changes.name !== undefined) patch.name = changes.name;
        if (changes.start_date !== undefined) patch.start_date = changes.start_date;
        if (changes.end_date !== undefined) patch.end_date = changes.end_date;
        if (changes.plan_weeks !== undefined) patch.plan_weeks = changes.plan_weeks;
        if (changes.status !== undefined) patch.status = changes.status;
        if (changes.anchor_weekday !== undefined) patch.anchor_weekday = changes.anchor_weekday;
        // Calendar edits move D1 itself; keep its display anchor on that date,
        // including requests from older clients that omit or resend a stale anchor.
        const anchor =
          changes.anchor_weekday !== undefined ? changes.anchor_weekday : existing.anchor_weekday;
        if (changes.start_date !== undefined && anchor != null) {
          patch.anchor_weekday = isoWeekday(changes.start_date);
        }
        await validateCoachEdit(trx, calendar, {
          ...existing,
          start_date: mergedStartDate,
          end_date: mergedEndDate,
          anchor_weekday:
            changes.start_date !== undefined && anchor != null
              ? isoWeekday(changes.start_date)
              : anchor,
          status: changes.status ?? existing.status,
        });
        if (existing.status === 'paused' && changes.status === 'published') {
          patch.published_at = sql<Date>`now()`;
        }
        if (changes.source_template_id !== undefined) {
          patch.source_template_id = changes.source_template_id;
        }
        Object.assign(patch, trainingMaxWrite(changes.one_rm_kg));

        const updated = await trx
          .updateTable('plans')
          .set(patch)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        // A review snapshot older than its plan is discarded on open. Renaming
        // leaves the prescription alone, so a current snapshot stays current.
        if (Object.keys(body.data).every((key) => key === 'name')) {
          await trx
            .updateTable('plan_pending_revisions')
            .set({ saved_at: new Date(updated.updated_at.getTime() + 1) })
            .where('plan_id', '=', existing.id)
            .where('saved_at', '>=', existing.updated_at)
            .where('saved_at', '<=', updated.updated_at)
            .execute();
        }
        return { type: 'updated', plan: updated } as const;
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }
      if (result.type === 'invalid-status') {
        res
          .status(400)
          .json(validationIssue(['status'], 'Invalid plan status transition for PATCH'));
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json({ error: 'PLAN_HISTORY_IMMUTABLE' });
        return;
      }
      if (result.type === 'invalid-date-order') {
        res
          .status(400)
          .json(validationIssue(['end_date'], 'end_date must be on or after start_date'));
        return;
      }
      if (result.type === 'template-id-required') {
        res
          .status(400)
          .json(validationIssue(['source_template_id'], 'source_template_id is required'));
        return;
      }
      if (result.type === 'template-id-must-be-null') {
        res
          .status(400)
          .json(validationIssue(['source_template_id'], 'source_template_id must be null'));
        return;
      }

      res.status(200).json({
        ...toPlan(result.plan),
        group: await planGroup(deps.db, result.plan),
      });
    }),
  );

  router.delete(
    '/:id',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db
        .transaction()
        .execute((trx) => deleteOwnedPlan(trx, params.data.id, user.id, req));

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }
      if (result.type === 'forbidden') {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }
      if (result.type === 'tree-immutable') {
        res.status(409).json({ error: 'PLAN_TREE_IMMUTABLE', status: result.status });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json({ error: 'PLAN_HISTORY_IMMUTABLE' });
        return;
      }

      res.status(204).send();
    }),
  );

  router.post(
    '/:id/imported-history',
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      const body = ImportedHistoryBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const plan =
        user.role === 'coach'
          ? await selectOwnedPlan(deps.db, params.data.id, user.id)
          : await deps.db
              .selectFrom('plans')
              .selectAll()
              .where('id', '=', params.data.id)
              .where('trainee_id', '=', user.id)
              .executeTakeFirst();
      if (plan?.imported_history && user.role === 'coach') {
        res.status(409).json({ error: 'PLAN_NOT_EDITABLE' });
        return;
      }
      if (!plan || plan.imported_history) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      if (user.role === 'coach' && !(await hasAcceptedBond(deps.db, user.id, plan.trainee_id))) {
        res.status(403).json({ error: 'BIND_NOT_ACCEPTED' });
        return;
      }

      await requirePlan(deps.db, deps.billingEnforced, user);
      const requester = await deps.db
        .selectFrom('users')
        .select('timezone')
        .where('id', '=', user.id)
        .executeTakeFirst();
      if (!requester) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const result = await deps.db
        .transaction()
        .execute(async (trx) => createImportedHistory(trx, plan, requester.timezone));
      deps.logger.info(
        {
          planId: plan.id,
          studentId: plan.trainee_id,
          created: result.created,
          existing: result.existing,
        },
        'imported_history_confirmed',
      );
      res.status(200).json(toImportedHistory(plan.id, result.created, result.existing));
    }),
  );

  router.post(
    '/:id/publish',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const calendar = await lockPlanCalendarChange(trx, params.data.id, user.id);
        const plan = calendar?.plan;
        if (!plan || !uuidEquals(plan.coach_id, user.id)) {
          return { type: 'not-found' as const };
        }
        await requirePlan(trx, deps.billingEnforced, user);
        if (plan.status !== 'draft') {
          return { type: 'not-draft' as const };
        }

        if (!(await hasAcceptedBond(trx, user.id, plan.trainee_id))) {
          return { type: 'bind-not-accepted' as const, planId: plan.id };
        }

        // Evaluation hard gate (spec 005 D9): while the coach has an active
        // evaluation period with this trainee, only a 1-week adaptation plan
        // may be published. Server-side enforcement — not just hidden UI.
        const isAdaptationWeek = plan.kind === 'adaptation' && plan.plan_weeks === 1;
        if (!isAdaptationWeek) {
          const evaluating = await hasActiveEvaluation(trx, user.id, plan.trainee_id);
          if (evaluating) {
            return { type: 'evaluation-in-progress' as const, planId: plan.id };
          }
        }

        // Days must fit the declared horizon: a 1-week adaptation plan with
        // week-2+ days is a disguised full plan slipping past the evaluation
        // gate (Codex review P1).
        const overflowDay = await trx
          .selectFrom('plan_days')
          .select(['id'])
          .where('plan_id', '=', plan.id)
          .where('week_number', '>', plan.plan_weeks)
          .limit(1)
          .executeTakeFirst();
        if (overflowDay) {
          return { type: 'weeks-overflow' as const, planId: plan.id };
        }

        const allowEmptyDays = req.query.allow_empty_training_days === 'true';
        if (allowEmptyDays) await lockPlanDescendants(trx, plan.id);
        const counts = await publishCounts(trx, plan.id);
        if (isPublishIncomplete(counts, allowEmptyDays)) {
          return { type: 'incomplete' as const, planId: plan.id, counts };
        }

        if (allowEmptyDays && counts.empty_day_count > 0) {
          const marked = await trx
            .updateTable('plan_days')
            .set({ is_placeholder: true })
            .where('plan_id', '=', plan.id)
            .where('is_rest', '=', false)
            .where('id', 'not in', trx.selectFrom('plan_exercises').select('plan_day_id'))
            .where('id', 'not in', trx.selectFrom('plan_day_completions').select('plan_day_id'))
            .where(
              'id',
              'not in',
              trx.selectFrom('set_logs').select('plan_day_id').where('plan_day_id', 'is not', null),
            )
            .returning('id')
            .execute();
          const ids = new Set(marked.map((day) => day.id));
          await clearDaySkips(trx, [...ids]);
          for (const day of calendar.days) if (ids.has(day.id)) day.is_placeholder = true;
        }
        assertPlanDates(calendar, { ...plan, status: 'published' });

        const updated = await trx
          .updateTable('plans')
          .set({
            status: 'published',
            published_at: sql<Date>`now()`,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', plan.id)
          .where('status', '=', 'draft')
          .returningAll()
          .executeTakeFirst();
        if (!updated) {
          return { type: 'not-draft' as const };
        }

        await trx
          .insertInto('notification_outbox')
          .values({
            event_type: 'plan_published',
            aggregate_id: plan.id,
            recipient_id: plan.trainee_id,
            payload: JSON.stringify({ plan_id: plan.id, trainee_id: plan.trainee_id }),
          })
          .onConflict((oc) =>
            oc.columns(['event_type', 'aggregate_id', 'recipient_id']).doNothing(),
          )
          .execute();

        return { type: 'published' as const, plan: updated, counts };
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }
      if (result.type === 'not-draft') {
        res.status(409).json({ error: 'PLAN_NOT_DRAFT' });
        return;
      }
      if (result.type === 'bind-not-accepted') {
        deps.logger.warn(
          { planId: result.planId, reason: 'bind_not_accepted' },
          'plan_publish_rejected',
        );
        res.status(403).json({ error: 'BIND_NOT_ACCEPTED' });
        return;
      }
      if (result.type === 'evaluation-in-progress') {
        deps.logger.warn(
          { planId: result.planId, reason: 'evaluation_in_progress' },
          'plan_publish_rejected',
        );
        res.status(403).json({ error: 'EVALUATION_IN_PROGRESS' });
        return;
      }
      if (result.type === 'weeks-overflow') {
        deps.logger.warn(
          { planId: result.planId, reason: 'days_exceed_plan_weeks' },
          'plan_publish_rejected',
        );
        res.status(422).json({ error: 'PLAN_DAYS_EXCEED_WEEKS' });
        return;
      }

      if (result.type === 'incomplete') {
        deps.logger.warn(
          {
            planId: result.planId,
            reason: 'incomplete_tree',
            empty_day_count: result.counts.empty_day_count,
            empty_exercise_count: result.counts.empty_exercise_count,
          },
          'plan_publish_rejected',
        );
        res.status(422).json({ error: 'PLAN_PUBLISH_INCOMPLETE', ...result.counts });
        return;
      }

      deps.logger.info(
        {
          planId: result.plan.id,
          dayCount: result.counts.day_count,
          exerciseCount: result.counts.exercise_count,
          setCount: result.counts.set_count,
        },
        'plan_published',
      );

      try {
        await notifyPlanPublished(result.plan.id, result.plan.trainee_id, deps.logger);
      } catch (error: unknown) {
        deps.logger.warn({ err: error, planId: result.plan.id }, 'plan_publish_notify_failed');
      }

      res.status(200).json({
        ...toPlan(result.plan),
        group: await planGroup(deps.db, result.plan),
      });
    }),
  );

  router.post(
    '/:id/days/batch',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const plan = await selectOwnedPlan(deps.db, params.data.id, user.id);
      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      const body = BatchDaysBodySchema.safeParse(req.body);
      if (!body.success) {
        res
          .status(
            batchUsesNewIntensityShape(req.body) ||
              body.error.issues.some((issue) =>
                issue.path.some(
                  (field) =>
                    field === 'tempo' || field === 'day_warmups' || field === 'warmup_overrides',
                ),
              )
              ? 422
              : 400,
          )
          .json(validationEnvelope(body.error));
        return;
      }

      const allowEmptyDays = req.query.allow_empty_training_days === 'true';
      const includesRestDays =
        body.data.day_types !== undefined ||
        body.data.upsert_days.some((day) => day.is_rest !== undefined);
      if (includesRestDays && !deps.restDaysEnabled) {
        res.status(409).json({ error: 'REST_DAYS_DISABLED' });
        return;
      }
      if (includesRestDays && (plan.status === 'completed' || plan.status === 'paused')) {
        res.status(409).json({ error: 'PLAN_NOT_EDITABLE' });
        return;
      }

      const exerciseIds = [
        ...new Set(
          body.data.upsert_days.flatMap((day) =>
            day.exercises.map((exercise) => exercise.exercise_id),
          ),
        ),
      ];
      const hasCalendarMetadataMutation =
        body.data.plan_patch?.start_date !== undefined ||
        body.data.plan_patch?.end_date !== undefined ||
        body.data.plan_patch?.plan_weeks !== undefined;
      const warmupEdits = new Map(
        body.data.day_warmups?.map((row) => [row.day_id, row.warmup_overrides]),
      );
      const hasWarmupEdits = warmupEdits.size > 0;
      const hasTreeMutation =
        body.data.delete_day_ids.length > 0 ||
        body.data.upsert_days.length > 0 ||
        !!body.data.day_types?.length;

      const result = await deps.db.transaction().execute(async (trx) => {
        const flags = await lockVisibleMainLiftFlags(trx, exerciseIds, user.id);
        const missing = exerciseIds.filter((id) => !flags.has(id));
        if (missing.length) return { type: 'exercise-hidden', ids: missing } as const;

        const calendar = await lockPlanCalendarChange(trx, plan.id, user.id);
        if (!calendar) return { type: 'not-found' } as const;
        const owned = new Set(calendar.days.map((day) => day.id));
        if ([...warmupEdits.keys()].some((id) => !owned.has(id)))
          return { type: 'not-found' } as const;
        if (
          !(await validWarmupReferences(trx, user.id, [
            ...(body.data.day_warmups ?? []),
            ...body.data.upsert_days,
          ]))
        )
          return { type: 'invalid-warmup' } as const;
        let extended = false;
        if (deps.pushEnabled && plan.status === 'published' && body.data.upsert_days.length) {
          try {
            extended = trainingExtended(calendar.days, body.data.upsert_days);
          } catch {
            deps.logger.warn({ planId: plan.id }, 'plan_notice_classification_failed');
          }
        }
        let currentPlan = calendar.plan;
        const planPatch =
          body.data.plan_patch && withPlanEndDate(currentPlan, body.data.plan_patch);

        const wholeTree =
          hasCalendarMetadataMutation || includesRestDays || allowEmptyDays
            ? await lockPlanDescendants(trx, currentPlan.id)
            : null;
        const checkWholePlan =
          hasCalendarMetadataMutation && !isPurePlanExtension(currentPlan, planPatch ?? {});
        if (
          checkWholePlan &&
          wholeTree &&
          (await planHistoryLocked(
            trx,
            wholeTree.map((row) => row.id),
          ))
        ) {
          return { type: 'plan-history-immutable' } as const;
        }

        const expectedVersion = body.data.expected_updated_at;
        if (
          expectedVersion !== undefined &&
          Date.parse(expectedVersion) !== currentPlan.updated_at.getTime()
        ) {
          return { type: 'version-conflict', updatedAt: currentPlan.updated_at } as const;
        }
        if (expectedVersion !== undefined && body.data.upsert_days.length) {
          // Individual-day inserts on older clients do not advance plans.updated_at.
          // Reject an occupied slot unless this same transaction explicitly replaces it.
          const existingDays = await trx
            .selectFrom('plan_days')
            .select(['id', 'week_number', 'day_of_week'])
            .where('plan_id', '=', plan.id)
            .execute();
          const replaced = new Set(body.data.delete_day_ids);
          const occupied = new Set(
            existingDays
              .filter((day) => !replaced.has(day.id))
              .map((day) => [day.week_number, day.day_of_week].join(':')),
          );
          if (
            body.data.upsert_days.some((day) =>
              occupied.has([day.week_number, day.day_of_week].join(':')),
            )
          ) {
            return { type: 'version-conflict', updatedAt: currentPlan.updated_at } as const;
          }
        }
        // GET serializes to milliseconds. A successful conditional write must retire its token,
        // even if the transaction started during the same millisecond as the prior change.
        const nextUpdatedAt =
          expectedVersion === undefined && !hasWarmupEdits
            ? sql<Date>`now()`
            : sql<Date>`greatest(now(), ${new Date(currentPlan.updated_at.getTime() + 1)}::timestamptz)`;

        if (
          includesRestDays &&
          (currentPlan.status === 'completed' || currentPlan.status === 'paused')
        ) {
          return { type: 'plan-history-immutable' } as const;
        }
        const changes = body.data.day_types ?? [];
        if (
          new Set(changes.map((change) => change.day_id)).size !== changes.length ||
          changes.some((change) => body.data.delete_day_ids.includes(change.day_id))
        ) {
          return { type: 'invalid-day-types' } as const;
        }
        const placeholderSwitches = new Set<string>();
        if (
          wholeTree &&
          (includesRestDays || allowEmptyDays) &&
          currentPlan.status === 'published'
        ) {
          // Validation only needs presence of exercises and sets. Reuse the locked
          // tree instead of serializing every day and reading its history twice.
          const sets = await prescribedSets(
            trx,
            wholeTree.map((row) => row.id),
          );
          const withSets = new Set(sets.map((row) => row.plan_exercise_id));
          const populated = new Set(wholeTree.map((row) => row.plan_day_id));
          const missingSets = new Set(
            wholeTree.filter((row) => !withSets.has(row.id)).map((row) => row.plan_day_id),
          );
          const retained = calendar.days
            .filter((day) => !body.data.delete_day_ids.includes(day.id))
            .sort((a, b) => a.week_number - b.week_number || a.day_of_week - b.day_of_week)
            .map((day) => ({
              ...day,
              is_rest: changes.find((change) => change.day_id === day.id)?.is_rest ?? day.is_rest,
              hasExercises: populated.has(day.id),
              missingSets: missingSets.has(day.id),
            }));
          const incoming = body.data.upsert_days.map((day) => ({
            ...day,
            is_placeholder: false,
            hasExercises: day.exercises.length > 0,
            missingSets: day.exercises.some((exercise) => !exercise.sets.length),
          }));
          const active = [...retained, ...incoming].filter((day) => !day.is_rest);
          const incomplete = active.filter(
            (day) =>
              day.missingSets || (!allowEmptyDays && !day.hasExercises && !day.is_placeholder),
          );
          if (allowEmptyDays) {
            for (const change of changes) {
              const day = calendar.days.find((candidate) => candidate.id === change.day_id);
              if (
                !change.is_rest &&
                day &&
                !populated.has(day.id) &&
                (day.is_rest || day.is_placeholder)
              )
                placeholderSwitches.add(day.id);
            }
          }
          if (
            incomplete.length ||
            (allowEmptyDays && hasTreeMutation && !active.some((day) => day.hasExercises))
          )
            return {
              type: 'incomplete-days',
              days: incomplete.map((day) => ({
                week_number: day.week_number,
                day_of_week: day.day_of_week,
              })),
            } as const;
        }

        // Lock all affected parents before any log, and check the batch in one aggregation.
        const switching: string[] = [];
        for (const change of changes) {
          const day = calendar.days.find((row) => uuidEquals(row.id, change.day_id));
          if (!day) return { type: 'not-found' } as const;
          if (day.is_rest !== change.is_rest) switching.push(day.id);
        }
        const deleting = new Set(body.data.delete_day_ids);
        const ownedDeleteDays = calendar.days.filter((day) => deleting.has(day.id));
        const affected = new Set([...switching, ...ownedDeleteDays.map((day) => day.id)]);
        const exercises = wholeTree
          ? wholeTree.filter((row) => affected.has(row.plan_day_id))
          : await lockPlanDescendants(trx, plan.id, [...affected]);
        const frozen = checkWholePlan
          ? new Set<string>() // Non-extension calendar changes already checked every exercise above.
          : await lockAndReadExerciseHistory(
              trx,
              exercises.map((row) => row.id),
            );
        const immutable = new Set<string>();
        const replacedExerciseIds: string[] = [];
        for (const row of exercises) {
          if (frozen.has(row.id)) immutable.add(row.plan_day_id);
          if (deleting.has(row.plan_day_id)) replacedExerciseIds.push(row.id);
        }

        // Keep the separate completion and student-added checks for switches,
        // same-slot rebuilds and clients with rest or placeholder days.
        const replacementSlots = new Set(
          body.data.upsert_days.map((day) => [day.week_number, day.day_of_week].join(':')),
        );
        const checkDays = [
          ...switching,
          ...ownedDeleteDays
            .filter(
              (day) =>
                includesRestDays ||
                allowEmptyDays ||
                replacementSlots.has([day.week_number, day.day_of_week].join(':')),
            )
            .map((day) => day.id),
        ];
        if (checkDays.length) {
          const completed = await trx
            .selectFrom('plan_day_completions')
            .select('plan_day_id')
            .where('plan_day_id', 'in', checkDays)
            .execute();
          const added = await trx
            .selectFrom('set_logs')
            .select('plan_day_id')
            .where('plan_day_id', 'in', checkDays)
            .execute();
          for (const row of [...completed, ...added]) {
            if (row.plan_day_id) immutable.add(row.plan_day_id);
          }
        }
        const blockedSwitch = switching.find((id) => immutable.has(id));
        if (blockedSwitch)
          return { type: 'day-history-immutable', dayIds: [blockedSwitch] } as const;
        if (immutable.size) {
          return { type: 'day-history-immutable', dayIds: [...immutable].sort() } as const;
        }

        const incoming = body.data.upsert_days.flatMap((day) => day.exercises);
        if (replacedExerciseIds.length && incoming.some((row) => row.tempo === undefined)) {
          const previous = await trx
            .selectFrom('plan_exercises')
            .select(['row_key', 'exercise_id', 'tempo'])
            .where('id', 'in', replacedExerciseIds)
            .where('tempo', 'is not', null)
            .execute();
          if (!restoreOmittedTempos(previous, incoming)) return { type: 'tempo-conflict' } as const;
        }
        await assertEditableReferences(trx, req, plan.id, replacedExerciseIds);
        await assertEditableTargets(trx, req, replacedExerciseIds);
        const keys = incoming.map((row) => row.row_key);
        if (await duplicateRowKey(trx, plan.id, keys, replacedExerciseIds))
          return { type: 'duplicate-key' } as const;

        // Filling a retained placeholder keeps its row, so the calendar identity and any
        // shift stay attached. Clients express the fill as delete + upsert of the same slot.
        const refills = new Map<(typeof body.data.upsert_days)[number], string>();
        if (allowEmptyDays && body.data.delete_day_ids.length) {
          const placeholders = calendar.days.filter(
            (day) => day.is_placeholder && body.data.delete_day_ids.includes(day.id),
          );
          for (const upsert of body.data.upsert_days) {
            if (upsert.is_rest || !upsert.exercises.length) continue;
            const index = placeholders.findIndex(
              (day) =>
                day.week_number === upsert.week_number && day.day_of_week === upsert.day_of_week,
            );
            const [slot] = index < 0 ? [] : placeholders.splice(index, 1);
            if (slot) refills.set(upsert, slot.id);
          }
        }
        const refilledIds = new Set(refills.values());
        const deleteDayIds = body.data.delete_day_ids.filter((id) => !refilledIds.has(id));

        const deletedIds = new Set(deleteDayIds);
        // Keep the old calendar identity during validation. The replacement
        // gets a new physical id below, after all checks have passed.
        const dateSources = new Map<(typeof body.data.upsert_days)[number], string>();
        const replacedTraining = calendar.days.filter(
          (day) => deletedIds.has(day.id) && !day.is_rest && !day.is_placeholder,
        );
        const trainingUpserts = body.data.upsert_days.filter(
          (day) =>
            !refills.has(day) &&
            !day.is_rest &&
            !(allowEmptyDays && currentPlan.status === 'published' && !day.exercises.length),
        );
        const shiftedIds = new Set(calendar.shifts.map((row) => row.plan_day_id));
        const shiftedDays = replacedTraining.filter((day) => shiftedIds.has(day.id));
        for (const upsert of trainingUpserts) {
          const index = shiftedDays.findIndex(
            (day) =>
              day.week_number === upsert.week_number && day.day_of_week === upsert.day_of_week,
          );
          if (index < 0) continue;
          const [source] = shiftedDays.splice(index, 1);
          if (source && !upsert.reset_date) dateSources.set(upsert, source.id);
        }

        // A weekday may have multiple sessions. Reserve exact matches first,
        // then pair reordered sessions independently of shifts and reset_date.
        const warmupSources = new Map<BatchDay, string>();
        for (const exact of [true, false]) {
          for (const upsert of trainingUpserts) {
            if (warmupSources.has(upsert)) continue;
            const index = replacedTraining.findIndex(
              (day) =>
                day.week_number === upsert.week_number &&
                day.day_of_week === upsert.day_of_week &&
                (!exact || day.sort_order === upsert.sort_order),
            );
            if (index < 0) continue;
            const [source] = replacedTraining.splice(index, 1);
            if (source) warmupSources.set(upsert, source.id);
          }
        }
        const dayTypes = new Map(
          (body.data.day_types ?? []).map((day) => [day.day_id, day.is_rest]),
        );
        const proposedDays = [
          ...calendar.days
            .filter((day) => !deletedIds.has(day.id))
            .map((day) => ({
              ...day,
              is_rest: dayTypes.get(day.id) ?? day.is_rest,
              is_placeholder:
                !refilledIds.has(day.id) &&
                (dayTypes.has(day.id) ? placeholderSwitches.has(day.id) : day.is_placeholder),
            })),
          ...body.data.upsert_days
            .filter((day) => !refills.has(day))
            .map((day) => ({
              id: dateSources.get(day) ?? randomUUID(),
              plan_id: plan.id,
              is_rest: day.is_rest ?? false,
              is_placeholder:
                allowEmptyDays &&
                currentPlan.status === 'published' &&
                !day.is_rest &&
                !day.exercises.length,
              week_number: day.week_number,
              day_of_week: day.day_of_week,
              sort_order: day.sort_order,
            })),
        ];
        // Keep the warmup pairing, but only accept a reordered skip if both
        // calendars have one session, including refills and day-type changes.
        const skipSources = new Map<BatchDay, string>();
        for (const [upsert, sourceId] of warmupSources) {
          const inSlot = (day: (typeof proposedDays)[number]) =>
            day.week_number === upsert.week_number &&
            day.day_of_week === upsert.day_of_week &&
            !day.is_rest &&
            !day.is_placeholder;
          const before = calendar.days.filter(inSlot);
          const exact = before.some(
            (day) => day.id === sourceId && day.sort_order === upsert.sort_order,
          );
          if (exact || (before.length === 1 && proposedDays.filter(inSlot).length === 1))
            skipSources.set(upsert, sourceId);
        }
        if (planPatch) {
          const mergedStartDate = normalizeDateOnly(planPatch.start_date ?? currentPlan.start_date);
          const mergedEndDate = normalizeDateOnly(planPatch.end_date ?? currentPlan.end_date);
          if (mergedEndDate < mergedStartDate) {
            return { type: 'invalid-date-order' } as const;
          }
        }
        await validateCoachEdit(
          trx,
          calendar,
          {
            ...currentPlan,
            anchor_weekday:
              planPatch?.start_date !== undefined && currentPlan.anchor_weekday != null
                ? isoWeekday(planPatch.start_date)
                : currentPlan.anchor_weekday,
            start_date: planPatch?.start_date ?? currentPlan.start_date,
            end_date: planPatch?.end_date ?? currentPlan.end_date,
          },
          proposedDays,
          body.data.upsert_days.some((day) => day.reset_date),
        );

        if (planPatch) {
          const patch: Record<string, unknown> = { updated_at: nextUpdatedAt };
          if (planPatch.name !== undefined) patch.name = planPatch.name;
          if (planPatch.start_date !== undefined) {
            patch.start_date = planPatch.start_date;
            if (currentPlan.anchor_weekday != null) {
              patch.anchor_weekday = isoWeekday(planPatch.start_date);
            }
          }
          if (planPatch.end_date !== undefined) {
            patch.end_date = planPatch.end_date;
          }
          if (planPatch.plan_weeks !== undefined) {
            patch.plan_weeks = planPatch.plan_weeks;
          }
          currentPlan = await trx
            .updateTable('plans')
            .set(patch)
            .where('id', '=', plan.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }

        await clearDaySkips(trx, [...new Set([...switching, ...placeholderSwitches])]);
        for (const change of body.data.day_types ?? []) {
          await trx
            .updateTable('plan_days')
            .set({
              is_rest: change.is_rest,
              is_placeholder: placeholderSwitches.has(change.day_id),
            })
            .where('id', '=', change.day_id)
            .where('plan_id', '=', plan.id)
            .execute();
        }

        const { exercisesCreated, setsCreated } = await writeBatchDays(
          trx,
          currentPlan,
          body.data.upsert_days,
          flags,
          warmupEdits,
          {
            refills,
            dateSources,
            warmupSources,
            skipSources,
            allowEmptyDays,
            legacyTargets: !supportsTargets(req),
          },
        );

        // 0034 changed the FK to RESTRICT. Detach before the day cascade.
        await detachCancelledLogs(trx, replacedExerciseIds);
        const deletedDays =
          deleteDayIds.length === 0
            ? []
            : await trx
                .deleteFrom('plan_days')
                .where('plan_id', '=', plan.id)
                .where('id', 'in', deleteDayIds)
                .returning('id')
                .execute();

        await applyWarmupOverrides(trx, warmupEdits);
        if ((hasTreeMutation || hasWarmupEdits) && !planPatch) {
          currentPlan = await trx
            .updateTable('plans')
            .set({ updated_at: nextUpdatedAt })
            .where('id', '=', plan.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }

        return {
          type: 'batched',
          extended,
          plan: currentPlan,
          daysDeleted: deletedDays.length,
          daysUpserted: body.data.upsert_days.length,
          exercisesCreated,
          setsCreated,
        } as const;
      });

      if (result.type === 'invalid-warmup') {
        res.status(422).json({ error: 'VALIDATION_ERROR' });
        return;
      }
      if (result.type === 'tempo-conflict') {
        res.status(409).json({ error: 'PLAN_TEMPO_REQUIRES_UPDATE' });
        return;
      }
      if (result.type === 'duplicate-key') {
        res.status(422).json(validationIssue(['row_key'], 'Duplicate row_key in plan'));
        return;
      }
      if (result.type === 'exercise-hidden') {
        res.status(400).json({
          error: 'EXERCISE_NOT_FOUND_OR_HIDDEN',
          details: { exercise_ids: result.ids },
        });
        return;
      }
      if (result.type === 'version-conflict') {
        res.status(409).json({
          error: 'PLAN_VERSION_CONFLICT',
          current_updated_at: result.updatedAt.toISOString(),
        });
        return;
      }
      if (result.type === 'invalid-day-types') {
        res.status(400).json({ error: 'INVALID_DAY_TYPES' });
        return;
      }
      if (result.type === 'incomplete-days') {
        res.status(422).json({ error: 'PLAN_PUBLISH_INCOMPLETE', details: { days: result.days } });
        return;
      }
      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }
      if (result.type === 'plan-history-immutable') {
        res.status(409).json({ error: 'PLAN_HISTORY_IMMUTABLE' });
        return;
      }
      if (result.type === 'day-history-immutable') {
        res.status(409).json({
          error: 'DAY_HISTORY_IMMUTABLE',
          details: { day_ids: result.dayIds },
        });
        return;
      }
      if (result.type === 'invalid-date-order') {
        res
          .status(400)
          .json(validationIssue(['end_date'], 'end_date must be on or after start_date'));
        return;
      }

      deps.logger.info(
        {
          planId: plan.id,
          daysDeleted: result.daysDeleted,
          daysUpserted: result.daysUpserted,
          exercisesCreated: result.exercisesCreated,
          setsCreated: result.setsCreated,
        },
        'plan_days_batched',
      );
      if (deps.pushEnabled && plan.status === 'published' && hasTreeMutation) {
        await tryEnqueuePushOutbox(deps.db, deps.logger, 'plan_updated', async () => ({
          aggregateId: randomUUID(),
          recipientId: plan.trainee_id,
          payload: {
            ...(await pushDisplayNameFields(deps.db, user.id, 'coach_name')),
            student_id: plan.trainee_id,
            plan_id: plan.id,
            ...(result.extended && { training_extended: true }),
          },
        }));
      }
      res.status(200).json({
        ...(await getPlanWithChildren(
          deps.db,
          result.plan,
          includesRestDays || req.query.include_rest_days === 'true',
          false,
          targetsVersion(req),
          false,
          'structured',
          true,
        )),
        ...(includesRestDays || req.query.include_rest_days === 'true'
          ? {
              rest_days_enabled: deps.restDaysEnabled === true,
              partial_plan_publication_enabled: true,
            }
          : {}),
      });
    }),
  );

  router.post(
    '/:id/days',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = IdParamSchema.safeParse(req.params);
      const body = CreatePlanDayBodySchema.safeParse(req.body);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const plan = await selectOwnedPlan(deps.db, params.data.id, user.id);
      if (!plan) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      const day = await deps.db.transaction().execute(async (trx) => {
        const calendar = await lockPlanCalendarChange(trx, plan.id, user.id);
        if (!calendar) return null;
        const proposed = {
          id: randomUUID(),
          plan_id: plan.id,
          is_rest: false,
          is_placeholder: false,
          ...body.data,
        };
        assertPlanDates(calendar, calendar.plan, [...calendar.days, proposed]);
        return trx
          .insertInto('plan_days')
          .values(proposed)
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      if (!day) {
        res.status(404).json({ error: 'PLAN_NOT_FOUND' });
        return;
      }

      deps.logger.info(
        { planId: plan.id, action: 'day', op: 'create', resourceId: day.id },
        'plan_tree_mutated',
      );
      res.status(201).json(toPlanDay(day));
    }),
  );

  router.patch(
    '/days/:dayId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = DayIdParamSchema.safeParse(req.params);
      const body = PatchPlanDayBodySchema.safeParse(req.body);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForDay(trx, params.data.dayId, user.id);
        if (!planId) return { type: 'not-found' } as const;

        const calendar = await lockPlanCalendarChange(trx, planId, user.id);
        if (!calendar) return { type: 'not-found' } as const;
        const locked = await lockPlanDayTree(trx, params.data.dayId);
        if (!locked) return { type: 'not-found' } as const;
        const loggedExerciseIds = [...(await lockAndReadExerciseHistory(trx, locked.exerciseIds))];
        if (loggedExerciseIds.length > 0) {
          return { type: 'history-immutable', exerciseIds: loggedExerciseIds } as const;
        }

        const proposedDays = calendar.days.map((day) =>
          day.id !== params.data.dayId
            ? day
            : {
                ...day,
                week_number: body.data.week_number ?? day.week_number,
                day_of_week: body.data.day_of_week ?? day.day_of_week,
                sort_order: body.data.sort_order ?? day.sort_order,
              },
        );
        await validateCoachEdit(trx, calendar, calendar.plan, proposedDays);
        const day = await trx
          .updateTable('plan_days')
          .set(body.data)
          .where('id', '=', params.data.dayId)
          .returningAll()
          .executeTakeFirstOrThrow();
        return { type: 'updated', planId, day } as const;
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_DAY_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(dayHistoryImmutable(params.data.dayId, result.exerciseIds));
        return;
      }

      deps.logger.info(
        { planId: result.planId, action: 'day', op: 'update', resourceId: result.day.id },
        'plan_tree_mutated',
      );
      const skips = await daySkips(deps.db, [result.day.id]);
      res.status(200).json({ ...toPlanDay(result.day), skip: skips.get(result.day.id) ?? null });
    }),
  );

  router.delete(
    '/days/:dayId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = DayIdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForDay(trx, params.data.dayId, user.id);
        if (!planId) return { type: 'not-found' } as const;
        const calendar = await lockPlanCalendarChange(trx, planId, user.id);
        if (!calendar) return { type: 'not-found' } as const;

        const locked = await lockPlanDayTree(trx, params.data.dayId);
        if (!locked) return { type: 'not-found' } as const;
        const loggedExerciseIds = [...(await lockAndReadExerciseHistory(trx, locked.exerciseIds))];
        if (loggedExerciseIds.length > 0) {
          return { type: 'history-immutable', exerciseIds: loggedExerciseIds } as const;
        }

        await assertEditableReferences(trx, req, planId, locked.exerciseIds);
        await assertEditableTargets(trx, req, locked.exerciseIds);
        await deleteStudentMoves(
          trx,
          calendar.shifts.filter(
            (row) => row.kind === 'student_week' && row.plan_day_id === locked.day.id,
          ),
        );
        await detachCancelledLogs(trx, locked.exerciseIds);
        await trx.deleteFrom('plan_days').where('id', '=', params.data.dayId).execute();
        return { type: 'deleted', planId } as const;
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_DAY_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(dayHistoryImmutable(params.data.dayId, result.exerciseIds));
        return;
      }

      deps.logger.info(
        { planId: result.planId, action: 'day', op: 'delete', resourceId: params.data.dayId },
        'plan_tree_mutated',
      );
      res.status(204).send();
    }),
  );

  router.post(
    '/days/:dayId/warmup/complete',
    requireRole('coached_student'),
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = DayIdParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const result = await deps.db.transaction().execute(async (trx) => {
        const context = await lockCompletionContext(trx, params.data.dayId, user.id);
        if (context.type === 'error') return context;
        return completeWarmup(trx, context.plan.coach_id, context.day);
      });
      if (!result) res.status(409).json({ error: 'WARMUP_NOT_AVAILABLE' });
      else if ('error' in result)
        res.status(result.error === 'NOT_PLAN_STUDENT' ? 403 : 409).json({ error: result.error });
      else res.json(result);
    }),
  );

  router.post(
    '/days/:dayId/complete',
    requireRole('coached_student'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = DayIdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const body = CompletePlanDayBodySchema.safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }
      const result = await deps.db
        .transaction()
        .execute((trx) =>
          manuallyCompletePlanDay(
            trx,
            params.data.dayId,
            user.id,
            body.data.actual_completion_date,
            body.data.fill,
            body.data.fill_remaining,
            supportsWarmup(req.get('X-MeetPR-Caps')),
          ),
        );
      if (result.type === 'error') {
        const status =
          result.error === 'NOT_PLAN_STUDENT'
            ? 403
            : result.error === 'FUTURE_COMPLETION_DATE' || result.error === 'INVALID_FILL_SLOT'
              ? 400
              : 409;
        res.status(status).json({ error: result.error });
        return;
      }

      res.status(200).json(toPlanDayCompletion(result.completion));
    }),
  );

  router.delete(
    '/days/:dayId/complete',
    requireRole('coached_student'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = DayIdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db
        .transaction()
        .execute((trx) => undoPlanDayCompletion(trx, params.data.dayId, user.id, new Date()));
      if (result.type === 'error') {
        const status =
          result.error === 'NOT_PLAN_STUDENT'
            ? 403
            : result.error === 'NO_COMPLETION_TO_UNDO'
              ? 404
              : 409;
        res.status(status).json({ error: result.error });
        return;
      }

      res.status(204).send();
    }),
  );

  router.post(
    '/:id/shift',
    requireRole('coach', 'coached_student'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = IdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      if (user.role === 'coach') {
        const body = CoachPlanShiftBodySchema.safeParse(req.body);
        if (!body.success) {
          res.status(400).json(validationEnvelope(body.error));
          return;
        }
        if (!deps.coachPlanShiftEnabled) {
          res.status(409).json({ error: 'COACH_PLAN_SHIFT_DISABLED' });
          return;
        }
        const ownedPlan = await selectOwnedPlan(deps.db, params.data.id, user.id);
        if (!ownedPlan) {
          res.status(404).json({ error: 'PLAN_NOT_FOUND' });
          return;
        }
        const result = await deps.db
          .transaction()
          .execute((trx) =>
            createCoachPlanShift(
              trx,
              params.data.id,
              user.id,
              body.data.anchor_date,
              body.data.offset_days,
            ),
          );
        if (deps.pushEnabled && result.type === 'shifted') {
          await tryEnqueuePushOutbox(deps.db, deps.logger, 'plan_shifted', async () => ({
            aggregateId: result.batchId,
            recipientId: result.traineeId,
            payload: {
              ...(await pushDisplayNameFields(deps.db, user.id, 'coach_name')),
              student_id: result.traineeId,
              plan_id: params.data.id,
              anchor_date: body.data.anchor_date,
              offset_days: body.data.offset_days,
            },
          }));
        }
        if (result.type === 'error') {
          res.status(result.error === 'PLAN_NOT_FOUND' ? 404 : 409).json({ error: result.error });
          return;
        }

        deps.logger.info(
          {
            planId: params.data.id,
            coachId: user.id,
            studentId: result.traineeId,
            batchId: result.batchId,
            anchorDate: body.data.anchor_date,
            offsetDays: body.data.offset_days,
            shiftedDayCount: result.shiftedDays.length,
          },
          'plan_shifted_by_coach',
        );
        res.status(201).json({
          batch_id: result.batchId,
          anchor_date: body.data.anchor_date,
          offset_days: body.data.offset_days,
          shifted_days: result.shiftedDays,
          skipped_completed_day_ids: result.skippedCompletedDayIds,
          total_shift_days: result.totalShiftDays,
        });
        return;
      }

      const result = await deps.db
        .transaction()
        .execute((trx) => createWholePlanShift(trx, params.data.id, user.id));
      if (result.type === 'error') {
        res.status(result.error === 'NOT_PLAN_STUDENT' ? 403 : 409).json({ error: result.error });
        return;
      }

      deps.logger.info(
        {
          planId: params.data.id,
          studentId: user.id,
          batchId: result.batchId,
          shiftedDayCount: result.shiftedDays.length,
          totalOffsetDays: result.totalOffsetDays,
        },
        'whole_plan_shifted',
      );
      if (deps.pushEnabled) {
        await tryEnqueuePushOutbox(deps.db, deps.logger, 'plan_shift', async () => ({
          aggregateId: result.batchId,
          recipientId: result.coachId,
          payload: {
            ...(await pushDisplayNameFields(deps.db, user.id, 'student_name')),
            shift_days: result.totalOffsetDays,
            student_id: user.id,
            plan_id: params.data.id,
          },
        }));
      }
      res.status(201).json({
        batch_id: result.batchId,
        shifted_days: result.shiftedDays,
        total_offset_days: result.totalOffsetDays,
      });
    }),
  );

  router.delete(
    '/:id/shift',
    requireRole('coach', 'coached_student'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = IdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      if (user.role === 'coach') {
        if (!deps.coachPlanShiftEnabled) {
          res.status(409).json({ error: 'COACH_PLAN_SHIFT_DISABLED' });
          return;
        }
        if (!(await selectOwnedPlan(deps.db, params.data.id, user.id))) {
          res.status(404).json({ error: 'PLAN_NOT_FOUND' });
          return;
        }
        const result = await deps.db
          .transaction()
          .execute((trx) => undoLatestCoachPlanShift(trx, params.data.id, user.id));
        if (result.type === 'error') {
          res.status(result.error === 'PLAN_NOT_FOUND' ? 404 : 409).json({ error: result.error });
          return;
        }

        deps.logger.info(
          {
            planId: params.data.id,
            coachId: user.id,
            studentId: result.traineeId,
            batchId: result.batchId,
          },
          'plan_shift_undone_by_coach',
        );
        if (deps.pushEnabled) {
          await tryEnqueuePushOutbox(deps.db, deps.logger, 'plan_shift_undone', async () => ({
            aggregateId: result.batchId,
            recipientId: result.traineeId,
            payload: {
              ...(await pushDisplayNameFields(deps.db, user.id, 'coach_name')),
              student_id: result.traineeId,
              plan_id: params.data.id,
            },
          }));
        }
        res.status(204).send();
        return;
      }

      const result = await deps.db
        .transaction()
        .execute((trx) => undoLatestWholePlanShift(trx, params.data.id, user.id));
      if (result.type === 'error') {
        res.status(result.error === 'NOT_PLAN_STUDENT' ? 403 : 409).json({ error: result.error });
        return;
      }

      deps.logger.info(
        { planId: params.data.id, studentId: user.id, batchId: result.batchId },
        'whole_plan_shift_deleted',
      );
      res.status(204).send();
    }),
  );

  router.post(
    '/days/:dayId/exercises',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = DayIdParamSchema.safeParse(req.params);
      const body = CreatePlanExerciseBodySchema.safeParse(req.body);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(exerciseValidationStatus(body.error)).json(validationEnvelope(body.error));
        return;
      }

      const planId = await planIdForDay(deps.db, params.data.dayId, user.id);
      if (!planId) {
        res.status(404).json({ error: 'PLAN_DAY_NOT_FOUND' });
        return;
      }

      const planExercise = await deps.db.transaction().execute(async (trx) => {
        const id = body.data.exercise_id;
        const flags = await lockVisibleMainLiftFlags(trx, [id], user.id);
        const isMainLift = flags.get(id);
        if (isMainLift === undefined) return null;
        await trx
          .selectFrom('plans')
          .select('id')
          .where('id', '=', planId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (body.data.row_key && (await duplicateRowKey(trx, planId, [body.data.row_key])))
          return 'duplicate-key' as const;
        await clearDaySkips(trx, [params.data.dayId], true);
        if (body.data.tempo) await touchPlanForTempo(trx, planId);
        return trx
          .insertInto('plan_exercises')
          .values({
            plan_day_id: params.data.dayId,
            ...(body.data.tempo && { tempo: JSON.stringify(body.data.tempo) }),
            ...(body.data.row_key && { row_key: body.data.row_key }),
            exercise_id: id,
            is_main_lift: isMainLift,
            sort_order: body.data.sort_order,
            notes: body.data.notes ?? null,
            target: body.data.target ?? null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      if (planExercise === 'duplicate-key') {
        res.status(422).json(validationIssue(['row_key'], 'Duplicate row_key in plan'));
        return;
      }
      if (!planExercise) {
        res.status(400).json({ error: 'EXERCISE_NOT_FOUND_OR_HIDDEN' });
        return;
      }

      deps.logger.info(
        { planId, action: 'exercise', op: 'create', resourceId: planExercise.id },
        'plan_tree_mutated',
      );
      res.status(201).json(toPlanExercise(planExercise, [], false, targetsVersion(req)));
    }),
  );

  router.patch(
    '/exercises/:exerciseId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = ExerciseIdParamSchema.safeParse(req.params);
      const body = PatchPlanExerciseBodySchema.safeParse(req.body);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(exerciseValidationStatus(body.error)).json(validationEnvelope(body.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForExercise(trx, params.data.exerciseId, user.id);
        if (!planId) return { type: 'not-found' } as const;
        const replacement = body.data.exercise_id;
        const replacementFlags = replacement
          ? await lockVisibleMainLiftFlags(trx, [replacement], user.id)
          : undefined;
        const current = await lockPlanExercise(trx, planId, params.data.exerciseId);
        if (!current) return { type: 'not-found' } as const;
        if (await planExerciseHasLogs(trx, params.data.exerciseId)) {
          return { type: 'history-immutable' } as const;
        }

        await assertEditableReferences(trx, req, planId, [params.data.exerciseId]);
        const id = replacement ?? current.exercise_id;
        const flags = replacementFlags ?? (await mainLiftFlags(trx, [id]));
        const isMainLift = flags.get(id);
        if (isMainLift === undefined) return { type: 'exercise-hidden' } as const;
        const patch: Updateable<PlanExercisesTable> = { is_main_lift: isMainLift };
        if (replacement !== undefined) patch.exercise_id = replacement;
        if (body.data.sort_order !== undefined) patch.sort_order = body.data.sort_order;
        if (body.data.notes !== undefined) patch.notes = body.data.notes;
        const switched =
          replacement !== undefined && replacement !== current.exercise_id.toLowerCase();
        const tempo = switched ? (body.data.tempo ?? null) : body.data.tempo;
        if (tempo !== undefined) patch.tempo = tempo === null ? null : JSON.stringify(tempo);
        if (body.data.target !== undefined) patch.target = body.data.target;

        const planExercise = await trx
          .updateTable('plan_exercises')
          .set(patch)
          .where('id', '=', params.data.exerciseId)
          .returningAll()
          .executeTakeFirstOrThrow();
        const tempoChanged = !isDeepStrictEqual(current.tempo, planExercise.tempo);
        if (tempoChanged) await touchPlanForTempo(trx, planId);
        if (
          switched ||
          current.sort_order !== planExercise.sort_order ||
          current.target !== planExercise.target ||
          tempoChanged
        )
          await clearDaySkips(trx, [current.plan_day_id], true);
        if (switched) await detachCancelledLogs(trx, [params.data.exerciseId]);
        return { type: 'updated', planId, planExercise } as const;
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_EXERCISE_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(exerciseHistoryImmutable([params.data.exerciseId]));
        return;
      }
      if (result.type === 'exercise-hidden') {
        res.status(400).json({ error: 'EXERCISE_NOT_FOUND_OR_HIDDEN' });
        return;
      }

      deps.logger.info(
        {
          planId: result.planId,
          action: 'exercise',
          op: 'update',
          resourceId: result.planExercise.id,
        },
        'plan_tree_mutated',
      );
      res.status(200).json(toPlanExercise(result.planExercise, [], false, targetsVersion(req)));
    }),
  );

  router.delete(
    '/exercises/:exerciseId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = ExerciseIdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForExercise(trx, params.data.exerciseId, user.id);
        if (!planId) return { type: 'not-found' } as const;
        const current = await lockPlanExercise(trx, planId, params.data.exerciseId);
        if (!current) return { type: 'not-found' } as const;
        if (current.tempo && !supportsTempo(req)) return { type: 'tempo-conflict' } as const;
        if (await planExerciseHasLogs(trx, params.data.exerciseId)) {
          return { type: 'history-immutable' } as const;
        }

        await assertEditableReferences(trx, req, planId, [params.data.exerciseId]);
        await assertEditableTargets(trx, req, [params.data.exerciseId]);
        await detachCancelledLogs(trx, [params.data.exerciseId]);
        await clearDaySkips(trx, [current.plan_day_id], true);
        await trx.deleteFrom('plan_exercises').where('id', '=', params.data.exerciseId).execute();
        return { type: 'deleted', planId } as const;
      });

      if (result.type === 'tempo-conflict') {
        res.status(409).json({ error: 'PLAN_TEMPO_REQUIRES_UPDATE' });
        return;
      }
      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_EXERCISE_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(exerciseHistoryImmutable([params.data.exerciseId]));
        return;
      }

      deps.logger.info(
        {
          planId: result.planId,
          action: 'exercise',
          op: 'delete',
          resourceId: params.data.exerciseId,
        },
        'plan_tree_mutated',
      );
      res.status(204).send();
    }),
  );

  router.post(
    '/exercises/:exerciseId/sets',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = ExerciseIdParamSchema.safeParse(req.params);
      const usesNewIntensity = usesNewIntensityShape(req.body);
      const body = CreatePlanSetBodySchema.safeParse(req.body);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(usesNewIntensity ? 422 : 400).json(validationEnvelope(body.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForExercise(trx, params.data.exerciseId, user.id);
        if (!planId) return { type: 'not-found' } as const;
        const exercise = await lockPlanExercise(trx, planId, params.data.exerciseId);
        if (!exercise) {
          return { type: 'not-found' } as const;
        }
        if (await planExerciseHasLogs(trx, params.data.exerciseId)) {
          return { type: 'history-immutable' } as const;
        }

        await assertEditableReferences(trx, req, planId, [params.data.exerciseId]);
        if (referencesSelf(exercise.row_key, body.data)) return { type: 'self-reference' } as const;
        const set = await trx
          .insertInto('plan_sets')
          .values({
            plan_exercise_id: params.data.exerciseId,
            set_number: body.data.set_number,
            target_reps: body.data.target_reps,
            target_reps_max: body.data.target_reps_max ?? null,
            ...setIntensityWrite(body.data),
            set_type: body.data.set_type,
            rest_seconds: body.data.rest_seconds ?? null,
            coach_note: body.data.coach_note ?? null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        if (!supportsTargets(req))
          await normalizeLegacyBodyweightExercise(trx, params.data.exerciseId, [body.data]);
        const saved = await trx
          .selectFrom('plan_sets')
          .selectAll()
          .where('id', '=', set.id)
          .executeTakeFirstOrThrow();
        await detachCancelledLogs(trx, [params.data.exerciseId]);
        await clearDaySkips(trx, [exercise.plan_day_id], true);
        return { type: 'created', planId, set: saved } as const;
      });

      if (result.type === 'self-reference') {
        res.status(422).json(validationIssue(['ref_set_number'], 'A set cannot reference itself'));
        return;
      }
      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_EXERCISE_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(exerciseHistoryImmutable([params.data.exerciseId]));
        return;
      }

      deps.logger.info(
        { planId: result.planId, action: 'set', op: 'create', resourceId: result.set.id },
        'plan_tree_mutated',
      );
      res.status(201).json(toPlanSet(result.set, targetsVersion(req)));
    }),
  );

  router.patch(
    '/sets/:setId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = SetIdParamSchema.safeParse(req.params);
      const usesNewIntensity = usesNewIntensityShape(req.body);
      const body = PatchPlanSetBodySchema.safeParse(req.body);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!body.success) {
        res.status(usesNewIntensity ? 422 : 400).json(validationEnvelope(body.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForSet(trx, params.data.setId, user.id);
        if (!planId) return { type: 'not-found' } as const;

        const parent = await trx
          .selectFrom('plan_sets')
          .select('plan_exercise_id')
          .where('id', '=', params.data.setId)
          .executeTakeFirst();
        const exercise = parent && (await lockPlanExercise(trx, planId, parent.plan_exercise_id));
        if (!parent || !exercise) {
          return { type: 'not-found' } as const;
        }
        // Merge against the latest committed values after acquiring the parent lock.
        const existing = await trx
          .selectFrom('plan_sets')
          .selectAll()
          .where('id', '=', params.data.setId)
          .where('plan_exercise_id', '=', parent.plan_exercise_id)
          .executeTakeFirst();
        if (!existing) return { type: 'not-found' } as const;
        if (await planExerciseHasLogs(trx, existing.plan_exercise_id)) {
          return {
            type: 'history-immutable',
            exerciseId: existing.plan_exercise_id,
          } as const;
        }

        await assertEditableReferences(trx, req, planId, [existing.plan_exercise_id]);
        const patch: Updateable<PlanSetsTable> = {};
        if (body.data.set_number !== undefined) patch.set_number = body.data.set_number;
        if (body.data.target_reps !== undefined) patch.target_reps = body.data.target_reps;
        if (body.data.target_reps_max !== undefined) {
          patch.target_reps_max = body.data.target_reps_max;
        }
        const note = body.data.coach_note;
        const hasDrop = existing.top_set_drop_kg != null || body.data.top_set_drop_kg != null;
        const coachNote = CoachNoteSchema.safeParse(
          note != null && hasDrop ? stripDropHint(note) : note,
          { path: ['coach_note'] },
        );
        if (!coachNote.success) {
          return { type: 'validation', validation: validationEnvelope(coachNote.error) } as const;
        }
        if (coachNote.data !== undefined) patch.coach_note = coachNote.data;
        const legacyPatch = legacyIntensityPatch(existing, {
          ...body.data,
          coach_note: coachNote.data,
        });
        if (legacyPatch !== null) {
          Object.assign(patch, legacyPatch);
        } else if (usesNewIntensityShape(body.data)) {
          const intensity = mergedIntensityState(existing, body.data, supportsTargets(req));
          const issues = validateIntensityState(intensity);
          if (issues.length > 0) {
            return {
              type: 'validation',
              validation: { error: 'VALIDATION_ERROR', issues },
            } as const;
          }
          Object.assign(patch, intensityWrite(intensity));
        } else {
          if (body.data.intensity_mode !== undefined) {
            patch.intensity_mode = body.data.intensity_mode;
          }
          if (body.data.target_value !== undefined) {
            patch.target_value = normalizeTargetValue(body.data.target_value);
          }
        }
        if (body.data.set_type !== undefined) patch.set_type = body.data.set_type;
        if (body.data.rest_seconds !== undefined) patch.rest_seconds = body.data.rest_seconds;
        // Preserve 056's explicit legacy mode exit for its pre-existing
        // single-value bodyweight rows. A projected save keeps the canonical row.
        const oldModeExit =
          legacyPatch !== null &&
          existing.load_mode === 'bodyweight' &&
          existing.rpe_low === null &&
          existing.pct_anchor === null;
        if (
          !oldModeExit &&
          (usesNewIntensityShape(patch) ||
            patch.intensity_mode !== undefined ||
            patch.target_value !== undefined)
        ) {
          await assertEditableTargets(trx, req, [existing.plan_exercise_id]);
        }
        if (referencesSelf(exercise.row_key, { ...existing, ...patch }))
          return { type: 'self-reference' } as const;
        const validation = mergedSetValidation(existing, patch);
        if (validation) return { type: 'validation', validation } as const;

        const set = await trx
          .updateTable('plan_sets')
          .set(patch)
          .where('id', '=', params.data.setId)
          .returningAll()
          .executeTakeFirstOrThrow();
        // A metadata edit cannot opt a formal RPE set into legacy normalization.
        if (
          !supportsTargets(req) &&
          (existing.load_mode === null ||
            body.data.target_rpe !== undefined ||
            body.data.target_value !== undefined)
        ) {
          await normalizeLegacyBodyweightExercise(trx, existing.plan_exercise_id, [body.data]);
        }
        const saved = await trx
          .selectFrom('plan_sets')
          .selectAll()
          .where('id', '=', set.id)
          .executeTakeFirstOrThrow();
        if (!isDeepStrictEqual({ ...existing, coach_note: saved.coach_note }, saved)) {
          await clearDaySkips(trx, [exercise.plan_day_id], true);
          await detachCancelledLogs(trx, [existing.plan_exercise_id]);
        }
        return { type: 'updated', planId, set: saved } as const;
      });

      if (result.type === 'self-reference') {
        res.status(422).json(validationIssue(['ref_set_number'], 'A set cannot reference itself'));
        return;
      }
      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_SET_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(exerciseHistoryImmutable([result.exerciseId]));
        return;
      }
      if (result.type === 'validation') {
        res.status(usesNewIntensity ? 422 : 400).json(result.validation);
        return;
      }

      deps.logger.info(
        { planId: result.planId, action: 'set', op: 'update', resourceId: result.set.id },
        'plan_tree_mutated',
      );
      res.status(200).json(toPlanSet(result.set, targetsVersion(req)));
    }),
  );

  router.delete(
    '/sets/:setId',
    requireRole('coach'),
    route(async (req, res) => {
      const user = ensureUser(req);
      const params = SetIdParamSchema.safeParse(req.params);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }

      const result = await deps.db.transaction().execute(async (trx) => {
        const planId = await planIdForSet(trx, params.data.setId, user.id);
        if (!planId) return { type: 'not-found' } as const;

        const set = await trx
          .selectFrom('plan_sets')
          .select('plan_exercise_id')
          .where('id', '=', params.data.setId)
          .executeTakeFirst();
        if (!set) return { type: 'not-found' } as const;
        const exercise = await lockPlanExercise(trx, planId, set.plan_exercise_id);
        if (!exercise) {
          return { type: 'not-found' } as const;
        }
        if (await planExerciseHasLogs(trx, set.plan_exercise_id)) {
          return { type: 'history-immutable', exerciseId: set.plan_exercise_id } as const;
        }

        await assertEditableReferences(trx, req, planId, [set.plan_exercise_id]);
        await assertEditableTargets(trx, req, [set.plan_exercise_id]);
        await clearDaySkips(trx, [exercise.plan_day_id], true);
        await trx.deleteFrom('plan_sets').where('id', '=', params.data.setId).execute();
        await detachCancelledLogs(trx, [set.plan_exercise_id]);
        return { type: 'deleted', planId } as const;
      });

      if (result.type === 'not-found') {
        res.status(404).json({ error: 'PLAN_SET_NOT_FOUND' });
        return;
      }
      if (result.type === 'history-immutable') {
        res.status(409).json(exerciseHistoryImmutable([result.exerciseId]));
        return;
      }

      deps.logger.info(
        { planId: result.planId, action: 'set', op: 'delete', resourceId: params.data.setId },
        'plan_tree_mutated',
      );
      res.status(204).send();
    }),
  );

  router.use(targetsErrorHandler);
  router.use(planDatesErrorHandler);
  return router;
}

export function studentPlansRouter(deps: PlansRouterDeps): ExpressRouter {
  const router = Router();

  router.get(
    '/:studentId/plan-handoff',
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = StudentPlansParamSchema.safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const studentId = params.data.studentId;
      if (user.role !== 'coach' && !uuidEquals(studentId, user.id)) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }
      const result = await deps.db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          let coachId: string | undefined;
          if (user.role === 'coach') {
            if (!(await hasAcceptedBond(trx, user.id, studentId))) return null;
            coachId = user.id;
          } else {
            coachId = (await resolveCanonicalAcceptedBond(trx, studentId))?.coach_id;
          }
          if (!coachId) return { current_plan_id: null, plans: [] };
          const plans = await trx
            .selectFrom('plans')
            .selectAll()
            .where('trainee_id', '=', studentId)
            .where('coach_id', '=', coachId)
            .where('status', '=', 'published')
            .execute();
          const facts = (await readHandoffPlans(trx, plans)).sort(handoffOrder);
          const id = currentPlanId(facts);
          const current = facts.find((plan) => plan.id === id);
          const groups = user.role === 'coach' ? await planGroups(trx, plans) : null;
          const byId = new Map(plans.map((plan) => [plan.id, plan]));
          return {
            current_plan_id: id,
            plans: facts.map((plan) => {
              const row = byId.get(plan.id);
              if (!row) throw new Error('Missing handoff plan');
              return {
                ...toPlan({
                  ...row,
                  start_date: plan.start_date,
                  end_date: normalizeDateOnly(row.end_date),
                }),
                ...(groups && { group: groups.get(plan.id) ?? null }),
                ...trainingProgress(plan),
                handoff_status: handoffStatus(plan, current),
              };
            }),
          };
        });
      if (result === null) {
        res.status(403).json({ error: 'BIND_NOT_ACCEPTED' });
        return;
      }
      res.status(200).json(result);
    }),
  );

  router.get(
    '/:studentId/plans',
    route(async (req, res) => {
      const user = ensureUser(req);
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const params = StudentPlansParamSchema.safeParse(req.params);
      const query = StudentPlansQuerySchema.safeParse(req.query);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      if (!query.success) {
        res.status(400).json(validationEnvelope(query.error));
        return;
      }

      if (user.role === 'coach') {
        let dbQuery = deps.db
          .selectFrom('plans')
          .leftJoin('plan_pending_revisions', 'plan_pending_revisions.plan_id', 'plans.id')
          .selectAll('plans')
          .select('plan_pending_revisions.saved_at as pending_revision_saved_at')
          .where('plans.trainee_id', '=', params.data.studentId)
          .where('plans.coach_id', '=', user.id)
          .orderBy('plans.created_at', 'desc');
        if (query.data.status && query.data.status.length > 0) {
          dbQuery = dbQuery.where('plans.status', 'in', query.data.status);
        }

        const plans = await dbQuery.execute();
        const groups = await planGroups(deps.db, plans);
        const { summaries: shiftSummaries } = await planShiftSummaries(deps.db, plans);
        res.status(200).json({
          plans: plans.map(({ pending_revision_saved_at: savedAt, ...plan }) => ({
            ...toPlan(plan),
            imported_history: plan.imported_history,
            date_estimated: plan.date_estimated,
            group: groups.get(plan.id) ?? null,
            ...(shiftSummaries.get(plan.id) ?? toPlanShiftSummary(plan, [], [], [])),
            pending_revision_saved_at: savedAt === null ? null : timestamp(savedAt),
          })),
        });
        return;
      }

      if (!uuidEquals(params.data.studentId, user.id)) {
        res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
        return;
      }

      const plans = await deps.db
        .selectFrom('plans')
        .selectAll()
        .where('trainee_id', '=', params.data.studentId)
        .where('status', '=', 'published')
        .orderBy('created_at', 'desc')
        .execute();
      const { summaries: shiftSummaries } = await planShiftSummaries(deps.db, plans, false, true);
      const facts = query.data.include_all ? [] : await readHandoffPlans(deps.db, plans);
      const factsById = new Map(facts.map((plan) => [plan.id, plan]));
      const groups = new Map<string | null, typeof facts>();
      for (const plan of plans) {
        const fact = factsById.get(plan.id);
        if (!fact) continue;
        const group = groups.get(plan.coach_id) ?? [];
        group.push(fact);
        groups.set(plan.coach_id, group);
      }
      const currentByCoach = new Map(
        [...groups].map(([coachId, group]) => {
          const id = currentPlanId(group);
          return [coachId, group.find((plan) => plan.id === id)] as const;
        }),
      );
      const visibleIds = new Set(
        [...groups].flatMap(([coachId, group]) =>
          group
            .filter((plan) => visibleToLegacyStudent(plan, currentByCoach.get(coachId)))
            .map((plan) => plan.id),
        ),
      );
      const visiblePlans = query.data.include_all
        ? plans
        : plans.filter((plan) => visibleIds.has(plan.id));
      res.status(200).json({
        plans: visiblePlans.map((plan) => ({
          ...toPlan(plan),
          ...(shiftSummaries.get(plan.id) ?? toPlanShiftSummary(plan, [], [], [])),
        })),
      });
    }),
  );

  return router;
}
