import { SetResultFields } from '../set-result-fields';
import { z } from 'zod';

import {
  API_PLAN_SOURCES,
  INTENSITY_MODES,
  LOAD_MODES,
  LIFT_FAMILIES,
  PCT_ANCHORS,
  PATCHABLE_PLAN_STATUSES,
  PLAN_KINDS,
  SET_TYPES,
} from '../../db/types';
import { isIsoCalendarDate, utcDate, utcDateOnly } from '../../utils/date';
import {
  intensityState,
  parseDropHint,
  referencesSelf,
  stripDropHint,
  usesLegacyIntensityShape,
  usesNewIntensityShape,
  validateIntensityState,
  validateIntensityValues,
} from './intensity';

const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');
export const CalendarDateSchema = DateSchema.refine(
  isIsoCalendarDate,
  'Date must be a valid calendar date',
);
const UuidSchema = z.string().uuid();
const RowKeySchema = UuidSchema.transform((id) => id.toLowerCase());
export const NameSchema = z.string().trim().min(1).max(120);
// Relaxed from {1, 4} to any 1..52 weeks for imported multi-week plans (spec 043
// §G). The DB CHECK (migration 0020) and SMALLINT column mirror this range.
const PlanWeeksSchema = z.number().int().min(1).max(52);
const OneRmKgSchema = z.number().positive().max(999.99);
const SourceTemplateIdSchema = z.string().uuid().nullable().optional();
const SortOrderSchema = z.number().int().min(0);
const DayOfWeekSchema = z.number().int().min(1).max(7);
const WeekNumberSchema = z.number().int().min(1).max(52);
const PositiveRepsSchema = z.number().int().min(1).max(50);

const TargetValueSchema = z
  .union([z.string(), z.number()])
  .transform((value) => (typeof value === 'number' ? String(value) : value))
  .pipe(z.string().regex(/^\d+(\.\d{1,2})?$/, 'target_value must have at most 2 decimals'));

export const CompletePlanDayBodySchema = z.object({
  actual_completion_date: CalendarDateSchema.optional(),
  fill: z
    .array(z.object({ plan_exercise_id: z.string().uuid(), ...SetResultFields }).strict())
    .optional(),
  fill_remaining: z.boolean().optional(),
});

export const IdParamSchema = z.object({
  id: UuidSchema,
});

export const CoachPlanShiftBodySchema = z
  .object({
    anchor_date: CalendarDateSchema,
    offset_days: z.number().int().min(1).max(30),
  })
  .strict();

export const PendingRevisionBodySchema = z
  .object({
    version: z.number().int().min(1),
    content_hash: z.string().min(1).max(64),
    content: z.record(z.unknown()),
  })
  .strict();

export const DayIdParamSchema = z.object({
  dayId: UuidSchema,
});

export const ExerciseIdParamSchema = z.object({
  exerciseId: UuidSchema,
});

export const SetIdParamSchema = z.object({
  setId: UuidSchema,
});

export const StudentPlansParamSchema = z.object({
  studentId: UuidSchema,
});

function validateDateOrder(
  data: { start_date?: string | undefined; end_date?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (data.start_date && data.end_date && data.end_date < data.start_date) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['end_date'],
      message: 'end_date must be on or after start_date',
    });
  }
}

function validateSourceTemplate(
  data: {
    source?: 'coach' | 'template' | undefined;
    source_template_id?: string | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.source === 'template' && !data.source_template_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['source_template_id'],
      message: 'source_template_id is required for template plans',
    });
  }
  if (data.source === 'coach' && data.source_template_id != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['source_template_id'],
      message: 'source_template_id must be null for coach plans',
    });
  }
}

const draftFields = z
  .object({
    trainee_id: UuidSchema,
    name: NameSchema,
    start_date: DateSchema,
    end_date: DateSchema.optional(),
    plan_weeks: PlanWeeksSchema,
    source: z.enum(API_PLAN_SOURCES),
    source_template_id: SourceTemplateIdSchema,
    // Defaults to 'regular'; immutable after creation (spec 005 D9).
    kind: z.enum(PLAN_KINDS).optional(),
    // Raw true 1RM input only; the server computes and stores training_max.
    one_rm_kg: OneRmKgSchema.optional(),
    // spec 037: D1 weekday display anchor may be set at creation time too.
    anchor_weekday: z.number().int().min(1).max(7).nullable().optional(),
  })
  .strict();
