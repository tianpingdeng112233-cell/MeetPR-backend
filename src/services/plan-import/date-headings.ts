import { dayHeader, isoDate, weekdayWord } from './day-labels';
import { normalizeDateCells } from './input';
import type { Cell, WeekResult } from './model';

// 「W11/12」 is progress through twelve weeks, not W1 on January 12.
const ordinal = /day\s*\d+(?!\d|\s*[/.])|第\s*\d+\s*天/i;
const words = [
  ordinal.source,
  weekdayWord.source,
  /(?:week|w|d)\s*\d+(?!\d|\s*[/.])|第\s*\d+\s*周|开始|日期|起始|训练日/i.source,
].join('|');
const padding = `(?:${words}|[\\s()（）])*`;
const date =
  /(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{2}[./]\d{1,2}[./]\d{1,2}|(?:\d{4}年|\d{2}年)?\d{1,2}月\d{1,2}日?|\d{1,2}[./]\d{1,2})/;
const endpointPattern = `${padding}(${date.source})${padding}`;
const heading = new RegExp(`^${endpointPattern}(?:[-–—~～至到]${endpointPattern})?$`, 'i');
const labelOnly = new RegExp(`^${padding}$`, 'i');
const labelWord = new RegExp(words, 'i');
const startsWithDate = new RegExp(`^\\s*${date.source}`);
// Columns of sets, reps and loads. A lone 3/5 below one continues the row above.
const loadHeading =
  /组|組|次|下数|下數|重量|负重|负荷|公斤|强度|kg|rpe|rir|sets?\b|reps?\b|load|weight/i;
const writtenWeekday =
  /^[\s(（]*[一二三四五六日][\s)）]*$|(?:[周週]|星期|礼拜|禮拜)\s*[一二三四五六日天]|[(（]\s*[一二三四五六日]\s*[)）]|\b(?:mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i;
// 「週二」, 「周 二」 and a lone 「二」 all name Tuesday.
export function weekdayIn(text: string) {
  const word = writtenWeekday
    .exec(text)?.[0]
    .replace(/[\s()（）]/g, '')
    .replace(/週|礼拜|禮拜/, '周');
  if (!word) return undefined;
  const name = /^[a-z]/i.test(word) ? word.slice(0, 3) : word.length === 1 ? `周${word}` : word;
  return dayHeader(name)?.weekday ?? undefined;
}
const ditto = /^(?:同上|同前|休息|rest|off)$/i;
const cellKey = (row: number, col: number) => [row, col].join(',');

function monthDay(m: string, d: string) {
  return m.padStart(2, '0') + '-' + d.padStart(2, '0');
}

function shortYear(text: string, current: number) {
  const y = current + ((Number(text) - (current % 100) + 150) % 100) - 50;
  return Math.abs(y - current) <= 5 ? y : undefined;
}

function endpoint(text: string, current: number) {
  const separators = text.match(/[-./]/g);
  if (separators?.length === 2 && separators[0] !== separators[1]) return;
  const parts = text.match(/\d+/g) ?? [];
  const [m, d] = parts.slice(-2);
  if (!m || !d) return;
  const md = monthDay(m, d);
  const prefix = parts.length === 3 ? parts[0] : undefined;
  const short = prefix?.length === 2;
  const year = short ? shortYear(prefix, current) : prefix ? Number(prefix) : undefined;
  if (short && year === undefined) return;
  if (!isoDate(inYear(md, year ?? 2000))) return;
  return { md, year, full: prefix?.length === 4 };
}

type Endpoint = NonNullable<ReturnType<typeof endpoint>>;
interface Heading {
  first: Endpoint;
  last?: Endpoint;
  key: string;
  inColumn: boolean;
  dayOnly: boolean;
  labelled: boolean;
}

function recognize(text: string, year: number) {
  const compact = text.replace(/(?<=\d)\s+(?=[/.月日年-])|(?<=[/.月年-])\s+(?=\d)/g, '');
  const bare = compact.replace(
    /(?<=[\d日])\s*[(（](?!\s*(?:kg|lbs?|公斤|千克|磅|斤|组|次|秒|分)[\p{L}\s]*[)）])[\p{L}\s]+[)）]$/iu,
    '',
  );
  const match = heading.exec(bare);
  const start = match?.[1];
  if (!start) return;
  const end = match[2];
  const first = endpoint(start, year);
  const last = end ? endpoint(end, year) : undefined;
  if (!first || (end && !last)) {
    const decimal = /^\d+\.\d+$/;
    if ((!first && decimal.test(start)) || (end && !last && decimal.test(end))) return;
    return { invalid: true as const };
  }
  const decorations = bare.replace(start, '').replace(ordinal, '');
  const dayOnly = !end && !writtenWeekday.test(compact) && /^[\s()（）]*$/.test(decorations);
  const decimal = /^\d+\.\d+$/.test(start);
  return { first, last, dayOnly, decimal };
}

