import { z } from 'zod';

const DecimalSchema = z
  .union([z.string(), z.number()])
  .transform((value) => (typeof value === 'number' ? String(value) : value))
  .pipe(z.string().regex(/^\d+(\.\d{1,2})?$/, 'Decimal must have at most 2 decimals'));
const RpeSchema = z
  .union([z.string(), z.number()])
  .transform((value) => (typeof value === 'number' ? String(value) : value))
  .pipe(z.string().regex(/^\d+(\.\d)?$/, 'RPE must have at most 1 decimal'))
  .refine((value) => Number(value) >= 0 && Number(value) <= 10, 'RPE must be between 0 and 10')
  .refine((value) => Number.isInteger(Number(value) * 2), 'RPE must be in 0.5 steps');

export const SetResultFields = {
  set_index: z.number().int().min(0),
  weight_kg: DecimalSchema.refine(
    (value) => Number(value) >= 0 && Number(value) <= 9999.99,
    'weight_kg must be between 0 and 9999.99',
  ).nullable(),
  reps: z.number().int().min(0).max(99),
  rpe: RpeSchema.nullable().optional(),
};