function validateDraft(
  data: Omit<z.infer<typeof draftFields>, 'trainee_id'>,
  ctx: z.RefinementCtx,
) {
  validateDateOrder(data, ctx);
  validateSourceTemplate(data, ctx);
  // Adaptation week plans are always exactly 1 week (evaluation-workflow §4.2).
  if (data.kind === 'adaptation' && data.plan_weeks !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['plan_weeks'],
      message: 'Adaptation plans must be exactly 1 week',
    });
  }
}

export const CreatePlanBodySchema = draftFields.superRefine(validateDraft);
// Use the single-plan four-digit horizon, including years before 0100.
const groupDate = DateSchema.pipe(
  z
    .string()
    .refine(
      (value) => !value.startsWith('0000') && utcDateOnly(utcDate(value)) === value,
      'Date must be a valid calendar date',
    ),
);
const groupMember = draftFields
  .extend({
    trainee_id: UuidSchema.optional(),
    start_date: groupDate,
    end_date: groupDate.optional(),
    source: z.literal('coach').default('coach'),
    kind: z.literal('regular').default('regular'),
  })
  .superRefine(validateDraft);
export const CreatePlanGroupBodySchema = z
  .object({
    trainee_id: UuidSchema,
    name: z
      .string()
      .trim()
      .min(1)
      .refine((name) => Array.from(name).length <= 60, 'Group name must be at most 60 characters'),
    plans: z.array(groupMember).min(2).max(6),
  })
  .strict()
  .superRefine(({ trainee_id, plans }, ctx) => {
    plans.forEach((plan, index) => {
      if (plan.trainee_id && plan.trainee_id.toLowerCase() !== trainee_id.toLowerCase()) {
        ctx.addIssue({
          code: 'custom',
          path: ['plans', index, 'trainee_id'],
          message: 'Member trainee_id must match the group',
        });
      }
    });
  })
  .transform(({ trainee_id, name, plans }) => ({
    trainee_id,
    name,
    plans: plans.map((plan) => ({ ...plan, trainee_id })),
  }));

export const PatchPlanBodySchema = z
  .object({
    name: NameSchema.optional(),
    start_date: DateSchema.optional(),
    end_date: DateSchema.optional(),
    plan_weeks: PlanWeeksSchema.optional(),
    status: z.enum(PATCHABLE_PLAN_STATUSES).optional(),
    source_template_id: SourceTemplateIdSchema,
    // Raw true 1RM input only; direct training_max writes stay rejected by strict().
    one_rm_kg: OneRmKgSchema.optional(),
    // spec 037: D1 weekday display anchor (1=Mon … 7=Sun); null clears it.
    anchor_weekday: z.number().int().min(1).max(7).nullable().optional(),
  })
  .strict()
  .superRefine(validateDateOrder);

export const CreatePlanDayBodySchema = z.object({
  day_of_week: DayOfWeekSchema,
  week_number: WeekNumberSchema,
  sort_order: SortOrderSchema,
});

export const PatchPlanDayBodySchema = CreatePlanDayBodySchema.partial();

const TempoPhaseSchema = z
  .object({
    seconds: z.number().int().min(0).max(60),
    phase: z
      .string()
      .regex(/^[^\p{Cc}\p{Cs}]*$/u)
      .trim()
      .refine((value) => Array.from(value).length <= 24)
      .nullish()
      .transform((value) => (value === '' ? null : (value ?? null))),
  })
  .strict();

const PlanExerciseSchema = z.object({
  tempo: z.array(TempoPhaseSchema).min(1).max(5).nullable().optional(),
  row_key: RowKeySchema.optional(),
  exercise_id: UuidSchema,
  is_main_lift: z.boolean(),
  sort_order: SortOrderSchema,
  notes: z.string().max(500).nullable().optional(),
  // spec 037 v1.1: coach-chosen 目标 label — competition lift or muscle-group
  // token; null clears back to "no target".
  target: z
    .string()
    .regex(/^[a-z_]{1,32}$/, 'target must be a lowercase token')
    .nullable()
    .optional(),
});

type TempoRow = Pick<z.infer<typeof PlanExerciseSchema>, 'exercise_id' | 'row_key' | 'tempo'>;