// Rows of dates under each 「日期」 heading, and the other text heading every column.
function readColumns(cells: Cell[], year: number) {
  const dated = new Map<number, Set<number>>();
  const texts = new Map<number, number>();
  const loads = new Map<number, number>();
  // 「周次」 columns count 1/12, 2/12 and so on.
  const counts = new Set<number>();
  const open = new Set<number>();
  // 「日期 | 2026-02-02」 labels one value. It does not head a column.
  const values = new Set(cells.flatMap((c) => (writtenDates([c]).length ? [c[0]] : [])));
  for (const [row, col, text] of [...cells].sort((a, b) => a[0] - b[0])) {
    if (/^(?:日期|date)$/i.test(text.replace(/\s+/g, ''))) {
      if (values.has(row)) continue;
      open.add(col);
      dated.set(col, dated.get(col) ?? new Set());
    } else if (/^(?:周次|训练日|星期)$/.test(text.trim())) {
      open.delete(col);
      if (text.trim() === '周次') counts.add(col);
    } else if (recognize(text, year)?.first) {
      if (open.has(col)) dated.get(col)?.add(row);
    } else if (/\p{L}/u.test(text) && !labelOnly.test(text) && !startsWithDate.test(text)) {
      if (!ditto.test(text.trim())) open.delete(col);
      texts.set(col, Math.min(texts.get(col) ?? Infinity, row));
      if (loadHeading.test(text)) loads.set(col, Math.min(loads.get(col) ?? Infinity, row));
    }
  }
  return { dated, texts, loads, counts };
}

export function dateContext(cells: Cell[], today: string, headers: Cell[] = []) {
  const rows = new Map<
    number,
    { single: boolean; body: boolean; labelled: boolean; numbered: boolean; weekday: boolean }
  >();
  const year = Number(today.slice(0, 4));
  for (const [row, , text] of normalizeDateCells(cells)) {
    const previous = rows.get(row);
    const label = labelOnly.test(text);
    rows.set(row, {
      single: !previous,
      body: previous?.body === true || (!label && !recognize(text, year)?.first),
      labelled: previous?.labelled === true || label,
      numbered: previous?.numbered === true || (label && /\d/.test(text)),
      weekday: previous?.weekday === true || writtenWeekday.test(text),
    });
  }
  return { rows, ...readColumns(normalizeDateCells([...headers, ...cells]), year) };
}

function dateHeadings(cells: Cell[], today: string, context: ReturnType<typeof dateContext>) {
  const { rows, dated, texts, loads, counts } = context;
  const current = Number(today.slice(0, 4));
  const headings: Heading[] = [];
  let invalid = false;
  for (const [row, col, text] of normalizeDateCells(cells)) {
    const parsed = recognize(text, current);
    if (!parsed) continue;
    const line = rows.get(row);
    if (parsed.invalid) {
      invalid ||= line?.single === true;
      continue;
    }
    const { first, last, dayOnly, decimal } = parsed;
    const inColumn = dated.get(col)?.has(row) === true;
    const sure = inColumn || labelWord.test(text);
    if (!sure && line?.body && (!first.full || (last && !last.full))) continue;
    // A lone 2.5 is a load far more often than February 5.
    if (!sure && decimal) continue;
    const continued =
      counts.has(col) || (line?.numbered !== true && row > (loads.get(col) ?? Infinity));
    if (!sure && !first.full && !text.includes('月') && continued) continue;
    headings.push({
      first,
      ...(last ? { last } : {}),
      key: cellKey(row, col),
      inColumn,
      dayOnly: dayOnly && line?.weekday !== true,
      labelled:
        sure ||
        text.includes('月') ||
        (line?.labelled === true && row < (texts.get(col) ?? Infinity)),
    });
  }
  return { headings, hasDateText: invalid || headings.length > 0, invalid };
}

// Select the calendar year before validating February 29 in that year.
// February 28 gives an ordering position in a common year, never an output date.
export function calendarPosition(date: string) {
  return (isoDate(date) ?? new Date(date.slice(0, 4) + '-02-28T00:00:00Z')).getTime();
}
export function nearestYear(md: string, reference: string) {
  const year = Number(reference.slice(0, 4));
  const target = calendarPosition(reference);
  const distance = (y: number) => Math.abs(calendarPosition(inYear(md, y)) - target);
  return [year, year + 1, year - 1].reduce((best, y) => (distance(y) < distance(best) ? y : best));
}

export interface WrittenDate {
  date: string;
  race: boolean;
}

// Dates written in full anywhere, such as 「开始日期：2026-03-09」 or an Excel date.
export function writtenDates(cells: Cell[]): WrittenDate[] {
  const races = cells.filter((c) => /赛|賽|meet|comp|race/i.test(c[2]));
  return normalizeDateCells(cells).flatMap(([row, col, text]) =>
    [...text.matchAll(/(?<!\d)(20\d\d)\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})(?!\d)/g)]
      .map(([, y = '', m = '', d = '']) => `${y}-${monthDay(m, d)}`)
      .filter((date) => isoDate(date))
      .map((date) => ({
        date,
        race: races.some(([r, c]) => r === row || (c === col && r === row - 1)),
      })),
  );
}

// A plan runs up to its race and on from any other date near its start.
export function vouched(model: string, dates: WrittenDate[] = []) {
  return dates.some(({ date, race }) => {
    const days = (Date.parse(model) - Date.parse(date)) / dayMs;
    return days >= (race ? -250 : -100) && days <= 183;
  });
}

