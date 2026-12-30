import type { toSkip } from '../../handlers/day-skips';
import type { WarmupContent, WarmupOverrides } from '../../domain/warmups';
import { formatTempo } from './tempo';
import {
  bodyweightCoachNote,
  intensityState,
  stripDropHint,
  validateIntensityValues,
} from './intensity';
import { catalogName } from '../../i18n/copy';
import type { PreferredLocale } from '../../i18n/locale';
import type { Selectable } from 'kysely';

import type {
  ExercisesTable,
  PlanDayCompletionsTable,
  PlanDayCompletionSource,
  PlanDayShiftsTable,
  PlanDaysTable,
  PlanExercisesTable,
  PlanShiftBatchesTable,
  PlansTable,
  PlanSetsTable,
} from '../../db/types';
import { latestShiftBatch, totalPlanShiftDays } from '../../domain/plan-calendar';
import { normalizeDateOnly, utcDate, utcDateOnly } from '../../utils/date';

type TimestampValue = Date | string;

function timestamp(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : value;
}

function nullableTimestamp(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return timestamp(value);
}

function nullableDecimal(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  return Number(value).toFixed(2);
}

function nullableOneDecimal(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  return Number(value).toFixed(1);
}

export type PlanRow = Selectable<PlansTable>;
export type PlanDayRow = Selectable<PlanDaysTable>;
export type PlanDayCompletionRow = Selectable<PlanDayCompletionsTable>;
export type PlanDayShiftRow = Omit<Selectable<PlanDayShiftsTable>, 'seq'> & { seq: number };
export type PlanShiftBatchRow = Selectable<PlanShiftBatchesTable>;
export type PlanExerciseRow = Selectable<PlanExercisesTable>;
export type PlanSetRow = Selectable<PlanSetsTable>;
export type ExerciseRow = Selectable<ExercisesTable>;

export interface PlanResponse {
  id: string;
  coach_id: string | null;
  trainee_id: string;
  name: string;
  start_date: string;
  end_date: string;
  plan_weeks: number;
  source: PlanRow['source'];
  source_template_id: string | null;
  status: PlanRow['status'];
  kind: PlanRow['kind'];
  block_type: PlanRow['block_type'];
  mesocycle_phase: PlanRow['mesocycle_phase'];
  training_max: string | null;
  tm_set_at: string | null;
  published_at: string | null;
  anchor_weekday: number | null;
  created_at: string;
  updated_at: string;
}

export interface StudentReference {
  actualKg?: string | null;
  label?: string;
}

export interface PlanSetResponse {
  ref_actual_kg?: string | null;
  ref_row_key?: string | null;
  ref_set_number?: number | null;
  pct_lift?: PlanSetRow['pct_lift'];
  filled_by?: 'hold' | 'silent' | null;
  id: string;
  plan_exercise_id: string;
  set_number: number;
  target_reps: number;
  target_reps_max: number | null;
  intensity_mode: NonNullable<PlanSetRow['intensity_mode']>;
  target_value: string;
  load_mode: PlanSetRow['load_mode'];
  pct_anchor: PlanSetRow['pct_anchor'];
  top_set_drop_kg: string | null;
  target_pct: string | null;
  target_rpe: string | null;
  rir_target: number | null;
  rpe_low: string | null;
  rpe_high: string | null;
  weight_low: string | null;
  weight_high: string | null;
  target_weight: string | null;
  set_type: PlanSetRow['set_type'];
  rest_seconds: number | null;
  coach_note: string | null;
  created_at: string;
}

export interface PlanExerciseResponse {
  tempo?: PlanExerciseRow['tempo'];
  tempo_label?: string | null;
  tempo_text?: string | null;
  row_key?: string;
  id: string;
  plan_day_id: string;
  exercise_id: string;
  is_main_lift: boolean;
  sort_order: number;
  notes: string | null;
  target: string | null;
  has_logs: boolean;
  sets: PlanSetResponse[];
}

