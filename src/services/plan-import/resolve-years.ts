import { localCalendarDate } from '../../utils/date';
import { isoDate, monday } from './day-labels';
import { normalizeDateCells } from './input';
import {
  calendarPosition,
  type CalendarWeek,
  type WrittenDate,
  weekEvidence,
  dayMs,
  inYear,
  matchesWeek,
  vouched,
  weeksApart,
  validLeapDay,
  nearestYear,
  weekMs,
  yearChanged,
} from './date-headings';
export type { CalendarWeek };

export function importToday(now = new Date()) {
  return localCalendarDate(now, 'Asia/Shanghai');
}

interface Years {
  from: number;
  to: number;
}

// 「2027 冬训」 or 「2026-2027 冬训」. Years further apart name more than one plan.
function titleYears(weeks: CalendarWeek[]): Years | undefined {
  const headers = new Set(weeks.map((w) => w.header_cells ?? []));
  const years = [
    ...new Set(weeks.map((w) => w.sheet ?? '')),
    ...[...headers].flatMap((cells) => normalizeDateCells(cells).map((cell) => cell[2])),
  ]
    .flatMap((text) => text.match(/(?<![\da-z])20\d\d(?![\da-z])/gi) ?? [])
    .map(Number);
  const from = Math.min(...years);
  const to = Math.max(...years);
  return years.length && to - from <= 1 ? { from, to } : undefined;
}

type Evidence = ReturnType<typeof weekEvidence>;
interface Plan {
  weeks: { index: number; week: CalendarWeek; evidence: Evidence }[];
  title: Years | undefined;
  fullDates: WrittenDate[];
}

function readPlans(weeks: CalendarWeek[], today: string) {
  const blocks = new Map<number | undefined, Plan['weeks']>();
  for (const [index, week] of weeks.entries()) {
    const block = blocks.get(week.block) ?? [];
    block.push({ index, week, evidence: weekEvidence(week, today) });
    blocks.set(week.block, block);
  }
  return [...blocks.values()].map(
    (block): Plan => ({
      weeks: block,
      title: titleYears(block.map((w) => w.week)),
      fullDates: [...new Set(block.map((w) => w.week.fullDates ?? []))].flat(),
    }),
  );
}

function writesYear({ weeks, title, fullDates }: Plan) {
  return (
    title !== undefined ||
    fullDates.length > 0 ||
    weeks.some(({ evidence: { source } }) =>
      [source?.first, source?.last].some((d) => d?.year !== undefined),
    )
  );
}

// Whether the sheet's full dates or its title already agree with the model's year.
function trusted(start_date: string | null, { title, fullDates }: Plan) {
  if (!start_date) return false;
  const time = Date.parse(start_date);
  const inTitle =
    title !== undefined &&
    time >= Date.UTC(title.from, 0, 1) - 60 * dayMs &&
    time < Date.UTC(title.to + 1, 0, 1);
  return inTitle || vouched(start_date, fullDates);
}

function entryFor({ week, index, evidence }: Plan['weeks'][number], plan: Plan) {
  const { source, hasLeapDay } = evidence;
  const model = week.start_date;
  if (!source) return;
  const { first, last, labelled } = source;
  const { md } = first;
  const end = last?.year === undefined ? undefined : inYear(last.md, last.year);
  const year = first.year ?? (end ? nearestYear(md, end) : undefined);
  const chosen = year ?? (week.hint ? nearestYear(md, week.hint) : undefined);
  const fixedDate = chosen === undefined ? undefined : isoDate(inYear(md, chosen));
  if (chosen !== undefined && (!fixedDate || !validLeapDay(hasLeapDay, inYear(md, chosen)))) return;
  const settled = first.full || trusted(model, plan);
  const fixed = settled ? model : fixedDate ? monday(fixedDate) : undefined;
  // A bare 1/4 the model did not call a date needs its neighbours to agree.
  const bare = !model && !labelled;
  return {
    index,
    model,
    md,
    hasLeapDay,
    fixed,
    chosen,
    bare,
    hint: week.hint,
    writable: !settled,
  };
}
type Entry = NonNullable<ReturnType<typeof entryFor>>;

