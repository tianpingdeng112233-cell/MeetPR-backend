import { z } from 'zod';

import { GENDERS, LIFT_FAMILIES } from '../db/types';
import { isIsoCalendarDate } from '../utils/date';

const decimal = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(z.string().regex(/^\d+(\.\d{1,2})?$/))
  .transform(Number);
const liftWeight = decimal.pipe(z.number().positive().max(600).multipleOf(0.5)).nullable();

const common = z.object({
  name: z.string().trim().min(1),
  meet_date: z.string().refine(isIsoCalendarDate),
  federation: z.enum(['CPA', 'IPF', 'IPL', 'WP']),
  weight_class: z.string().trim().min(1),
  bodyweight_kg: decimal.pipe(z.number().positive().lt(1000)),
  equipment: z.enum(['raw', 'equipped']).default('raw'),
  place: z.number().int().positive().max(2147483647).nullish(),
  from_target: z.boolean().default(false),
  gender: z.enum(GENDERS).nullish(),
});

const attempt = z.object({
  lift: z.enum(LIFT_FAMILIES),
  attempt_no: z.number().int().min(1).max(3),
  weight_kg: liftWeight,
  lights: z
    .string()
    .regex(/^[wr]{3}$/)
    .nullish(),
  good: z.boolean().nullish(),
});

export const meetResultInput = z
  .discriminatedUnion('entry_mode', [
    common.extend({
      entry_mode: z.literal('best'),
      lights_recorded: z.boolean().optional(),
      best: z.object({ squat: liftWeight, bench: liftWeight, deadlift: liftWeight }),
      attempts: z.array(z.never()).max(0).optional(),
    }),
    common.extend({
      entry_mode: z.literal('attempts'),
      lights_recorded: z.boolean().default(true),
      best: z.null().optional(),
      attempts: z.array(attempt).length(9),
    }),
  ])
  .superRefine((body, ctx) => {
    if (body.entry_mode !== 'attempts') return;
    const slots = new Set<string>();
    body.attempts.forEach((a, index) => {
      const slot = a.lift + String(a.attempt_no);
      if (slots.has(slot))
        ctx.addIssue({
          code: 'custom',
          path: ['attempts', index, 'attempt_no'],
          message: 'Duplicate attempt',
        });
      slots.add(slot);
      const unused = body.lights_recorded ? 'good' : 'lights';
      if (a[unused] != null) {
        ctx.addIssue({
          code: 'custom',
          path: ['attempts', index, unused],
          message: 'Conflicting verdict mode',
        });
      }
      if (a.weight_kg === null) return;
      const field = body.lights_recorded ? 'lights' : 'good';
      if (a[field] == null)
        ctx.addIssue({
          code: 'custom',
          path: ['attempts', index, field],
          message: 'Attempt needs a verdict',
        });
    });
  });

export type MeetResultInput = z.infer<typeof meetResultInput>;
