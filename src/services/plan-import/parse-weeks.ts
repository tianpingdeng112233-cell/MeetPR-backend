import type {
  Exercise,
  UnreadableExercise,
  CellText,
  PlanImportModel,
  UsageObserver,
  WeekInput,
  WeekResult,
} from './model';
import {
  ModelAttemptsExhaustedError,
  ModelTimeoutError,
  PlanImportModelError,
  runModelCall,
  type ModelFailureReason,
} from './retry';
import {
  correctedWeekdays,
  datedCells,
  weekdayIn,
  writtenDates,
  yearChanged,
} from './date-headings';
import { importToday, resolveYears } from './resolve-years';
import { findSecondWeek, splitDays, type DayBlock } from './split-days';
import { groundExercises, groundWeek } from './ground-week';
import { normalizeDateCells } from './input';
import { flagInferred } from './inferred';
import { validateExercises } from './validate-exercises';
import { recoverSourceRows } from './recover-exercises';
import { parseWeekSkeleton, withDayLabels } from './week-skeleton';

function resolveWeekdayConflicts(week: WeekResult): WeekResult {
  // Both validation and regrouping guarantee increasing day_index.
  const first = new Map<number, number>();
  const days = week.days.map((day) => {
    if (day.weekday === null) return day;
    const previous = first.get(day.weekday);
    if (previous !== undefined) return { ...day, weekday: null, weekday_conflict: previous };
    first.set(day.weekday, day.day_index);
    return day;
  });
  const unreadable = week.unreadable.map((item) => ({
    ...item,
    weekday: days.find((day) => day.day_index === item.day_index)?.weekday ?? null,
  }));
  return { ...week, days, unreadable };
}

async function parseCandidate(
  model: PlanImportModel,
  input: WeekInput,
  onUsage?: UsageObserver,
  block?: DayBlock,
): Promise<WeekResult> {
  const { week: result, mode } = parseWeekSkeleton(
    await model.parseWeek(
      {
        ...input,
        cells: normalizeDateCells(
          input.start_date
            ? datedCells(input.cells, input.page ?? input.header_cells, input.start_date)
            : input.cells,
        ),
        header_cells: normalizeDateCells(input.header_cells),
      },
      onUsage,
    ),
    input.cells,
    input.header_cells,
    input.partial_weekdays,
    input.single_day,
  );
  if (result.index !== input.index) throw new Error('INVALID_WEEK_INDEX');
  const week = input.partial_weekdays ? withDayLabels(result, input.cells) : result;
  if (block) {
    const day = {
      ...block.day,
      rest: week.days.every((d) => d.rest),
      weekday: block.day.weekday ?? week.days.find((d) => d.weekday !== null)?.weekday ?? null,
      exercises: week.days.flatMap((d) => d.exercises),
    };
    const single = validateExercises({ ...week, days: [day] }, input.cells, true);
    return flagInferred(
      groundExercises(single, input.cells, undefined, input.header_cells, true, true),
      input.cells,
    );
  }
  const validated = validateExercises(week, input.cells, input.detailed_failures);
  if (mode === 'standard') {
    try {
      return flagInferred(
        groundWeek(validated, input.cells, input.header_cells, 'standard', input.detailed_failures),
        input.cells,
      );
    } catch (error) {
      if (!input.partial_weekdays || !(error instanceof PlanImportModelError)) throw error;
    }
  }
  const grounded = groundWeek(
    validated,
    input.cells,
    input.header_cells,
    'partial',
    input.detailed_failures,
  );
  return flagInferred(resolveWeekdayConflicts(grounded), input.cells);
}

function needsCorrection(item: UnreadableExercise) {
  return item.reason === 'OTHER' || item.reason === 'MERGED_ROWS' || item.reason === 'UNSPLIT_SETS';
}

async function rereadRows(
  model: PlanImportModel,
  input: WeekInput,
  week: WeekResult,
  onUsage?: UsageObserver,
) {
  const rows = new Map<string, Promise<Exercise | null>>();
  for (const item of week.unreadable) {
    if (item.reason !== 'MERGED_ROWS') continue;
    item.detail.exercises = await Promise.all(
      item.detail.names.map(({ cell: [row, col] }) => {
        const key = [row, col].join(',');
        const previous = rows.get(key);
        if (previous) return previous;
        const cells = input.cells.filter(
          ([r, c]) => r === row && item.source_cells.some(([sr, sc]) => sr === r && sc === c),
        );
        const read = parseCandidate(model, { ...input, cells, single_day: true }, onUsage)
          .then((result) => {
            const exercises = result.days.flatMap((day) => day.exercises);
            return exercises.length === 1 && !result.unreadable.length
              ? (exercises[0] ?? null)
              : null;
          })
          .catch(() => null);
        rows.set(key, read);
        return read;
      }),
    );
  }
}