function floatingDates(entries: Entry[], today: string, title: Years | undefined) {
  let previous = today;
  const relative = entries.map((entry) => {
    previous = inYear(entry.md, nearestYear(entry.md, previous));
    return { entry, date: previous };
  });
  const sorted = relative.map((r) => r.date).sort();
  const first = sorted[0];
  const last = sorted.at(-1);
  if (!first || !last) return [];
  const thisYear = Number(today.slice(0, 4));
  const { from, to } = title ?? { from: thisYear, to: thisYear };
  const lastDay = new Date(calendarPosition(last) + 6 * dayMs).getUTCFullYear();
  const low = from - lastDay;
  const high = to - Number(first.slice(0, 4));
  const shift = (date: string, years: number) =>
    inYear(date.slice(5), Number(date.slice(0, 4)) + years);
  let best = Infinity;
  let offset = 0;
  for (let n = low - 1; n <= high + 1; n++) {
    if (title !== undefined && (n < low || n > high)) continue;
    const firstDate = shift(first, n);
    const lastDate = shift(last, n);
    // Invalid leap days are removed before this provisional span is used.
    const score = Math.max(
      0,
      calendarPosition(firstDate) - Date.parse(today),
      Date.parse(today) - calendarPosition(lastDate) - 6 * dayMs,
    );
    if (score <= best) {
      best = score;
      offset = n;
    }
  }
  return relative.map(({ entry, date }) => ({ entry, date: shift(date, offset) }));
}

// A bare 1/4 the model did not call a date counts once a neighbour or the outline agrees.
function confirmed(entry: Entry, sure: Entry[]) {
  if (!entry.bare || (entry.hint && matchesWeek(entry.md, entry.hint))) return true;
  const gap = (e: Entry) => Math.abs(e.index - entry.index);
  const nearest = Math.min(...sure.map(gap));
  return sure.some((e) => gap(e) === nearest && weeksApart(e.md, entry.md, nearest));
}

function datedChanges(all: Entry[], today: string, title: Years | undefined) {
  const changes = new Map<number, string>();
  const sure = all.filter((e) => !e.bare);
  let entries = all.filter((e) => confirmed(e, sure));
  function record(entry: Entry, date: string) {
    if (!entry.writable) return;
    // Keep the model's own choice of first day whenever it already contains the date.
    const lead = entry.model ? (Date.parse(date) - Date.parse(entry.model)) / dayMs : NaN;
    if (!(lead >= -1 && lead < 7)) changes.set(entry.index, monday(new Date(date)));
  }
  if (!entries.some((e) => e.writable)) return changes;
  const anchor = entries.findIndex((e) => e.fixed);
  const reference = entries[anchor]?.fixed;
  if (reference) {
    function walk(ordered: Entry[], reference: string) {
      for (const entry of ordered) {
        const date = inYear(entry.md, entry.chosen ?? nearestYear(entry.md, reference));
        if (!validLeapDay(entry.hasLeapDay, date)) continue;
        reference = entry.fixed ?? date;
        record(entry, date);
      }
    }
    walk(entries.slice(anchor), reference);
    walk(entries.slice(0, anchor).reverse(), reference);
    return changes;
  }

  while (entries.some((e) => e.writable)) {
    const dates = floatingDates(entries, today, title);
    const usable = dates.filter(({ entry, date }) => validLeapDay(entry.hasLeapDay, date));
    if (usable.length === entries.length) {
      for (const { entry, date } of usable) record(entry, date);
      break;
    }
    entries = usable.map((row) => row.entry);
  }
  return changes;
}