// Days between two month-days in whichever years bring them closest.
function daysApart(a: string, b: string) {
  const from = inYear(a, 2026);
  return (
    Math.abs(calendarPosition(inYear(b, nearestYear(b, from))) - calendarPosition(from)) / dayMs
  );
}

// Whether two month-days could head weeks this many places apart, in either direction.
export function weeksApart(a: string, b: string, places: number) {
  return Math.abs(daysApart(a, b) - places * 7) < 7;
}

export function yearChanged(start: string, model: string) {
  return nearestYear(start.slice(5), model) !== Number(start.slice(0, 4));
}

export function inYear(md: string, year: number) {
  return String(year).padStart(4, '0') + '-' + md;
}
export const dayMs = 86_400_000;
export const weekMs = 7 * dayMs;
export function matchesWeek(md: string, model: string) {
  const date = isoDate(inYear(md, nearestYear(md, model)));
  return date !== undefined && Math.abs(date.getTime() - Date.parse(model)) <= weekMs;
}

export interface CalendarWeek {
  start_date: string | null;
  cells: Cell[];
  hint?: string;
  context?: ReturnType<typeof dateContext> | undefined;
  fullDates?: WrittenDate[];
  sheet?: string;
  header_cells?: Cell[];
  page?: Cell[];
  block?: number;
}

export function weekEvidence(week: CalendarWeek, today: string) {
  const context = week.context ?? dateContext(week.cells, today, week.page ?? week.header_cells);
  const { headings, invalid, hasDateText } = dateHeadings(week.cells, today, context);
  const model = week.start_date;
  // The model often leaves a yearless week undated. Then the sheet's own heading decides.
  const candidates = model
    ? headings.filter(
        ({ first, last }) => matchesWeek(first.md, model) || (last && matchesWeek(last.md, model)),
      )
    : headings.some((h) => h.first.full)
      ? []
      : headings;
  const matches = invalid ? [] : candidates;
  const source =
    matches.find((h) => h.first.full) ??
    matches.find((h) => h.first.year !== undefined || h.last?.year !== undefined) ??
    matches.find((h) => h.labelled) ??
    matches[0];
  const hasLeapDay = headings.some((h) =>
    [h.first, h.last].some((d) => d?.md === '02-29' && d.year === undefined),
  );
  return { hasDateText, source, hasLeapDay };
}

export function validLeapDay(hasLeapDay: boolean, date: string) {
  return !hasLeapDay || !!isoDate(inYear('02-29', nearestYear('02-29', date)));
}

// Yearless day headings that fall inside the week starting on this date.
function daysInWeek(cells: Cell[], start: string, context: ReturnType<typeof dateContext>) {
  const days = new Map<string, { date: Date; inColumn: boolean }>();
  for (const heading of dateHeadings(cells, start, context).headings) {
    const { first, last, key, dayOnly, inColumn } = heading;
    if (first.full || last || !dayOnly) continue;
    const date = isoDate(inYear(first.md, nearestYear(first.md, start)));
    const offset = date ? (date.getTime() - Date.parse(start)) / dayMs : -1;
    if (date && offset >= 0 && offset < 7) days.set(key, { date, inColumn });
  }
  return days;
}

// The model can read 1/6 in a date column as a load. Give it the full date of a known week.
export function datedCells(cells: Cell[], headers: Cell[], start: string): Cell[] {
  const days = daysInWeek(cells, start, dateContext(cells, start, headers));
  return cells.map(([row, col, text]) => {
    const day = days.get(cellKey(row, col));
    const date = day?.inColumn ? day.date.toISOString().slice(0, 10) : undefined;
    return [row, col, date ? `${ordinal.exec(text)?.[0] ?? ''} ${date}`.trim() : text];
  });
}

// A yearless date decides the weekday of its own day. Written weekdays always win.
export function correctedWeekdays(cells: Cell[], headers: Cell[], start: string) {
  const context = dateContext(cells, start, headers);
  const { dated, rows: lines } = context;
  const weekdays = new Map(
    [...daysInWeek(cells, start, context)].map(([key, { date }]) => [
      key,
      (date.getUTCDay() + 6) % 7,
    ]),
  );
  // Side-by-side date columns do not say which one an exercise belongs to.
  const [column] = dated.size === 1 ? dated.keys() : [];
  if (!weekdays.size) return;
  return (day: WeekResult['days'][number], unreadable: WeekResult['unreadable']) => {
    const own = day.label && weekdays.get(cellKey(...day.label.cell));
    if (own !== undefined) return own;
    if (column === undefined || writtenWeekday.test(day.label?.text ?? '')) return;
    // Only a date on the day's first row is its own. One above may stand for the whole week.
    const first = Math.min(
      ...[...day.exercises, ...unreadable.filter((e) => e.day_index === day.day_index)].flatMap(
        (e) => e.source_cells.map(([row]) => row),
      ),
    );
    return lines.get(first)?.weekday ? undefined : weekdays.get(cellKey(first, column));
  };
}