export interface PlanDayResponse {
  skip: ReturnType<typeof toSkip> | null;
  warmup?: { keys: string[]; done_at: string | null } | null;
  warmup_overrides?: WarmupOverrides | null;
  warmup_frozen?: boolean;
  /** Present only on the owning coach's opt-in editor projection. */
  is_rest?: boolean;
  is_placeholder?: boolean;
  id: string;
  plan_id: string;
  day_of_week: number;
  week_number: number;
  sort_order: number;
  shifted_to_date: string | null;
  completed_at: string | null;
  actual_completion_date: string | null;
  completion_source: PlanDayCompletionSource | null;
  exercises: PlanExerciseResponse[];
}

export interface PlanDayCompletionResponse {
  id: string;
  plan_day_id: string;
  student_id: string;
  source: PlanDayCompletionSource;
  completed_at: string;
  actual_completion_date: string | null;
}

export interface PlanShiftSummaryResponse {
  total_shift_days: number;
  latest_shift: {
    batch_id: string;
    actor_role: PlanShiftBatchRow['actor_role'];
    anchor_date: string;
    offset_days: number;
    created_at: string;
  } | null;
  latest_shift_created_at: string | null;
}

export interface PlanWithChildrenResponse extends PlanResponse, PlanShiftSummaryResponse {
  warmup_contents?: Record<string, WarmupContent>;
  days: (PlanDayResponse & { coach_date: string | null })[];
  week_date_options?: { week_number: number; dates: string[] }[];
  date_window?: { from: string; to: string | null };
}

export interface ImportedHistoryResponse {
  plan_id: string;
  created_set_logs: number;
  existing_set_logs: number;
  assumed: true;
}

export interface ExerciseResponse {
  canonical_exercise_id: string | null;
  adopted: boolean;
  id: string;
  name: string;
  name_en: string | null;
  exercise_type: ExerciseRow['exercise_type'];
  main_lift_family: ExerciseRow['main_lift_family'];
  is_competition_lift: boolean;
  competition_stance: ExerciseRow['competition_stance'];
  muscle_groups: ExerciseRow['muscle_groups'];
  equipment: ExerciseRow['equipment'];
  movement_pattern: ExerciseRow['movement_pattern'];
  created_by_coach_id: string | null;
  created_at: string;
}