// Only fill omissions on parsed input, never the stored rows. An unkeyed old
// editor cannot tell us which prescription it meant to keep.
export function restoreOmittedTempos(previous: TempoRow[], incoming: TempoRow[]): boolean {
  const withTempo = previous.filter((row) => row.tempo != null);
  if (!withTempo.length) return true;
  const byKey = new Map(withTempo.map((row) => [row.row_key, row]));
  for (const row of incoming) {
    if (row.tempo !== undefined) continue;
    if (!row.row_key) return false;
    const old = byKey.get(row.row_key);
    if (old?.exercise_id.toLowerCase() === row.exercise_id.toLowerCase()) row.tempo = old.tempo;
  }
  return true;
}

// Legacy clients still send the flag. Only the catalog determines the stored value.
export const CreatePlanExerciseBodySchema = PlanExerciseSchema.extend({
  exercise_id: UuidSchema.transform((id) => id.toLowerCase()),
  is_main_lift: z.boolean().optional(),
});

export const PatchPlanExerciseBodySchema = CreatePlanExerciseBodySchema.partial().extend({
  row_key: z.never().optional(),
});

interface SetBodyValidationShape {
  target_reps?: number | undefined;
  target_reps_max?: number | null | undefined;
  intensity_mode?: 'weight' | 'rpe' | undefined;
  target_value?: string | undefined;
  load_mode?: (typeof LOAD_MODES)[number] | null | undefined;
  pct_anchor?: (typeof PCT_ANCHORS)[number] | null | undefined;
  top_set_drop_kg?: string | null | undefined;
  target_pct?: string | null | undefined;
  target_rpe?: string | null | undefined;
  rir_target?: string | null | undefined;
  rpe_low?: string | null | undefined;
  rpe_high?: string | null | undefined;
  weight_low?: string | null | undefined;
  weight_high?: string | null | undefined;
  target_weight?: string | null | undefined;
}

function validateSetCommon(data: SetBodyValidationShape, ctx: z.RefinementCtx): void {
  if (
    data.target_reps !== undefined &&
    data.target_reps_max !== undefined &&
    data.target_reps_max !== null &&
    data.target_reps_max < data.target_reps
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['target_reps_max'],
      message: 'target_reps_max must be greater than or equal to target_reps',
    });
  }
}

function validateLegacyIntensity(
  data: {
    intensity_mode?: 'weight' | 'rpe' | undefined;
    target_value?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.intensity_mode && data.target_value) {
    const numericValue = Number(data.target_value);
    if (data.intensity_mode === 'rpe' && (numericValue < 1 || numericValue > 10)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_value'],
        message: 'RPE target_value must be between 1.0 and 10.0',
      });
    }
    if (data.intensity_mode === 'weight' && (numericValue <= 0 || numericValue >= 1000)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_value'],
        message: 'Weight target_value must be greater than 0 and less than 1000',
      });
    }
  }
}

function addIntensityIssues(
  issues: ReturnType<typeof validateIntensityState>,
  ctx: z.RefinementCtx,
): void {
  for (const issue of issues) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, ...issue });
  }
}

const PlanSetBodySchema = z.object({
  set_number: z.number().int().min(1),
  target_reps: PositiveRepsSchema,
  target_reps_max: PositiveRepsSchema.nullable().optional(),
  intensity_mode: z.enum(INTENSITY_MODES).optional(),
  target_value: TargetValueSchema.optional(),
  load_mode: z.enum(LOAD_MODES).nullable().optional(),
  pct_anchor: z.enum(PCT_ANCHORS).nullable().optional(),
  ref_row_key: RowKeySchema.nullable().optional(),
  ref_set_number: z.number().int().min(1).max(2147483647).nullable().optional(),
  pct_lift: z.enum(LIFT_FAMILIES).nullable().optional(),
  top_set_drop_kg: TargetValueSchema.nullable().optional(),
  target_pct: TargetValueSchema.nullable().optional(),
  target_rpe: TargetValueSchema.nullable().optional(),
  rir_target: TargetValueSchema.nullable().optional(),
  rpe_low: TargetValueSchema.nullable().optional(),
  rpe_high: TargetValueSchema.nullable().optional(),
  weight_low: TargetValueSchema.nullable().optional(),
  weight_high: TargetValueSchema.nullable().optional(),
  target_weight: TargetValueSchema.nullable().optional(),
  set_type: z.enum(SET_TYPES),
  rest_seconds: z.number().int().min(0).max(3600).nullable().optional(),
  // Student-visible cue carried alongside the structured target (spec 043 §G).
  coach_note: z.string().nullable().optional(),
});

