import { dayHeader, dayLabel, isoDate, monday, WEEK_LABEL } from './day-labels';
import { ordinalHeaders } from './day-cycles';
import { normalizeDateCells } from './input';
import { parsedFields } from './validate-exercises';
import type { Cell, CellText, Exercise, WeekResult } from './model';
import { PlanImportModelError } from './retry';

function suspect(): never {
  throw new PlanImportModelError('REGION_SUSPECT');
}

function dayBlocks(cells: Cell[], allowOrdinal: boolean, unmapped: [number, number][]) {
  const normalized = normalizeDateCells(cells);
  const anchors = new Set(
    normalized.flatMap(([, , text]) => {
      const date = isoDate(text);
      return date ? [monday(date)] : [];
    }),
  );
  // Template cycles need not coincide with a calendar week. Ambiguous headers
  // provide no authority to overwrite model hints or reject the whole week.
  if (anchors.size > 1) return undefined;
  const ordinal = allowOrdinal ? ordinalHeaders(cells) : undefined;
  const headers = ordinal
    ? ordinal.headers.map(({ row, col }) => ({ row, col, weekday: null, monday: null }))
    : normalized.flatMap(([row, col, text]) => {
        const header = dayHeader(text, [...anchors][0]);
        return header ? [{ row, col, ...header }] : [];
      });
  if (!ordinal && headers.some((header) => header.weekday === null)) return undefined;
  // An ambiguous label is a boundary, never evidence of a particular weekday.
  for (const [row, col] of unmapped) {
    if (headers.some((h) => h.row === row && h.col === col)) continue;
    headers.push({ row, col, weekday: null, monday: null });
  }
  headers.sort((a, b) => a.row - b.row || a.col - b.col);
  const first = headers[0];
  if (!first) return undefined;
  const horizontal = headers.length > 1 && headers.every((header) => header.row === first.row);
  const vertical = headers.every((header) => header.col === first.col);
  if (!horizontal && !vertical) return undefined;
  const known = headers.flatMap((header) => (header.weekday === null ? [] : [header.weekday]));
  if (new Set(known).size !== known.length) return undefined;
  const sorted = headers.sort((a, b) => (horizontal ? a.col - b.col : a.row - b.row));
  return {
    headers: sorted,
    locate: ([row, col]: [number, number]) => {
      if (row < first.row || col < first.col) return -1;
      return sorted.findIndex((header, index) => {
        const next = sorted[index + 1];
        return horizontal
          ? col >= header.col && (!next || col < next.col)
          : row >= header.row && (!next || row < next.row);
      });
    },
  };
}

const PRESCRIPTION = /(\d+(?:\.\d+)?)\s*(?:[*x×]\s*(\d+)|组(?:\s*[*x×]\s*(\d+))?)/gi;
const WEIGHT_LIST =
  /^\d+(?:\.\d+)?(?:\s*[*x×]\s*\d+)?(?:\s*\/\s*\d+(?:\.\d+)?(?:\s*[*x×]\s*\d+)?)+$/i;

function prescriptions(text: string, detailed: boolean) {
  return [...text.matchAll(PRESCRIPTION)].map((match) => {
    const reps = match[2] ?? match[3];
    const amrap = detailed && reps && text[match.index + match[0].length] === '+';
    return {
      sets: Number(match[1]),
      reps: amrap ? reps + '+' : reps,
      explicitSets: match[0].includes('组'),
    };
  });
}

// Consecutive identical prescriptions can be returned as a single exercise.
// Compare counts without expanding an untrusted number of sets.
function setRuns(items: { sets: number; reps: string | undefined }[]) {
  const runs: { sets: number; reps: string | undefined }[] = [];
  for (const { sets, reps } of items) {
    const last = runs.at(-1);
    if (last && last.reps === reps) last.sets += sets;
    else runs.push({ sets, reps });
  }
  return runs;
}

