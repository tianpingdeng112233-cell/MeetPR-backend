import { dayLabel, WEEK_LABEL } from './day-labels';
import { normalizeDateCells } from './input';
import type { Cell, CellText, WeekInput, WeekResult } from './model';

type Day = WeekResult['days'][number];
export interface DayBlock {
  day: Day;
  cells: Cell[];
  monday: string | null;
}

type Label = CellText & NonNullable<ReturnType<typeof dayLabel>>;
interface Boundary {
  at: number;
  label?: CellText;
  paired?: CellText['cell'];
  weekday: number | null;
  monday: string | null;
}

function complementary(a: Label, b: Label) {
  if (a.kind === b.kind || a.kind === 'standalone' || b.kind === 'standalone') return false;
  return a.kind === 'ordinal' || b.kind === 'ordinal' || a.weekday === b.weekday;
}

function hasContent(cell: Cell) {
  return cell[2].trim() !== '' && cell[2] !== '休息';
}

// Try one direction of training days at a time. A second heading can be
// beside the first across the block, or immediately follow it along the axis.
function alignedStarts(labels: Label[], cells: Cell[], axis: 0 | 1) {
  const cross = axis === 0 ? 1 : 0;
  labels.sort((a, b) => a.cell[axis] - b.cell[axis] || a.cell[cross] - b.cell[cross]);
  const starts: Boundary[] = [];
  for (let i = 0; i < labels.length; i++) {
    const first = labels[i];
    if (!first || first.cell[cross] !== labels[0]?.cell[cross]) return;
    const at = first.cell[axis];
    const start: Boundary = {
      at,
      label: { cell: first.cell, text: first.text },
      weekday: first.weekday,
      monday: first.monday,
    };
    const next = labels[i + 1];
    if (next && complementary(first, next)) {
      const sameStrip = next.cell[axis] === at;
      if (!sameStrip && next.cell[cross] !== first.cell[cross]) return;
      // With just A1/B1 and exercises below A1, B1 is part of the header,
      // not a second (empty) training column. The transposed case is identical.
      const singlePair =
        labels.length === 2 &&
        cells.every(
          (c) => c[axis] <= at || (c[axis] === next.cell[axis] && c[cross] === next.cell[cross]),
        );
      const clear = sameStrip
        ? !cells.some(
            (c) =>
              c[axis] === at &&
              c[cross] > first.cell[cross] &&
              c[cross] < next.cell[cross] &&
              hasContent(c),
          )
        : // A heading with its own adjacent label starts a new day.
          labels[i + 2]?.cell[axis] !== next.cell[axis] &&
          !cells.some(
            (c) =>
              c[axis] >= at &&
              c[axis] < next.cell[axis] &&
              (c[axis] !== at || c[cross] !== first.cell[cross]) &&
              hasContent(c),
          );
      if (singlePair || clear) {
        start.paired = next.cell;
        start.weekday ??= next.weekday;
        start.monday ??= next.monday;
        i++;
      }
    }
    starts.push(start);
  }
  return starts.length <= 7 ? { axis, starts } : undefined;
}

export function boundaries(input: WeekInput): { axis: 0 | 1; starts: Boundary[] } | undefined {
  if (input.day_starts)
    return {
      axis: input.day_starts.axis === 'row' ? 0 : 1,
      starts: input.day_starts.at.map((at) => ({ at, weekday: null, monday: null })),
    };
  const labels = normalizeDateCells(input.cells).flatMap(([row, col, text], i) => {
    const header = dayLabel(text);
    return header
      ? [{ ...header, cell: [row, col] as [number, number], text: input.cells[i]?.[2] ?? text }]
      : [];
  });
  // A valid day can have two label cells. Apply the seven-day limit after pairing.
  const first = labels[0];
  if (!first || labels.length > 14) return;
  if (labels.every((label) => label.cell[1] === first.cell[1]))
    return alignedStarts(labels, input.cells, 0);
  if (labels.every((label) => label.cell[0] === first.cell[0]))
    return alignedStarts(labels, input.cells, 1);
  return alignedStarts(labels, input.cells, 0) ?? alignedStarts(labels, input.cells, 1);
}

export function splitDays(input: WeekInput): DayBlock[] {
  // Retries receive the original region again. Assign indices on the same
  // clipped cells as the first read, unless the coach supplied boundaries.
  const cells = input.day_starts
    ? input.cells
    : (findSecondWeek(input.cells)?.clipped ?? input.cells);
  const layout = boundaries({ ...input, cells });
  if (!layout) return [];
  const { axis, starts } = layout;
  const start = starts[0]?.at ?? Infinity;
  return starts.map(({ at, label, paired, weekday, monday }, i) => {
    const end = starts[i + 1]?.at ?? Infinity;
    const rest = !cells.some(
      (c) =>
        c[axis] >= at &&
        c[axis] < end &&
        (c[0] !== label?.cell[0] || c[1] !== label.cell[1]) &&
        (c[0] !== paired?.[0] || c[1] !== paired[1]) &&
        hasContent(c),
    );
    return {
      day: { day_index: i + 1, weekday, ...(label ? { label } : {}), rest, exercises: [] },
      monday,
      cells: cells.filter((c) => c[axis] < start || (c[axis] >= at && c[axis] < end)),
    };
  });
}

export function findSecondWeek(
  cells: Cell[],
): { evidence: CellText; clipped?: Cell[] } | undefined {
  const sorted = [...cells].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const [first, second] = sorted.filter((c) => WEEK_LABEL.test(c[2]));
  if (first && second) {
    const evidence: CellText = { cell: [second[0], second[1]], text: second[2] };
    const axis = first[0] === second[0] ? 1 : 0;
    // Only aligned headers at the leading edge justify discarding a whole strip.
    if (
      first[1 - axis] === second[1 - axis] &&
      first[axis] < second[axis] &&
      cells.every((c) => c[axis] >= first[axis])
    ) {
      return { evidence, clipped: cells.filter((c) => c[axis] < second[axis]) };
    }
    return { evidence };
  }
  let anchor: string | undefined;
  for (const [i, [row, col, text]] of normalizeDateCells(sorted).entries()) {
    const monday = dayLabel(text)?.monday;
    if (!monday) continue;
    if (anchor && anchor !== monday)
      return { evidence: { cell: [row, col], text: sorted[i]?.[2] ?? text } };
    anchor = monday;
  }
  return undefined;
}