export const CoachNoteSchema = z.string().max(500).nullable().optional();

function validateCoachNote(note: string | null | undefined, ctx: z.RefinementCtx): void {
  const result = CoachNoteSchema.safeParse(note, { path: ['coach_note'] });
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue(issue);
  }
}

export const CreatePlanSetBodySchema = PlanSetBodySchema.transform((set) => {
  if (set.coach_note == null) return set;
  if (set.top_set_drop_kg != null) {
    return { ...set, coach_note: stripDropHint(set.coach_note) };
  }

  // Batch and create have no previous row. Only recover a valid, unambiguous projection.
  const legacy =
    usesLegacyIntensityShape(set) &&
    set.intensity_mode === 'rpe' &&
    Number(set.target_value) === 10;
  if (set.load_mode !== 'free_weight' && !legacy) return set;
  const hint = parseDropHint(set.coach_note);
  if (!hint) return set;
  const recovered = { ...set, ...hint, load_mode: 'free_weight' as const };
  if (validateIntensityState(intensityState(recovered)).length) return set;
  // Remove a cleared hint too, so the next legacy write cannot revive the drop.
  return set.top_set_drop_kg === null ? { ...set, coach_note: hint.coach_note } : recovered;
}).superRefine((data, ctx) => {
  validateSetCommon(data, ctx);
  validateCoachNote(data.coach_note, ctx);
  if (usesNewIntensityShape(data) && !usesLegacyIntensityShape(data)) {
    if (data.load_mode === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['load_mode'],
        message: 'load_mode is required when using the intensity system',
      });
      return;
    }
    addIntensityIssues(validateIntensityState(intensityState(data)), ctx);
    return;
  }

  if (data.intensity_mode === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['intensity_mode'],
      message: 'intensity_mode is required',
    });
  }
  if (data.target_value === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['target_value'],
      message: 'target_value is required',
    });
  }
  validateLegacyIntensity(data, ctx);
});

export const PatchPlanSetBodySchema = PlanSetBodySchema.partial().superRefine((data, ctx) => {
  validateSetCommon(data, ctx);
  // The existing row determines whether the suffix is protocol or literal text.
  validateCoachNote(data.coach_note == null ? null : stripDropHint(data.coach_note), ctx);
  if (usesNewIntensityShape(data) && !usesLegacyIntensityShape(data)) {
    addIntensityIssues(validateIntensityValues(intensityState(data)), ctx);
  } else {
    validateLegacyIntensity(data, ctx);
  }
});

const MAX_UPSERT_DAYS = 100;
const MAX_DELETE_IDS = 400;
const MAX_EXERCISES_PER_DAY = 30;
const MAX_SETS_PER_EXERCISE = 30;

const templateSet = PlanSetBodySchema.pick({
  set_number: true,
  ref_row_key: true,
  ref_set_number: true,
  pct_lift: true,
  pct_anchor: true,
  target_reps: true,
  target_reps_max: true,
  set_type: true,
  target_pct: true,
  target_rpe: true,
})
  .extend({
    load_mode: z.enum(['pct', 'rpe', 'free_weight', 'bodyweight']).nullable(),
    top_set_drop_kg: TargetValueSchema.optional(),
  })
  .strict()
  .superRefine((set, ctx) => {
    validateSetCommon(set, ctx);
    if (set.load_mode != null) {
      addIntensityIssues(validateIntensityState(intensityState(set)), ctx);
    } else if (
      set.pct_anchor != null ||
      set.top_set_drop_kg != null ||
      set.ref_row_key != null ||
      set.ref_set_number != null ||
      set.pct_lift != null
    ) {
      ctx.addIssue({ code: 'custom', message: 'A top-set reference requires a load mode' });
    }
    // Keep 088's whitelist for templates without an explicit lift override.
    if (set.pct_anchor != null && set.pct_anchor !== 'top_set' && set.pct_lift == null)
      ctx.addIssue({ code: 'custom', message: 'A template RM anchor requires a lift' });
    const allowsDropRpe = set.load_mode === 'free_weight' && set.top_set_drop_kg != null;
    if (
      set.load_mode !== 'pct' &&
      set.load_mode !== 'rpe' &&
      !(set.load_mode === 'bodyweight' && (set.ref_row_key != null || set.pct_lift != null)) &&
      (set.target_pct != null || (set.target_rpe != null && !allowsDropRpe))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Unsupported target for this template set' });
    }
  })
  .transform((set) => ({
    ...set,
    ...(set.top_set_drop_kg === undefined ? {} : { top_set_drop_kg: Number(set.top_set_drop_kg) }),
    target_reps_max: set.target_reps_max ?? null,
    target_pct: set.target_pct == null ? null : Number(set.target_pct),
    target_rpe: set.target_rpe == null ? null : Number(set.target_rpe),
  }));