function sourcePrescriptions(text: string, exercise: Exercise, detailed: boolean) {
  const weights = new Set(exercise.weight_values.map(Number));
  // Slash-separated load/count lists are weights when each load is present in the output.
  // This avoids treating a slash-separated pair of genuine set prescriptions as weights.
  if (
    WEIGHT_LIST.test(text) &&
    text.split('/').every((part) => weights.has(Number(part.split(/[*x×]/i)[0])))
  )
    return [];
  if (/^(?:rpe|rir|强度|百分比)/i.test(text)) return [];
  return prescriptions(text, detailed).filter(({ sets, reps, explicitSets }) => {
    if (!Number.isInteger(sets)) return false;
    if (explicitSets) return true;
    if (sets === exercise.sets && (reps === undefined || reps === exercise.reps)) return true;
    const occurrences = exercise.weight_values.filter((value) => Number(value) === sets).length;
    // A standalone load*count must agree with the actual per-set weight repetitions.
    return occurrences === 0 || Number(reps) !== occurrences;
  });
}

function coveredWeightRepeats(pairs: { weight: number; reps: string }[], exercise: Exercise) {
  const counts = new Map<number, number>();
  for (const { weight, reps } of pairs) {
    counts.set(weight, (counts.get(weight) ?? 0) + Number(reps));
  }
  return (
    [...counts.values()].reduce((sum, count) => sum + count, 0) === exercise.sets &&
    [...counts].every(
      ([weight, count]) =>
        exercise.weight_values.filter((value) => Number(value) === weight).length === count,
    )
  );
}

