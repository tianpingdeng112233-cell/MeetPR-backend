import { dayLabel, WEEK_LABEL } from './day-labels';
import { MAX_INPUT_CHARS } from './input';
import type { Cell, WeekInput, WeekResult } from './model';
import { boundaries } from './split-days';
import { numericList, parsedFields } from './validate-exercises';

const weightHeader = /^(?:重量(?:\(kg\))?|预期重量|weight|load)$/i;
const intensityHeader = /^(?:rpe|rir)$/i;
const nameHeader = /^(?:动作|动作名称|训练动作|训练项目|项目|exercise|movement)$/i;
const otherHeader =
  /^(?:序号|编号|no\.?|组数|次数|强度|实际重量|实际RPE|实际RIR|sets?|reps?|intensity|备注|notes?)$/i;

type Layout = ReturnType<typeof boundaries>;

function blockOf(layout: Layout, cell: Cell | [number, number]) {
  return layout ? layout.starts.filter((start) => cell[layout.axis] >= start.at).length : 1;
}

function isHeader(text: string) {
  return (
    nameHeader.test(text) ||
    weightHeader.test(text) ||
    intensityHeader.test(text) ||
    otherHeader.test(text)
  );
}

function byRow(cells: Cell[]) {
  const rows = new Map<number, Cell[]>();
  for (const cell of cells) {
    const row = rows.get(cell[0]);
    if (row) row.push(cell);
    else rows.set(cell[0], [cell]);
  }
  return rows;
}

function headerRows(rows: Map<number, Cell[]>) {
  return [...rows.entries()]
    .filter(([, row]) => row.some(([, , text]) => isHeader(text) && text !== '备注'))
    .sort(([a], [b]) => b - a);
}

// A cited day label may precede the actual source row. Prefer the exercise
// name, and use an unnamed source row only if it is unambiguous.
function sourceCell(rows: Map<number, Cell[]>, refs: [number, number][], name: string | null) {
  const candidates: Cell[] = [];
  for (const [r, c] of refs) {
    const cell = rows.get(r)?.find(([, col]) => col === c);
    if (!cell) continue;
    if (cell[2] === name) return cell;
    if (!dayLabel(cell[2]) && !WEEK_LABEL.test(cell[2]) && !isHeader(cell[2]))
      candidates.push(cell);
  }
  const first = candidates[0];
  if (!first || candidates.some(([r]) => r !== first[0])) return;
  // A name may have been translated to simplified Chinese. Only accept a
  // different spelling if there is just one possible name in the cited cells.
  const names = candidates.filter(([, , text]) => possibleName(text));
  return (
    rows.get(first[0])?.find(([, , text]) => text === name) ??
    (names.length > 1 ? undefined : (names[0] ?? first))
  );
}

const groupTitle = /^(?:热身|激活|主项|辅助|辅助项|力量|放松|拉伸|有氧|备注)\s*[:：]?$/;

function possibleName(text: string) {
  return (
    /^.{1,12}$/u.test(text) &&
    /\p{L}/u.test(text) &&
    !/[。.,，;；!?！？]/.test(text) &&
    !/^(?:注意|提示|说明)\s*[:：]/.test(text) &&
    text !== '休息' &&
    !groupTitle.test(text) &&
    !isHeader(text) &&
    !dayLabel(text) &&
    !WEEK_LABEL.test(text) &&
    !/^(?:\d+\s*(?:组|次|[x×*])|(?:rpe|rir)\s*\d)/i.test(text)
  );
}

