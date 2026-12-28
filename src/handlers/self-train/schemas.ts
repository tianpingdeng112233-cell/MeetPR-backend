import { z } from 'zod';
import { isIsoCalendarDate } from '../../utils/date';

export const emptyBody = z.object({}).strict();
export const mode = z.object({ training_mode: z.enum(['self', 'coached']) }).strict();
export const uuid = z.string().uuid().toLowerCase();
const int = z.number().int().min(-2147483648).max(2147483647);
const text = z.string().regex(/^[^\0]*$/u, 'Text cannot contain NUL');
const name = text
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= 24);
const date = z.string().refine(isIsoCalendarDate);
const timestamp = z.string().datetime({ offset: true }).pipe(z.coerce.date());
const kg = z.number().min(0).multipleOf(0.01);

export const day = z
  .object({
    name,
    position: int,
    exercise_ids: z
      .array(uuid)
      .min(1)
      .max(30)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();

export const pr = z
  .object({
    lift: z.enum(['squat', 'bench', 'deadlift']),
    entry_date: date,
    weight_kg: kg.max(999),
    recorded_at: timestamp,
  })
  .strict();

const shortText = text.refine((value) => Array.from(value).length <= 200).nullable();
const reflection = z.object({ goal: shortText, achieved: shortText, improve: shortText }).strict();
const set = z
  .object({
    is_warmup: z.boolean(),
    weight_kg: kg.max(999.99).nullable(),
    reps: int.min(0).max(999),
    rpe: z.number().min(6).max(10).multipleOf(0.5).nullable(),
    failed: z.boolean(),
    completed_at: timestamp,
  })
  .strict()
  .refine((data) => data.failed === (data.reps === 0), 'Only failed sets have zero reps');
const exercise = z
  .object({ exercise_id: uuid, note: shortText, sets: z.array(set).min(1).max(50) })
  .strict();

export const workout = z
  .object({
    revision: int.min(1),
    workout_date: date,
    name: name.nullable(),
    started_at: timestamp,
    finished_at: timestamp.nullable(),
    ended_at: timestamp.nullable(),
    paused_seconds: int.min(0),
    backfilled: z.boolean(),
    reflection: reflection.nullable(),
    exercises: z
      .array(exercise)
      .max(30)
      .refine((items) => new Set(items.map((item) => item.exercise_id)).size === items.length),
  })
  .strict()
  .refine(
    (data) => (data.finished_at === null) === (data.ended_at === null),
    'finished_at and ended_at must be set together',
  );

const queryNumber = z.string().regex(/^\d+$/).transform(Number);
export const page = z
  .object({
    after: queryNumber.pipe(z.number().safe().int()).default('0'),
    limit: queryNumber.pipe(int.min(1).max(500)).default('200'),
  })
  .strict();
export type Workout = z.infer<typeof workout>;

export const deletion = z.object({ revision: queryNumber.pipe(int.min(1)) }).strict();
