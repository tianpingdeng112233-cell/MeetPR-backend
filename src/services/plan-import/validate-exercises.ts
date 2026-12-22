import {
  ExerciseSchema,
  SourceCellSchema,
  type Cell,
  type ParsedExercise,
  type WeekResult,
  type WeekSkeleton,
} from './model';
import { MAX_INPUT_CHARS } from './input';

// Treat the whole field as a list or leave it untouched. In particular,
// never peel off a numeric prefix from an unrecognized prescription.
export function numericList(text: string, budget: { remaining: number }): string[] | undefined {
  const parts: { value: string; count: number }[] = [];
  let remaining = budget.remaining;
  for (const part of text.split(/[/、,，]/)) {
    const match = /^(\d+(?:\.\d+)?)(?:\s*\*\s*(\d+))?$/.exec(part.trim());
    const value = match?.[1];
    if (!value) return;
    const count = Number(match[2] ?? 1);
    // Bound expansion before allocating from a provider or sheet-supplied count.
    remaining -= count * value.length;
    if (count < 1 || remaining < 0) return;
    parts.push({ value, count });
  }
  budget.remaining = remaining;
  return parts.flatMap(({ value, count }) => Array.from({ length: count }, () => value));
}

function recoverUnparsed(fields: Record<string, unknown>, budget: { remaining: number }) {
  if (!Array.isArray(fields.unparsed)) return;
  const recovered = { weight_values: [] as string[], intensity_values: [] as string[] };
  fields.unparsed = fields.unparsed.filter((item: unknown) => {
    if (!item || typeof item !== 'object' || !('field' in item) || !('text' in item)) return true;
    if ((item.field !== 'weight' && item.field !== 'intensity') || typeof item.text !== 'string')
      return true;
    const track = item.field === 'weight' ? 'weight_values' : 'intensity_values';
    const current = fields[track];
    if (!Array.isArray(current) || current.length) return true;
    const values = numericList(item.text, budget);
    if (!values) return true;
    for (const value of values) recovered[track].push(value);
    return false;
  });
  for (const [track, values] of Object.entries(recovered)) {
    if (values.length) fields[track] = values;
  }
}

const explanation = /未写|仅列|仅\s*\d+\s*个|无法|不匹配|未展开|留空/;

function cleanNote(note: string, refs: [number, number][], cells: Cell[]) {
  if (!explanation.test(note)) return note;
  const rows = new Set(refs.map(([row]) => row));
  const sources = cells.filter(([row]) => rows.has(row));
  const parts = note.split(/([；;·\n])/);
  let result = '';
  let removed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const part = parts[i]?.trim();
    if (!part) continue;
    if (explanation.test(part) && !sources.some(([, , text]) => text.includes(part))) {
      removed = true;
      continue;
    }
    if (result) result += parts[i - 1] ?? '';
    result += parts[i] ?? '';
  }
  return removed ? result.trim() : note;
}

// Validate the fields independently, without the cross-field set count check.
export function parsedFields(fields: Record<string, unknown>): ParsedExercise {
  const shape = ExerciseSchema.innerType().shape;
  const sets = shape.sets.safeParse(fields.sets).data;
  const reps = shape.reps.safeParse(fields.reps).data;
  return {
    name: shape.name.safeParse(fields.name).data ?? null,
    sets: sets === 0 ? null : (sets ?? null),
    reps: reps === '' ? null : (reps ?? null),
    intensity_kind: shape.intensity_kind.safeParse(fields.intensity_kind).data ?? null,
    intensity_values: shape.intensity_values.safeParse(fields.intensity_values).data ?? null,
    weight_values: shape.weight_values.safeParse(fields.weight_values).data ?? null,
    note: shape.note.safeParse(fields.note).data ?? null,
    family_guess: shape.family_guess.safeParse(fields.family_guess).data ?? null,
    flags: shape.flags.safeParse(fields.flags).data ?? null,
  };
}

