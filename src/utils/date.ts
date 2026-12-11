/**
 * True only for a real Gregorian calendar date in the API's YYYY-MM-DD wire
 * format. A regex alone accepts values such as 2026-02-30 which PostgreSQL
 * then turns into an opaque 500-level constraint error.
 */
export function isIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function isoCalendarDateSchemaMessage(): string {
  return 'Date must be a real YYYY-MM-DD calendar date';
}

/** Convert a YYYY-MM-DD API date into a UTC date without locale-dependent parsing. */
export function utcDate(value: string | Date): Date {
  const [year, month, day] = normalizeDateOnly(value).split('-');
  const date = new Date(0);
  // Date.UTC treats years 0–99 as 1900–1999.
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  return date;
}

export function utcDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Normalize a database DATE value across node-postgres and pg-mem. */
export function normalizeDateOnly(value: string | Date): string {
  return value instanceof Date ? utcDateOnly(value) : value;
}

/** ISO weekday (Monday = 1, Sunday = 7) of a date-only value. */
export function isoWeekday(value: string | Date): number {
  return utcDate(value).getUTCDay() || 7;
}

/** A session logged before this local wall-clock hour belongs to the previous day. */
export const TRAINING_DAY_CUTOFF_HOUR = 4;

/**
 * Server-clock training day for clients that do not send logged_date. The
 * cutoff is 04:00 on the user's wall clock, not four elapsed hours before the
 * instant: those differ on 23/25-hour DST transition days.
 */
export function trainingDay(now: Date, timezone: string): string {
  const localDate = localCalendarDate(now, timezone);
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(now)
    .find((part) => part.type === 'hour')?.value;
  if (hour === undefined) throw new Error(`Unable to derive local hour for ${timezone}`);
  if (Number(hour) >= TRAINING_DAY_CUTOFF_HOUR) return localDate;

  const previousDate = utcDate(localDate);
  previousDate.setUTCDate(previousDate.getUTCDate() - 1);
  return utcDateOnly(previousDate);
}

/** Actual day of a confirmed session, preserving the legacy timestamp rule for undated completions. */
export function completionTrainingDay(
  completion: { actual_completion_date: string | Date | null; completed_at: Date },
  timezone: string,
): string {
  return completion.actual_completion_date === null
    ? trainingDay(completion.completed_at, timezone)
    : normalizeDateOnly(completion.actual_completion_date);
}

/** Calendar date in an IANA timezone, for non-gym-day plan calendar rules. */
export function localCalendarDate(now: Date, timezone: string): string {
  return now.toLocaleDateString('en-CA', { timeZone: timezone });
}

/** @deprecated Use trainingDay(now, timezone) for user-owned dates. */
export function shanghaiTrainingDay(now: Date = new Date()): string {
  return trainingDay(now, 'Asia/Shanghai');
}