export function toPlan(row: PlanRow): PlanResponse {
  return {
    id: row.id,
    coach_id: row.coach_id,
    trainee_id: row.trainee_id,
    name: row.name,
    start_date: row.start_date,
    end_date: row.end_date,
    plan_weeks: row.plan_weeks,
    source: row.source,
    source_template_id: row.source_template_id,
    status: row.status,
    kind: row.kind,
    block_type: row.block_type ?? null,
    mesocycle_phase: row.mesocycle_phase ?? null,
    training_max: nullableDecimal(row.training_max),
    tm_set_at: nullableTimestamp(row.tm_set_at),
    published_at: nullableTimestamp(row.published_at),
    anchor_weekday: row.anchor_weekday ?? null,
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
}

export function toPlanDay(
  row: PlanDayRow,
  exercises: PlanExerciseResponse[] = [],
  shiftedToDate: string | Date | null = null,
  completedAt: Date | string | null = null,
  completionSource: PlanDayCompletionSource | null = null,
  actualCompletionDate: string | null = null,
): PlanDayResponse {
  return {
    skip: null,
    id: row.id,
    plan_id: row.plan_id,
    day_of_week: row.day_of_week,
    week_number: row.week_number,
    sort_order: row.sort_order,
    shifted_to_date: shiftedToDate === null ? null : normalizeDateOnly(shiftedToDate),
    completed_at: nullableTimestamp(completedAt),
    completion_source: completionSource,
    actual_completion_date:
      actualCompletionDate === null ? null : normalizeDateOnly(actualCompletionDate),
    exercises,
  };
}

export function toPlanDayCompletion(row: PlanDayCompletionRow): PlanDayCompletionResponse {
  return {
    id: row.id,
    plan_day_id: row.plan_day_id,
    student_id: row.student_id,
    source: row.source,
    completed_at: timestamp(row.completed_at),
    actual_completion_date:
      row.actual_completion_date === null ? null : normalizeDateOnly(row.actual_completion_date),
  };
}

export function toPlanShiftSummary(
  plan: Pick<PlanRow, 'start_date'>,
  days: Pick<PlanDayRow, 'id' | 'week_number' | 'day_of_week'>[],
  shifts: Pick<
    PlanDayShiftRow,
    'id' | 'seq' | 'plan_day_id' | 'batch_id' | 'shifted_to_date' | 'created_at'
  >[],
  batches: Pick<
    PlanShiftBatchRow,
    'id' | 'actor_role' | 'anchor_date' | 'offset_days' | 'created_at'
  >[],
): PlanShiftSummaryResponse {
  const totalShiftDays = totalPlanShiftDays(plan, days, shifts);
  const latestRows = latestShiftBatch(shifts);
  const latestBatchId = latestRows[0]?.batch_id;
  const metadata = batches.find((batch) => batch.id === latestBatchId);
  const earliestShiftedDate = latestRows.reduce<string | null>((earliest, row) => {
    const shiftedDate = normalizeDateOnly(row.shifted_to_date);
    return earliest === null || shiftedDate < earliest ? shiftedDate : earliest;
  }, null);
  const syntheticAnchor = earliestShiftedDate === null ? null : utcDate(earliestShiftedDate);
  syntheticAnchor?.setUTCDate(syntheticAnchor.getUTCDate() - 1);
  const syntheticCreatedAt = latestRows.reduce<Date | null>(
    (earliest, row) => (earliest === null || row.created_at < earliest ? row.created_at : earliest),
    null,
  );
  const latestShift =
    latestBatchId === undefined || syntheticAnchor === null || syntheticCreatedAt === null
      ? null
      : {
          batch_id: latestBatchId,
          actor_role: metadata?.actor_role ?? ('coached_student' as const),
          anchor_date:
            metadata === undefined
              ? utcDateOnly(syntheticAnchor)
              : normalizeDateOnly(metadata.anchor_date),
          offset_days: metadata?.offset_days ?? 1,
          created_at: timestamp(metadata?.created_at ?? syntheticCreatedAt),
        };
  return {
    total_shift_days: totalShiftDays,
    latest_shift: latestShift,
    latest_shift_created_at: latestShift?.created_at ?? null,
  };
}

export function toPlanExercise(
  row: PlanExerciseRow,
  sets: PlanSetResponse[] = [],
  hasLogs = false,
  version = 1,
  tempoView: 'structured' | PreferredLocale = 'structured',
): PlanExerciseResponse {
  const structured = tempoView === 'structured';
  const formatted = row.tempo && formatTempo(row.tempo, structured ? undefined : tempoView);
  const hint = !structured && formatted?.legacy_hint;
  return {
    ...(structured && {
      tempo: row.tempo ?? null,
      tempo_label: formatted?.tempo_label ?? null,
      tempo_text: formatted?.tempo_text ?? null,
    }),
    ...(version >= 3 ? { row_key: row.row_key } : {}),
    id: row.id,
    plan_day_id: row.plan_day_id,
    exercise_id: row.exercise_id,
    is_main_lift: row.is_main_lift,
    sort_order: row.sort_order,
    notes: hint ? (row.notes ? hint + '\n' + row.notes : hint) : row.notes,
    target: row.target ?? null,
    has_logs: hasLogs,
    sets,
  };
}

function projectBodyweight<T extends { load_mode?: unknown; coach_note?: unknown }>(set: T) {
  // Shipped enums need bodyweight as null; free_weight stays explicit behind the minimum-version web gate.
  if (set.load_mode !== 'bodyweight') return set;
  return {
    ...set,
    load_mode: null,
    pct_anchor: null,
    target_pct: null,
    target_rpe: null,
    rir_target: null,
    rpe_low: null,
    rpe_high: null,
    weight_low: null,
    weight_high: null,
    target_weight: null,
    intensity_mode: 'rpe' as const,
    target_value: '10.00',
    coach_note: bodyweightCoachNote(typeof set.coach_note === 'string' ? set.coach_note : null),
  };
}

function dropCoachNote(drop: string | number, note: string | null) {
  const hint = `顶组 -${String(Number(drop))} kg`;
  const original = note && stripDropHint(note);
  return original ? `${original}\n${hint}` : hint;
}

// Revisions also carry opaque editor metadata. Only sets in a prescription array
// have the drop protocol, and unfinished inputs must survive an autosave.
function snapshotSet(set: Record<string, unknown>, writing: boolean) {
  const drop = set.top_set_drop_kg;
  if (set.load_mode === 'free_weight' && (typeof drop === 'string' || typeof drop === 'number')) {
    if (validateIntensityValues(intensityState({ top_set_drop_kg: drop })).length) return set;
    const note = typeof set.coach_note === 'string' ? set.coach_note : null;
    if (writing) return note == null ? set : { ...set, coach_note: stripDropHint(note) };
    return {
      ...set,
      top_set_drop_kg: nullableOneDecimal(drop),
      intensity_mode: 'rpe',
      target_value: '10.00',
      coach_note: dropCoachNote(drop, note),
    };
  }
  if (writing) return set;
  if ('set_number' in set && 'target_reps' in set && drop === undefined) set.top_set_drop_kg = null;
  return projectBodyweight(set);
}

function mapSnapshot(value: unknown, writing: boolean, isSet = false): unknown {
  if (Array.isArray(value)) return value.map((child) => mapSnapshot(child, writing, isSet));
  if (value === null || typeof value !== 'object') return value;
  const mapped = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      mapSnapshot(child, writing, key === 'sets' && Array.isArray(child)),
    ]),
  );
  if (isSet) return snapshotSet(mapped, writing);
  return writing ? mapped : projectBodyweight(mapped);
}