function planChanges(plan: Plan, today: string) {
  const { weeks } = plan;
  const entries = weeks.flatMap((week) => entryFor(week, plan) ?? []);
  const changes = datedChanges(entries, today, plan.title);
  if (!changes.size) return changes;

  const dated = weeks.flatMap(({ evidence }, i) => (evidence.hasDateText ? [i] : []));
  let next = 0;
  for (const [i, { week, index }] of weeks.entries()) {
    if (dated[next] === i) {
      next++;
      continue;
    }
    if (!week.start_date || trusted(week.start_date, plan)) continue;
    const before = dated[next - 1] ?? -Infinity;
    const after = dated[next] ?? Infinity;
    const nearest = weeks[i - before <= after - i ? before : after];
    const model = nearest?.week.start_date;
    const start = nearest && changes.get(nearest.index);
    if (!model || !start || !yearChanged(start, model)) continue;
    const delta = Date.parse(week.start_date) - Date.parse(model);
    if (delta % weekMs === 0 && Math.abs(delta) <= 183 * dayMs)
      changes.set(index, new Date(Date.parse(start) + delta).toISOString().slice(0, 10));
  }
  return changes;
}

// Where the model puts a whole sheet, going by the year most of its weeks agree on.
function modelDates(plan: Plan, today: string) {
  const entries = plan.weeks.flatMap((week) => entryFor(week, plan) ?? []);
  const read = entries.flatMap((entry) => (entry.model ? [{ ...entry, model: entry.model }] : []));
  if (!read.length) return plan.weeks.flatMap(({ week }) => week.start_date ?? []);
  const year = (date: string) => Number(date.slice(0, 4));
  const relative = floatingDates(entries, today, undefined);
  const shifts = relative.flatMap(({ entry, date }) =>
    entry.model ? [nearestYear(entry.md, entry.model) - year(date)] : [],
  );
  const votes = (shift: number) => shifts.filter((s) => s === shift).length;
  const shift = shifts.reduce((best, s) => (votes(s) > votes(best) ? s : best), 0);
  const written = relative.map(({ entry, date }) => inYear(entry.md, year(date) + shift));
  // Often only the first week is dated. The weeks the model counted on from it belong too.
  const counted = plan.weeks
    .flatMap(({ week, evidence }) => (evidence.hasDateText ? [] : (week.start_date ?? [])))
    .filter((a) =>
      written.some((b) => Math.abs(calendarPosition(a) - calendarPosition(b)) <= 183 * dayMs),
    );
  return [...written, ...counted];
}

export function resolveYears(weeks: CalendarWeek[], today: string) {
  const plans = readPlans(weeks, today);
  const changes = new Map<number, string>();
  const known: string[] = [];
  function settle(plan: Plan) {
    for (const [index, start] of planChanges(plan, today)) changes.set(index, start);
    known.push(
      ...plan.fullDates.map((d) => d.date),
      ...plan.weeks.flatMap(({ week, index }) => changes.get(index) ?? week.start_date ?? []),
    );
  }
  for (const plan of plans.filter(writesYear)) settle(plan);

  // W2 to W4, or 2月 and 3月, carry on from a sheet that names its year. The model is
  // right about them when it puts them beside it. The order of the sheets says nothing.
  let open = plans.filter((plan) => !writesYear(plan));
  for (let before = -1; before !== open.length; ) {
    before = open.length;
    open = open.filter((plan) => {
      const dates = modelDates(plan, today);
      const beside = dates.some((a) =>
        known.some((b) => Math.abs(calendarPosition(a) - calendarPosition(b)) < 49 * dayMs),
      );
      if (beside) settle({ ...plan, fullDates: dates.map((date) => ({ date, race: false })) });
      return !beside;
    });
  }
  // Sheets that never mention a year form one sequence of their own.
  settle({ weeks: open.flatMap((plan) => plan.weeks), title: undefined, fullDates: [] });
  return changes;
}