export function validateExercises(week: WeekSkeleton, cells: Cell[], detailed = false): WeekResult {
  // Requests contain the edited week cells, not the original outline region.
  // Use their bounds, excluding header_cells; an empty week has no valid references.
  const region = cells.reduce(
    (bounds, [row, col]) => ({
      r1: Math.min(bounds.r1, row),
      c1: Math.min(bounds.c1, col),
      r2: Math.max(bounds.r2, row),
      c2: Math.max(bounds.c2, col),
    }),
    { r1: Infinity, c1: Infinity, r2: -Infinity, c2: -Infinity },
  );
  const unreadable: WeekResult['unreadable'] = [];
  const expansion = { remaining: MAX_INPUT_CHARS };
  const days = week.days.map((day) => ({
    ...day,
    exercises: day.exercises.flatMap((raw) => {
      const fields =
        typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const source_cells = Array.isArray(fields.source_cells)
        ? fields.source_cells.flatMap((cell) => {
            const ref = SourceCellSchema.safeParse(cell);
            if (!ref.success) return [];
            const [row, col] = ref.data;
            return row >= region.r1 && row <= region.r2 && col >= region.c1 && col <= region.c2
              ? [ref.data]
              : [];
          })
        : [];
      const normalized: Record<string, unknown> = { ...fields, source_cells };
      const timeRange =
        typeof fields.reps === 'string'
          ? /^\s*(\d+)\s*(?:s|秒)?\s*[-~–—]\s*(\d+)\s*(?:s|秒)\s*$/i.exec(fields.reps)
          : null;
      if (
        timeRange &&
        Number(timeRange[1]) > 0 &&
        Number(timeRange[2]) >= Number(timeRange[1]) &&
        typeof fields.note === 'string' &&
        Array.isArray(fields.flags)
      ) {
        normalized.reps = `${String(Number(timeRange[1]))}s`;
        normalized.note = [fields.note, fields.reps].filter(Boolean).join('；');
        normalized.flags = [...new Set([...(fields.flags as unknown[]), 'note_fallback'])];
      }
      const shape = ExerciseSchema.innerType().shape;
      const sets = shape.sets.safeParse(fields.sets);
      if (sets.success && sets.data > 1) {
        for (const field of ['intensity_values', 'weight_values'] as const) {
          const values = fields[field];
          if (!Array.isArray(values) || values.length !== 1) continue;
          const value = shape[field].element.safeParse(values[0]);
          if (value.success) {
            // Repeating a written value is normal; inferred evidence is checked separately.
            normalized[field] = Array.from({ length: sets.data }, () => value.data);
          }
        }
      }
      if (detailed) {
        // Lists recovered from unparsed must retain their actual length even
        // when there is only one value, so recover after singleton expansion.
        recoverUnparsed(normalized, expansion);
        if (typeof normalized.note === 'string')
          normalized.note = cleanNote(normalized.note, source_cells, cells);
      }
      const location = () => ({
        day_index: day.day_index,
        weekday: day.weekday,
        source_cells,
        ...(detailed ? { parsed: parsedFields(normalized) } : {}),
      });
      const name = shape.name.safeParse(fields.name);
      if (
        sets.success &&
        sets.data === 0 &&
        name.success &&
        (detailed || /热身|激活|拉伸|warm/i.test(name.data))
      ) {
        unreadable.push({ ...location(), reason: 'MISSING_SETS', detail: null });
        return [];
      }
      if (
        sets.success &&
        sets.data === 0 &&
        !detailed &&
        (fields.unparsed === undefined ||
          (Array.isArray(fields.unparsed) && fields.unparsed.length === 0)) &&
        !cells.some(
          ([row, col, text]) =>
            /\d/.test(text) && source_cells.some(([r, c]) => r === row && c === col),
        )
      )
        return [];
      const parsed = ExerciseSchema.safeParse(normalized);
      if (parsed.success) {
        const exercise = parsed.data;
        if (
          exercise.sets === 0 &&
          exercise.reps === '' &&
          exercise.intensity_values.length === 0 &&
          exercise.weight_values.length === 0 &&
          exercise.unparsed.length === 0
        ) {
          unreadable.push({ ...location(), reason: 'MISSING_SETS', detail: null });
          return [];
        }
        return [exercise];
      }
      const invalidNumber = parsed.error.issues.find(
        (issue) =>
          ((issue.path[0] === 'intensity_values' || issue.path[0] === 'weight_values') &&
            typeof issue.path[1] === 'number') ||
          issue.path[0] === 'reps',
      );
      const mismatch = parsed.error.issues.find(
        (issue) =>
          issue.code === 'custom' &&
          (issue.path[0] === 'intensity_values' || issue.path[0] === 'weight_values'),
      );
      const values = mismatch
        ? (detailed ? normalized : fields)[String(mismatch.path[0])]
        : undefined;
      if (invalidNumber) {
        const field = String(invalidNumber.path[0]);
        const entries = fields[field];
        const value: unknown = Array.isArray(entries)
          ? entries[Number(invalidNumber.path[1])]
          : entries;
        const sourceText =
          typeof value === 'string'
            ? cells.find(
                ([row, col, text]) =>
                  text === value.trim() && source_cells.some(([r, c]) => r === row && c === col),
              )?.[2]
            : undefined;
        if (detailed && field === 'reps') {
          unreadable.push({
            ...location(),
            reason: 'INVALID_REPS',
            detail: { value: sourceText ?? null },
          });
        } else if (field !== 'reps' && (sourceText || detailed)) {
          unreadable.push({
            ...location(),
            reason: 'INVALID_NUMBER',
            detail: {
              track: field === 'intensity_values' ? 'intensity' : 'weight',
              value: sourceText ?? null,
            },
          });
        } else {
          unreadable.push({ ...location(), reason: 'OTHER', detail: null });
        }
      } else if (mismatch && Array.isArray(values) && typeof fields.sets === 'number') {
        unreadable.push({
          ...location(),
          reason: 'SETS_VALUES_MISMATCH',
          detail: {
            track: mismatch.path[0] === 'intensity_values' ? 'intensity' : 'weight',
            sets: fields.sets,
            got: values.length,
          },
        });
      } else {
        const reason = parsed.error.issues.some((issue) => issue.path[0] === 'name')
          ? 'MISSING_NAME'
          : parsed.error.issues.some((issue) => issue.path[0] === 'sets')
            ? 'MISSING_SETS'
            : 'OTHER';
        unreadable.push({ ...location(), reason, detail: null });
      }
      return [];
    }),
  }));
  return { ...week, days, unreadable };
}