const templateExercise = PlanExerciseSchema.omit({ notes: true })
  .extend({
    needs_review: z.boolean(),
    sets: z.array(templateSet).min(1).max(MAX_SETS_PER_EXERCISE),
  })
  .strict();

const templateDay = z
  .object({
    day_of_week: DayOfWeekSchema,
    exercises: z.array(templateExercise).max(MAX_EXERCISES_PER_DAY),
  })
  .strict();

const templateWeek = z
  .object({
    days: z
      .array(templateDay)
      .max(7)
      .refine(
        (days) => new Set(days.map((day) => day.day_of_week)).size === days.length,
        'Training days must have distinct weekdays',
      ),
  })
  .strict();

export const PlanTemplateBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .refine((name) => Array.from(name).length <= 60),
    content: z
      .object({ weeks: z.array(templateWeek).min(1).max(52) })
      .strict()
      .refine(({ weeks }) => {
        const exercises = weeks.flatMap((week) => week.days.flatMap((day) => day.exercises));
        const keys = exercises.flatMap((row) => (row.row_key ? [row.row_key] : []));
        const unique = new Set(keys);
        return (
          unique.size === keys.length &&
          exercises.every((row) =>
            row.sets.every(
              (set) =>
                set.ref_row_key == null ||
                (unique.has(set.ref_row_key) && !referencesSelf(row.row_key, set)),
            ),
          )
        );
      }, 'Template references must identify a different set on a unique row in this template'),
  })
  .strict();

export const ReplacePlanTemplateBodySchema = PlanTemplateBodySchema.extend({
  expected_updated_at: z.string().datetime({ offset: true }).optional(),
});
export type PlanTemplateContent = z.infer<typeof PlanTemplateBodySchema>['content'];

function warmupText(limit: number, required = false, trim = false) {
  return z
    .string()
    .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value))
    .transform((value) => (trim ? value.trim() : value))
    .refine((value) => (!required || value.length > 0) && Array.from(value).length <= limit);
}

const warmupItem = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('heading'), text: warmupText(40, true) }).strict(),
  z
    .object({
      kind: z.literal('exercise'),
      exercise_id: UuidSchema.toLowerCase(),
      volume: warmupText(40),
      note: warmupText(120)
        .nullish()
        .transform((value) => (value === '' ? null : (value ?? null))),
    })
    .strict(),
]);

const warmupTemplate = z
  .object({
    name: warmupText(60, true, true),
    families: z
      .array(z.enum([...LIFT_FAMILIES, 'all']))
      .max(3)
      .refine(
        (values) =>
          new Set(values).size === values.length &&
          (!values.includes('all') || values.length === 1),
      ),
    content: z.object({ items: z.array(warmupItem).max(60) }).strict(),
  })
  .strict();
export const CreateWarmupTemplate = warmupTemplate.extend({
  id: UuidSchema.toLowerCase().optional(),
});
export const ReplaceWarmupTemplate = warmupTemplate.extend({
  expected_updated_at: z.string().datetime({ offset: true }),
});
export type WarmupTemplateInput = z.infer<typeof warmupTemplate>;

const BatchExerciseSchema = CreatePlanExerciseBodySchema.extend({
  sets: z.array(CreatePlanSetBodySchema).max(MAX_SETS_PER_EXERCISE),
}).refine(
  (exercise) => !exercise.sets.some((set) => referencesSelf(exercise.row_key, set)),
  'A set cannot reference itself',
);

const warmupIds = z
  .array(UuidSchema.toLowerCase())
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);
const warmupOverrides = z
  .object({
    added: warmupIds,
    removed: warmupIds,
    order: warmupIds.nullable(),
  })
  .strict()
  .transform((value) =>
    value.added.length || value.removed.length || value.order?.length ? value : null,
  )
  .nullable();