export function groundExercises(
  week: WeekResult,
  cells: Cell[],
  blocks: ReturnType<typeof dayBlocks>,
  headerCells: Cell[],
  partial = false,
  detailed = false,
): WeekResult {
  // The leftmost candidate is selected within each day block, not across the whole row.
  const normalized = normalizeDateCells(cells);
  const noteLabel = /^(?:备注|说明|notes|反馈)$/i;
  const noteHeaders = [...headerCells, ...cells].filter(([, , text]) =>
    noteLabel.test(text.trim()),
  );
  const rowNumberHeaders = [...headerCells, ...cells].filter(([, , text]) =>
    /^(?:序号|编号|no\.?|#)$/i.test(text.trim()),
  );
  const firstPrescription = new Map<string, number>();
  for (const [row, col, text] of normalized) {
    if (
      dayHeader(text) ||
      rowNumberHeaders.some(([headerRow, headerCol]) => headerCol === col && headerRow < row) ||
      !/^(?:[\d\s.,+*/×x%<>=≤≥@~–—-]+|\d+\s*(?:组|次|kg|公斤).*|(?:rpe|rir)(?:\b|(?=[\d@<>=≤≥])).*)$/i.test(
        text,
      )
    )
      continue;
    const key = `${String(blocks?.locate([row, col]) ?? 0)}:${String(row)}`;
    firstPrescription.set(key, Math.min(firstPrescription.get(key) ?? Infinity, col));
  }
  const names = new Map<string, Cell>();
  for (const cell of normalized) {
    const [row, col, text] = cell;
    const block = blocks?.locate([row, col]) ?? 0;
    if (
      block < 0 ||
      dayHeader(text) ||
      (detailed && (dayLabel(text) || WEEK_LABEL.test(text))) ||
      text === '休息' ||
      !/\p{L}/u.test(text) ||
      /^(?:[\d\s.+*/×x%<>=≤≥@-]+|\d+\s*组.*|(?:rpe|rir)(?:\b|(?=[\d@<>=≤≥])).*)$/i.test(text)
    )
      continue;
    const key = `${String(block)}:${String(row)}`;
    if (
      noteLabel.test(text.trim()) ||
      noteHeaders.some(([headerRow, headerCol]) => headerCol === col && headerRow < row) ||
      col > (firstPrescription.get(key) ?? Infinity)
    )
      continue;
    const previous = names.get(key);
    if (!previous || col < previous[1]) names.set(key, cell);
  }
  const unreadable = [...week.unreadable];
  const days = week.days.map((day) => ({
    ...day,
    exercises: day.exercises.filter((exercise) => {
      const refs = new Set(
        exercise.source_cells.map(([row, col]) => `${String(row)}:${String(col)}`),
      );
      // A label can also be cited as a source. Exclude only a heading row
      // from name checks, never a row with a prescription or any weight evidence.
      // In legacy grounding, labels are output metadata only.
      const label = partial ? day.label?.cell : undefined;
      const heading =
        label &&
        !firstPrescription.has(`${String(blocks?.locate(label) ?? 0)}:${String(label[0])}`);
      const nameSources = heading
        ? exercise.source_cells.filter(([r, c]) => r !== label[0] || c !== label[1])
        : exercise.source_cells;
      const coveredNames = [...names.values()].filter(
        ([row, col]) =>
          refs.has(`${String(row)}:${String(col)}`) &&
          !(heading && row === label[0] && col === label[1]),
      );
      const nameRow =
        coveredNames.find(([, , name]) => name === exercise.name)?.[0] ??
        Math.min(...nameSources.map(([row]) => row));
      const sources = cells.filter(([row, col]) => refs.has(`${String(row)}:${String(col)}`));
      if (detailed) sources.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const written = sources.flatMap(([, , text]) =>
        sourcePrescriptions(text, exercise, detailed),
      );
      const structured = written.findIndex(
        ({ sets, reps }) =>
          sets === exercise.sets && (reps === undefined || reps === exercise.reps),
      );
      const noted = prescriptions(exercise.note, detailed);
      // An explicit group series is evidence even if the model silently
      // dropped the later segments. Count siblings citing the same source.
      const explicitSeries =
        detailed &&
        written.length > 1 &&
        written.every((p) => p.explicitSets && p.reps !== undefined);
      const siblings = explicitSeries
        ? day.exercises.filter(
            (item) =>
              item.name === exercise.name &&
              item.source_cells.some(([r, c]) =>
                sources.some(([row, col, text]) => row === r && col === c && text.includes('组')),
              ),
          )
        : [];
      const coveredRuns = setRuns(siblings);
      const unstructuredSets = explicitSeries
        ? setRuns(written).some(
            ({ sets, reps }, i) => coveredRuns[i]?.sets !== sets || coveredRuns[i].reps !== reps,
          )
        : written.length > 1 &&
          written.reduce((sum, token) => sum + token.sets, 0) > exercise.sets &&
          written.some(
            (token, index) =>
              index !== structured &&
              noted.some((note) => note.sets === token.sets && note.reps === token.reps),
          );
      // Interpret complete weight x reps cells only when one segment agrees
      // with the structured output, avoiding ordinary weight-repeat notation.
      const pairCells = cells
        .filter(
          ([row, col, text]) =>
            refs.has(`${String(row)}:${String(col)}`) &&
            /^\d+(?:\.\d+)?\s*[*x×]\s*\d+\+?(?:\s*\/\s*\d+(?:\.\d+)?\s*[*x×]\s*\d+\+?)*$/i.test(
              text,
            ),
        )
        .filter(([, , text]) => {
          const single = /^(\d+(?:\.\d+)?)\s*[*x×]\s*(\d+\+?)$/i.exec(text);
          if (!single) return true;
          // A separate sets x reps cell is not a weight x reps pair.
          const siblings = day.exercises.filter((item) => item.name === exercise.name);
          return (
            !siblings.some((item) => item.sets === Number(single[1]) && item.reps === single[2]) ||
            siblings.some((item) =>
              item.weight_values.some((value) => Number(value) === Number(single[1])),
            )
          );
        })
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const pairs = pairCells.flatMap(([, , text]) =>
        [...text.matchAll(/(\d+(?:\.\d+)?)\s*[*x×]\s*(\d+\+?)/gi)].map((match) => ({
          weight: Number(match[1]),
          reps: match[2] ?? '',
        })),
      );
      const segments = day.exercises.filter(
        (item) =>
          item.name === exercise.name &&
          item.source_cells.some(([r, c]) =>
            pairCells.some(([row, col]) => r === row && c === col),
          ),
      );
      const covered = segments.flatMap((item) =>
        item.weight_values.map((weight) => ({ weight: Number(weight), reps: item.reps })),
      );
      const unsplitPairs =
        pairs.length > 1 &&
        !coveredWeightRepeats(pairs, exercise) &&
        pairs.some(
          (pair) =>
            pair.reps === exercise.reps &&
            exercise.weight_values.some((weight) => Number(weight) === pair.weight),
        ) &&
        pairs.some(
          (pair, index) =>
            covered[index]?.weight !== pair.weight || covered[index].reps !== pair.reps,
        );

      if (
        unstructuredSets ||
        unsplitPairs ||
        (new Set(nameSources.map(([row]) => row)).size > 1 &&
          coveredNames.some(([row, , name]) => row !== nameRow && name !== exercise.name))
      ) {
        const location = {
          day_index: day.day_index,
          weekday: day.weekday,
          source_cells: exercise.source_cells,
          ...(detailed ? { parsed: parsedFields(exercise) } : {}),
        };
        if (detailed && coveredNames.length > 1) {
          const names: CellText[] = coveredNames
            .sort((a, b) => a[0] - b[0])
            .map(([r, c, text]) => ({ cell: [r, c], text }));
          unreadable.push({ ...location, reason: 'MERGED_ROWS', detail: { names, exercises: [] } });
        } else if (detailed && (unsplitPairs || unstructuredSets)) {
          const segments = unsplitPairs
            ? pairs.map(({ weight, reps }) => ({ sets: 1, reps, weight: String(weight) }))
            : written.map(({ sets, reps }) => ({ sets, reps: reps ?? '', weight: null }));
          unreadable.push({ ...location, reason: 'UNSPLIT_SETS', detail: { segments } });
        } else unreadable.push({ ...location, reason: 'OTHER', detail: null });
        return false;
      }
      return true;
    }),
  }));
  return { ...week, days, unreadable };
}

export function groundWeek(
  week: WeekResult,
  cells: Cell[],
  headerCells: Cell[] = [],
  mode: 'standard' | 'regroup' | 'partial' = 'standard',
  detailed = false,
): WeekResult {
  const regroupDays = mode === 'regroup';
  const partial = mode === 'partial' && week.days.some((day) => day.weekday !== null);
  const unmapped = new Set(
    week.days.filter((day) => partial && day.weekday === null).map((day) => day.day_index),
  );
  const boundaries = week.days.flatMap((day) =>
    unmapped.has(day.day_index) && day.label ? [day.label.cell] : [],
  );
  const candidateBlocks = dayBlocks(cells, regroupDays, boundaries);
  const locations = [
    ...week.days.flatMap((day) => (unmapped.has(day.day_index) ? [] : day.exercises)),
    ...week.unreadable.filter((item) => !unmapped.has(item.day_index)),
  ];
  const blocks =
    candidateBlocks &&
    !locations.some((item) => item.source_cells.some((ref) => candidateBlocks.locate(ref) < 0))
      ? candidateBlocks
      : undefined;
  // Recovery needs positive source evidence for every exercise; normal grounding
  // retains its existing fallback when a sheet has no unambiguous day layout.
  if (
    regroupDays &&
    (!blocks ||
      locations.some(
        (item) =>
          item.source_cells.length === 0 ||
          !item.source_cells.some(([row, col]) => cells.some(([r, c]) => r === row && c === col)),
      ))
  )
    return suspect();
  // Sibling prescriptions may have been split across model days. Recovery must
  // assemble their source day before checking the collective coverage.
  if (!regroupDays) week = groundExercises(week, cells, blocks, headerCells, partial, detailed);
  // Empty model slots have no source evidence; the importer fills absent weekdays as rest.
  const diagnosedDays = new Set(week.unreadable.map((item) => item.day_index));
  week = {
    ...week,
    days: week.days.filter((day) => day.exercises.length > 0 || diagnosedDays.has(day.day_index)),
  };
  if (!blocks) return week;
  const mondays = new Set(
    blocks.headers.flatMap((header) => (header.monday ? [header.monday] : [])),
  );
  if (mondays.size > 1) return suspect();
  const unreadable = week.unreadable.map((item) => ({ ...item }));
  const dayIndices = week.days.map((day) => {
    if (unmapped.has(day.day_index)) return new Set<number>();
    const locations = [
      ...day.exercises,
      ...unreadable.filter((item) => item.day_index === day.day_index),
    ];
    return new Set(locations.flatMap((item) => item.source_cells.map(blocks.locate)));
  });
  const regroup = regroupDays || dayIndices.some((indices) => indices.size > 1);
  if (regroup) {
    const groups = new Map<number, WeekResult['days'][number]>();
    const order = blocks.headers.map((_, index) => index);
    const fixedBlocks = new Map<number, number>();
    for (const [i, day] of week.days.entries()) {
      if (!unmapped.has(day.day_index)) continue;
      let block = day.label ? blocks.locate(day.label.cell) : -1;
      if (blocks.headers[block]?.weekday !== null || groups.has(block)) {
        // No reliable boundary. Keep this day intact before the next mapped day.
        block = order.length;
        const next = dayIndices.slice(i + 1).find((indices) => indices.size > 0);
        order.splice(next ? order.indexOf(Math.min(...next)) : order.length, 0, block);
      }
      fixedBlocks.set(day.day_index, block);
      groups.set(block, { ...day, day_index: block + 1, exercises: [] });
    }
    const locate = (source: [number, number][], dayIndex: number) => {
      const fixed = fixedBlocks.get(dayIndex);
      const indices = new Set(fixed === undefined ? source.map(blocks.locate) : [fixed]);
      const index = [...indices][0];
      if (indices.size !== 1 || index === undefined || index < 0) return suspect();
      let group = groups.get(index);
      if (!group) {
        const header = blocks.headers[index];
        if (!header || (mode === 'standard' && header.weekday === null)) return suspect();
        const label = week.days.find(
          (day) => day.label && blocks.locate(day.label.cell) === index,
        )?.label;
        group = {
          day_index: index + 1,
          weekday: header.weekday,
          rest: false,
          exercises: [],
          ...(label ? { label } : {}),
        };
        groups.set(index, group);
      }
      return group;
    };
    for (const day of week.days) {
      for (const exercise of day.exercises)
        locate(exercise.source_cells, day.day_index).exercises.push(exercise);
    }
    for (const item of unreadable) {
      const group = locate(item.source_cells, item.day_index);
      item.day_index = group.day_index;
      item.weekday = group.weekday;
    }
    const days = order.flatMap((index) => groups.get(index) ?? []);
    if (partial && days.length > 7) throw new PlanImportModelError('BAD_OUTPUT');
    if (
      !partial &&
      !days.every((day) => day.weekday === null) &&
      new Set(days.map((day) => day.weekday)).size !== days.length
    )
      return suspect();
    const indices = new Map(days.map((day, index) => [day.day_index, index + 1]));
    for (const item of unreadable) item.day_index = indices.get(item.day_index) ?? item.day_index;
    const regrouped = {
      ...week,
      start_date: [...mondays][0] ?? week.start_date,
      days: days.map((day, index) => ({ ...day, day_index: index + 1 })),
      unreadable,
    };
    return regroupDays ? groundExercises(regrouped, cells, blocks, headerCells) : regrouped;
  }
  const days = week.days.map((day, index) => {
    const indices = dayIndices[index] ?? new Set<number>();
    if (indices.has(-1)) return suspect();
    const block = blocks.headers[[...indices][0] ?? -1];
    const weekday = block?.weekday ?? day.weekday;
    for (const item of unreadable) if (item.day_index === day.day_index) item.weekday = weekday;
    return { ...day, weekday };
  });
  if (
    !partial &&
    !(
      days.every((day) => day.weekday === null) ||
      (days.every((day) => day.weekday !== null) &&
        new Set(days.map((day) => day.weekday)).size === days.length)
    )
  )
    return suspect();
  return { ...week, start_date: [...mondays][0] ?? week.start_date, days, unreadable };
}