function recoverOmittedNames(
  week: WeekResult,
  input: WeekInput,
  rows: Map<number, Cell[]>,
  layout: Layout,
) {
  const referenced = new Set<string>();
  for (const [r, c, title] of input.header_cells) {
    if (rows.get(r)?.some(([, col, text]) => col === c && text === title))
      referenced.add([r, c].join(':'));
  }
  const candidates = [...rows.values()].flatMap((row) =>
    row.length === 1 && row[0] && possibleName(row[0][2]) ? [row[0]] : [],
  );
  if (!candidates.length) return;
  // Use the actual source block, not the model's day number. Models may skip
  // rest days and an only_days retry may contain just the second day.
  function columnKey(cell: Cell) {
    const block = blockOf(layout, cell);
    return block ? [block, cell[1]].join(':') : undefined;
  }
  type Day = WeekResult['days'][number];
  const owners = new Map<string, Day | null>();
  function record(day: Day, name: string | null | undefined, refs: [number, number][]) {
    for (const ref of refs) referenced.add(ref.join(':'));
    if (!name) return;
    const cell = sourceCell(rows, refs, name);
    if (!cell || (cell[2] !== name && !possibleName(cell[2]))) return;
    const key = columnKey(cell);
    if (key) owners.set(key, !owners.has(key) || owners.get(key) === day ? day : null);
  }
  for (const day of week.days) {
    if (day.label) referenced.add(day.label.cell.join(':'));
    for (const exercise of day.exercises) record(day, exercise.name, exercise.source_cells);
    for (const item of week.unreadable)
      if (item.day_index === day.day_index) record(day, item.parsed?.name, item.source_cells);
  }
  for (const cell of candidates.sort((a, b) => a[0] - b[0])) {
    const [r, c, name] = cell;
    if (referenced.has([r, c].join(':'))) continue;
    const key = columnKey(cell);
    const day = key && owners.get(key);
    if (!day) continue;
    week.unreadable.push({
      day_index: day.day_index,
      weekday: day.weekday,
      source_cells: [[r, c]],
      reason: 'MISSING_SETS',
      detail: null,
      parsed: parsedFields({ name }),
    });
  }
}

export function recoverSourceRows(week: WeekResult, input: WeekInput): WeekResult {
  const rows = byRow(input.cells);
  const layout = boundaries(input);
  const headers = headerRows(rows);
  const fallback = headerRows(byRow(input.header_cells));
  const expansion = { remaining: MAX_INPUT_CHARS };
  for (const item of week.unreadable) {
    const parsed = item.parsed;
    if (item.reason !== 'MISSING_SETS' || !parsed) continue;
    const source = sourceCell(rows, item.source_cells, parsed.name);
    if (!source) continue;
    const [r] = source;
    const row = rows.get(r);
    let block = blockOf(layout, source);
    if (layout?.axis === 1 && !block) {
      // A shared name to the left identifies the row but not the day.
      const cited = new Set(
        item.source_cells
          .filter(([row]) => row === r)
          .map((ref) => blockOf(layout, ref))
          .filter((index) => index > 0),
      );
      if (cited.size !== 1) continue;
      block = [...cited][0] ?? 0;
    }
    // Shared column titles above the first day apply to every vertical block.
    // In a horizontal layout only columns from this day may supply values.
    const inColumns = (cell: Cell) => layout?.axis !== 1 || blockOf(layout, cell) === block;
    const local = headers.find(
      ([above, titles]) =>
        above < r &&
        titles.some(
          (cell) =>
            isHeader(cell[2]) &&
            (blockOf(layout, cell) === block ||
              (layout?.axis === 0 && blockOf(layout, cell) === 0)),
        ),
    );
    const header = local ?? fallback.find(([, titles]) => titles.some(inColumns));
    if (!row || !header) continue;
    for (const [, col, title] of header[1].filter(inColumns)) {
      const text = row.find(([, c]) => c === col)?.[2];
      if (!text) continue;
      if (weightHeader.test(title) && !parsed.weight_values?.length) {
        parsed.weight_values = numericList(text, expansion) ?? parsed.weight_values;
      }
      if (intensityHeader.test(title) && !parsed.intensity_values?.length) {
        const values = numericList(text, expansion);
        if (values) {
          parsed.intensity_values = values;
          parsed.intensity_kind = title.toLowerCase() === 'rir' ? 'rir' : 'rpe';
        }
      }
    }
  }
  recoverOmittedNames(week, input, rows, layout);
  return week;
}
