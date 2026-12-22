import { ZodError } from 'zod';

import { normalizeOrdinalWeek } from './day-cycles';
import { groundWeek } from './ground-week';
import {
  PartialWeekSkeletonSchema,
  SingleDayReplySchema,
  RegroupableWeekSkeletonSchema,
  WeekLabelsSchema,
  WeekSkeletonSchema,
  type Cell,
  type WeekSkeleton,
} from './model';
import { validateExercises } from './validate-exercises';

export function withDayLabels(week: WeekSkeleton, cells: Cell[]) {
  const days = week.days.map(({ label_cell, ...day }) => {
    if (!label_cell) return day;
    const [row, col] = label_cell;
    const text = cells.find(([r, c]) => r === row && c === col)?.[2];
    return text?.trim() ? { ...day, label: { cell: label_cell, text } } : day;
  });
  return { ...week, days };
}

// Both the adapter and the orchestrator must try the same recovery before
// treating split model containers as distinct days with weekday conflicts.
export function parseWeekSkeleton(
  value: unknown,
  cells: Cell[],
  headerCells: Cell[] = [],
  partialWeekdays = false,
  singleDay = false,
): { week: WeekSkeleton; mode: 'standard' | 'partial' } {
  if (singleDay) return { week: SingleDayReplySchema.parse(value), mode: 'standard' };
  const normalized = normalizeOrdinalWeek(value, cells);
  try {
    const week = parseLegacyWeek(normalized, cells, headerCells, partialWeekdays);
    return { week, mode: 'standard' };
  } catch (error) {
    if (!partialWeekdays || !(error instanceof ZodError)) throw error;
    return { week: PartialWeekSkeletonSchema.parse(value), mode: 'partial' };
  }
}

function parseLegacyWeek(
  normalized: unknown,
  cells: Cell[],
  headerCells: Cell[],
  keepLabels: boolean,
): WeekSkeleton {
  // Legacy day schemas strip all extra fields. Restore only checked coordinates
  // while the days still correspond one-to-one to the model's containers.
  function restoreLabels(week: WeekSkeleton) {
    if (!keepLabels) return week;
    const labels = WeekLabelsSchema.parse(normalized).days;
    return { ...week, days: week.days.map((day, i) => ({ ...day, ...labels[i] })) };
  }
  const strict = WeekSkeletonSchema.safeParse(normalized);
  if (strict.success) return restoreLabels(strict.data);

  const candidate = RegroupableWeekSkeletonSchema.safeParse(normalized);
  if (!candidate.success) throw strict.error;
  const exercises = candidate.data.days.flatMap((day) => day.exercises);

  try {
    const week = keepLabels ? withDayLabels(restoreLabels(candidate.data), cells) : candidate.data;
    const validated = validateExercises(week, cells);
    if (
      validated.unreadable.length > 0 ||
      validated.days.flatMap((day) => day.exercises).length !== exercises.length
    )
      throw strict.error;
    const grounded = groundWeek(validated, cells, headerCells, 'regroup');
    if (
      grounded.unreadable.length > 0 ||
      grounded.days.flatMap((day) => day.exercises).length !== exercises.length
    )
      throw strict.error;
    const recovered = WeekSkeletonSchema.parse(grounded);
    if (!keepLabels) return recovered;
    // Regrouping assigns labels by source block. Pass only coordinates through
    // the adapter so the response always uses the original, unnormalized cells.
    return {
      ...recovered,
      days: recovered.days.map((day, i) => {
        const cell = grounded.days[i]?.label?.cell;
        return cell ? { ...day, label_cell: cell } : day;
      }),
    };
  } catch {
    throw strict.error;
  }
}