async function readUnit(
  model: PlanImportModel,
  input: WeekInput,
  onUsage?: UsageObserver,
  block?: DayBlock,
  retry = true,
): Promise<WeekResult> {
  const parse = () => parseCandidate(model, input, onUsage, block);
  const finish = (result: WeekResult) =>
    input.detailed_failures ? recoverSourceRows(result, input) : result;
  const mode = block ? 'day' : input.detailed_failures ? 'week' : 'legacy';
  let best = retry ? await runModelCall(parse, mode) : await parse();
  const others = best.unreadable.filter(needsCorrection);
  if (!others.length) return finish(best);
  const correction_cells = [
    ...new Map(
      others.flatMap((item) => item.source_cells).map((ref) => [JSON.stringify(ref), ref]),
    ).values(),
  ];
  try {
    const corrected = await parseCandidate(model, { ...input, correction_cells }, onUsage, block);
    if (corrected.unreadable.filter(needsCorrection).length < others.length) best = corrected;
  } catch {
    // Keep a usable result even when its single corrective call fails.
  }
  if (input.detailed_failures) await rereadRows(model, input, best, onUsage);
  return finish(best);
}

interface FailedWeek {
  evidence?: CellText;
  index: number;
  error: 'PARSE_FAILED';
  reason: ModelFailureReason | 'SERVICE_UNAVAILABLE' | 'DAYS_UNCLEAR';
}
function failure(input: WeekInput, reason: FailedWeek['reason']): FailedWeek {
  return { index: input.index, error: 'PARSE_FAILED', reason };
}

interface ParseOptions {
  startedAt?: number;
  today?: string;
  onSplit?: (days: WeekResult['days']) => void;
}

function serviceFailure(error: unknown) {
  return (
    error instanceof PlanImportModelError &&
    error.reason === 'MODEL_BUSY' &&
    !(error instanceof ModelTimeoutError)
  );
}

async function readWeek(
  model: PlanImportModel,
  input: WeekInput,
  options: ParseOptions,
  onUsage?: UsageObserver,
) {
  if (!input.detailed_failures) return readUnit(model, input, onUsage);

  if (input.day_starts || input.only_days) return readDays(model, input, options, onUsage);
  try {
    return await readUnit(model, input, onUsage);
  } catch (error) {
    if (error instanceof PlanImportModelError && error.reason === 'REGION_SUSPECT') {
      const boundary = findSecondWeek(input.cells);
      const suspect = failure(input, 'REGION_SUSPECT');
      if (boundary) suspect.evidence = boundary.evidence;
      const region = boundary?.clipped ? { ...input, cells: boundary.clipped } : input;
      if (boundary?.clipped) {
        try {
          return await readUnit(model, region, onUsage, undefined, false);
        } catch (clippedError) {
          if (serviceFailure(clippedError)) throw clippedError;
        }
      }
      return readDays(model, region, options, onUsage, suspect);
    }
    if (serviceFailure(error)) throw error;
    return readDays(model, input, options, onUsage);
  }
}

async function readDays(
  model: PlanImportModel,
  input: WeekInput,
  options: ParseOptions,
  onUsage?: UsageObserver,
  suspect?: FailedWeek,
) {
  const blocks = splitDays(input).filter(
    ({ day }) => !input.only_days || input.only_days.includes(day.day_index),
  );
  if (!blocks.length) return suspect ?? failure(input, 'DAYS_UNCLEAR');
  const weeks = await Promise.all(
    blocks.map(async (block): Promise<WeekResult> => {
      if (block.day.rest)
        return { index: input.index, start_date: block.monday, days: [block.day], unreadable: [] };
      try {
        return await readUnit(
          model,
          { ...input, cells: block.cells, single_day: true },
          onUsage,
          block,
        );
      } catch (error) {
        const failed =
          error instanceof PlanImportModelError && error.reason === 'MODEL_BUSY'
            ? 'SERVICE_UNAVAILABLE'
            : 'INCOMPLETE';
        return {
          index: input.index,
          start_date: null,
          days: [{ ...block.day, failed }],
          unreadable: [],
        };
      }
    }),
  );
  const days = weeks.flatMap((w) => w.days);
  options.onSplit?.(days);
  if (days.every((day) => day.failed === 'SERVICE_UNAVAILABLE'))
    return failure(input, 'SERVICE_UNAVAILABLE');
  if (suspect && !days.some((day) => day.exercises.length > 0)) return suspect;
  return resolveWeekdayConflicts({
    index: input.index,
    start_date:
      blocks.find((b) => b.monday)?.monday ?? weeks.find((w) => w.start_date)?.start_date ?? null,
    days,
    unreadable: weeks.flatMap((w) => w.unreadable),
  });
}