export function projectPlanSnapshot(value: unknown): unknown {
  return mapSnapshot(value, false);
}

export function normalizePlanSnapshot(value: unknown): unknown {
  return mapSnapshot(value, true);
}

function legacyIntensityHint(set: PlanSetResponse): string | null {
  if (set.load_mode !== 'bodyweight' && set.load_mode !== 'weight_range') return null;
  // Do not guess an intensity for malformed historical records.
  if (
    [set.target_rpe, set.target_pct, set.rir_target, set.rpe_low].filter((value) => value !== null)
      .length !== 1
  )
    return null;
  if (set.target_rpe !== null) return `RPE ${String(Number(set.target_rpe))}`;
  if (set.rir_target !== null) return `RIR ${String(set.rir_target)}`;
  if (set.target_pct !== null) {
    const anchor =
      set.pct_anchor === 'top_set' ? '顶组' : set.pct_anchor === 'e1rm' ? 'e1RM' : '1RM';
    return `${String(Number(set.target_pct))}%${anchor}`;
  }
  return set.rpe_low !== null && set.rpe_high !== null
    ? `RPE ${String(Number(set.rpe_low))}–${String(Number(set.rpe_high))}`
    : null;
}

function legacyReference(
  set: PlanSetResponse,
  label: string | undefined,
  percentage: string | null,
): PlanSetResponse {
  const drop = set.top_set_drop_kg;
  const amount =
    drop !== null
      ? `-${String(Number(drop))} kg`
      : percentage !== null
        ? `${String(Number(percentage))}%`
        : '';
  const hint =
    label && amount ? [label, amount].join(drop === null ? ' × ' : ' ') : (label ?? amount);
  if (hint) set.coach_note = [set.coach_note, hint].filter(Boolean).join('\n');
  if (
    set.pct_anchor === 'top_set' &&
    set.target_weight === null &&
    set.load_mode !== 'bodyweight' &&
    set.load_mode !== 'weight_range'
  ) {
    return {
      ...set,
      load_mode: 'free_weight',
      pct_anchor: null,
      target_pct: null,
      intensity_mode: 'rpe',
      target_value: '10.00',
    };
  }
  return set;
}