const BatchDaySchema = z.object({
  warmup_overrides: warmupOverrides.optional(),
  reset_date: z.boolean().optional(),
  is_rest: z.boolean().optional(),
  week_number: WeekNumberSchema,
  day_of_week: DayOfWeekSchema,
  sort_order: SortOrderSchema,
  exercises: z.array(BatchExerciseSchema).max(MAX_EXERCISES_PER_DAY),
});

const BatchPlanPatchSchema = z
  .object({
    name: NameSchema.optional(),
    start_date: DateSchema.optional(),
    end_date: DateSchema.optional(),
    plan_weeks: PlanWeeksSchema.optional(),
  })
  .strict()
  .superRefine(validateDateOrder);

// Imported JSON may remain unassigned for months. Reject storage overflows
// now without changing the original days/batch or pending-revision responses.
const maxInteger = 2147483647;
const maxSmallint = 32767;
export const ImportReviewSchema = PendingRevisionBodySchema.extend({
  version: PendingRevisionBodySchema.shape.version.max(maxInteger),
}).nullable();
const ImportDaySchema = BatchDaySchema.extend({
  warmup_overrides: z.never().optional(),
  sort_order: SortOrderSchema.max(maxInteger),
}).refine((day) =>
  day.exercises.every(
    (exercise) =>
      exercise.sort_order <= maxInteger &&
      exercise.sets.every((set) => set.set_number <= maxSmallint),
  ),
);
export const ImportContentSchema = z
  .object({ upsert_days: z.array(ImportDaySchema).max(MAX_UPSERT_DAYS) })
  .strict();

export const BatchDaysBodySchema = z
  .object({
    expected_updated_at: z.string().datetime({ offset: true }).optional(),
    day_warmups: z
      .array(
        z.object({ day_id: UuidSchema.toLowerCase(), warmup_overrides: warmupOverrides }).strict(),
      )
      .optional(),
    day_types: z
      .array(z.object({ day_id: UuidSchema, is_rest: z.boolean() }).strict())
      .max(MAX_UPSERT_DAYS)
      .optional(),
    plan_patch: BatchPlanPatchSchema.optional(),
    delete_day_ids: z.array(UuidSchema.toLowerCase()).max(MAX_DELETE_IDS).default([]),
    upsert_days: z.array(BatchDaySchema).max(MAX_UPSERT_DAYS).default([]),
  })
  .strict();

/** Explicit confirmation prevents a normal plan load from inventing history. */
export const ImportedHistoryBodySchema = z.object({ confirm: z.literal(true) }).strict();

const PlanStatusQuerySchema = z.enum(['draft', 'published', 'completed', 'paused']);

function splitCsvParam(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const rawValues = Array.isArray(value) ? value : [value];
  return rawValues
    .flatMap((item) => (typeof item === 'string' ? item.split(',') : []))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export const StudentPlansQuerySchema = z
  .object({
    status: z.unknown().optional(),
    include_all: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => value === 'true'),
  })
  .transform((query, ctx) => {
    const statuses = splitCsvParam(query.status);
    if (statuses === undefined) return { include_all: query.include_all };
    const parsedStatuses: z.infer<typeof PlanStatusQuerySchema>[] = [];
    for (const status of statuses) {
      const parsed = PlanStatusQuerySchema.safeParse(status);
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['status'],
          message: 'Invalid status filter',
        });
        return z.NEVER;
      }
      parsedStatuses.push(parsed.data);
    }

    if (parsedStatuses.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'Invalid status filter',
      });
      return z.NEVER;
    }
    return { status: parsedStatuses, include_all: query.include_all };
  });

export type CreatePlanBody = z.infer<typeof CreatePlanBodySchema>;
export type PatchPlanBody = z.infer<typeof PatchPlanBodySchema>;
export type CreatePlanDayBody = z.infer<typeof CreatePlanDayBodySchema>;
export type PatchPlanDayBody = z.infer<typeof PatchPlanDayBodySchema>;
export type CreatePlanExerciseBody = z.infer<typeof CreatePlanExerciseBodySchema>;
export type PatchPlanExerciseBody = z.infer<typeof PatchPlanExerciseBodySchema>;
export type CreatePlanSetBody = z.infer<typeof CreatePlanSetBodySchema>;
export type PatchPlanSetBody = z.infer<typeof PatchPlanSetBodySchema>;
export type BatchDaysBody = z.infer<typeof BatchDaysBodySchema>;
export type ImportedHistoryBody = z.infer<typeof ImportedHistoryBodySchema>;