// One request-wide queue. Retries and recovery calls release their slot
// before scheduling any subsequent work.
function limitCalls(model: PlanImportModel, options: ParseOptions): PlanImportModel {
  const startedAt = options.startedAt ?? Date.now();
  const waiting: (() => void)[] = [];
  let available = 8;
  return {
    outline: model.outline,
    async parseWeek(input, onUsage) {
      if (available) available--;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        if (input.detailed_failures && Date.now() >= startedAt + 90_000)
          throw new ModelAttemptsExhaustedError('MODEL_BUSY');
        return await model.parseWeek(input, onUsage);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else available++;
      }
    },
  };
}

function applyCalendar(week: WeekResult, input: WeekInput, start: string) {
  const updated = { ...week, start_date: start };
  const moved = !week.start_date || yearChanged(start, week.start_date);
  const { cells } = input;
  const dateWeekday = correctedWeekdays(cells, input.page ?? input.header_cells, start);
  if (!moved && !dateWeekday) return updated;
  const days = week.days.map((day) => {
    const restored = day.weekday_conflict && day.label ? weekdayIn(day.label.text) : undefined;
    const value = dateWeekday?.(day, week.unreadable) ?? restored;
    if (value == null || value === day.weekday) return day;
    const { weekday_conflict: _conflict, ...rest } = day;
    return { ...rest, weekday: value };
  });
  if (days.every((d, i) => d === week.days[i])) return updated;
  if (!input.partial_weekdays && !input.detailed_failures) {
    const weekdays = days.map((d) => d.weekday);
    if (weekdays.includes(null) || new Set(weekdays).size !== days.length) return updated;
  }
  return resolveWeekdayConflicts({ ...updated, days });
}

export async function parseWeeks(
  model: PlanImportModel,
  weeks: WeekInput[],
  onUsage?: UsageObserver,
  options: ParseOptions = {},
) {
  const today = options.today ?? importToday();
  const inputs = weeks.map((week) => ({
    ...week,
    page: weeks.flatMap((w) => (w.sheet === week.sheet ? [...w.header_cells, ...w.cells] : [])),
  }));
  const results: (WeekResult | FailedWeek)[] = [];
  const limited = limitCalls(model, options);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, inputs.length) }, async () => {
      while (next < inputs.length) {
        const position = next++;
        const original = inputs[position];
        if (!original) return;
        const input = original.detailed_failures
          ? { ...original, partial_weekdays: true }
          : original;

        try {
          results[position] = await readWeek(limited, input, options, onUsage);
        } catch (error) {
          const reason = error instanceof PlanImportModelError ? error.reason : 'BAD_OUTPUT';
          results[position] = failure(
            input,
            input.detailed_failures ? 'SERVICE_UNAVAILABLE' : reason,
          );
        }
      }
    }),
  );
  const written = writtenDates(weeks.flatMap((w) => [...w.header_cells, ...w.cells]));
  const calendar = inputs
    .map((input, position) => {
      const result = results[position];
      const clipped =
        input.detailed_failures && !input.day_starts
          ? findSecondWeek(input.cells)?.clipped
          : undefined;
      return {
        ...input,
        cells: clipped ?? input.cells,
        position,
        fullDates: written,
        start_date: result && 'days' in result ? result.start_date : null,
        ...(input.start_date ? { hint: input.start_date } : {}),
      };
    })
    .sort((a, b) => a.index - b.index);
  const corrections = resolveYears(calendar, today);
  for (const [i, { position, cells, start_date }] of calendar.entries()) {
    const start = corrections.get(i) ?? start_date;
    const week = results[position];
    const input = inputs[position];
    if (start && input && week && 'days' in week)
      results[position] = applyCalendar(week, { ...input, cells }, start);
  }
  return results;
}