export function toPlanSet(
  row: PlanSetRow,
  version = 1,
  studentView = false,
  reference?: StudentReference,
): PlanSetResponse {
  const noLoad = row.load_mode === 'bodyweight' || row.load_mode === 'free_weight';
  const intensityMode = noLoad ? 'rpe' : row.intensity_mode;
  const targetValue = noLoad ? '10.00' : row.target_value;
  // Migration 0080 still requires both old fields for all other load modes.
  if (intensityMode === null || targetValue === null) {
    throw new Error('legacy plan set is missing its intensity target');
  }
  const set: PlanSetResponse = {
    ...(version >= 3
      ? {
          ...(studentView ? { ref_actual_kg: nullableDecimal(reference?.actualKg) } : {}),
          ref_row_key: row.ref_row_key,
          ref_set_number: row.ref_set_number,
          pct_lift: row.pct_lift,
        }
      : {}),
    id: row.id,
    plan_exercise_id: row.plan_exercise_id,
    set_number: row.set_number,
    target_reps: row.target_reps,
    target_reps_max: row.target_reps_max,
    intensity_mode: intensityMode,
    target_value: targetValue,
    load_mode: row.load_mode,
    pct_anchor: row.pct_anchor,
    top_set_drop_kg: nullableOneDecimal(row.top_set_drop_kg),
    target_pct: nullableOneDecimal(row.target_pct),
    target_rpe: nullableOneDecimal(row.target_rpe),
    rir_target: row.rir_target,
    rpe_low: nullableOneDecimal(row.rpe_low),
    rpe_high: nullableOneDecimal(row.rpe_high),
    weight_low: nullableDecimal(row.weight_low),
    weight_high: nullableDecimal(row.weight_high),
    target_weight: nullableDecimal(
      row.target_weight ??
        (row.load_mode === null && row.intensity_mode === 'weight' ? row.target_value : null),
    ),
    set_type: row.set_type,
    rest_seconds: row.rest_seconds,
    coach_note:
      row.top_set_drop_kg == null || row.ref_row_key != null
        ? row.coach_note
        : dropCoachNote(row.top_set_drop_kg, row.coach_note),
    created_at: timestamp(row.created_at),
  };
  if (studentView && version < 3 && row.ref_row_key != null)
    return legacyReference(
      version >= 2 ? set : projectBodyweight(set),
      reference?.label,
      row.target_pct,
    );
  if (version >= 2) return set;
  const projected = projectBodyweight(set);
  const hint = studentView && legacyIntensityHint(set);
  return hint
    ? { ...projected, coach_note: [projected.coach_note, hint].filter(Boolean).join(' · ') }
    : projected;
}

export function toImportedHistory(
  planId: string,
  createdSetLogs: number,
  existingSetLogs: number,
): ImportedHistoryResponse {
  return {
    plan_id: planId,
    created_set_logs: createdSetLogs,
    existing_set_logs: existingSetLogs,
    assumed: true,
  };
}

export function toExercise(
  row: Pick<ExerciseRow, Exclude<keyof ExerciseResponse, 'adopted'>>,
  locale?: PreferredLocale,
): ExerciseResponse {
  return {
    canonical_exercise_id: row.canonical_exercise_id ?? null,
    adopted: row.canonical_exercise_id != null,
    id: row.id,
    name: catalogName(row.name, row.created_by_coach_id, locale),
    name_en: row.name_en,
    exercise_type: row.exercise_type,
    main_lift_family: row.main_lift_family,
    is_competition_lift: row.is_competition_lift,
    competition_stance: row.competition_stance ?? null,
    muscle_groups: row.muscle_groups,
    equipment: row.equipment,
    movement_pattern: row.movement_pattern,
    created_by_coach_id: row.created_by_coach_id,
    created_at: timestamp(row.created_at),
  };
}
