import type { Kysely } from 'kysely';

import type { Database } from '../db/types';
import { localCalendarDate, utcDate } from '../utils/date';
import { DEFAULT_TIME_ZONE } from '../utils/timezone';

export async function coachRosterStats(
  db: Kysely<Database>,
  coachId: string,
  count: number,
  now = new Date(),
) {
  const coach = await db
    .selectFrom('users')
    .select('timezone')
    .where('id', '=', coachId)
    .executeTakeFirstOrThrow();
  const timezone = coach.timezone || DEFAULT_TIME_ZONE;
  const cursor = utcDate(localCalendarDate(now, timezone));
  const currentMonth = cursor.toISOString().slice(0, 7);
  cursor.setUTCDate(1);
  cursor.setUTCMonth(cursor.getUTCMonth() - count + 1);
  const rows = await db
    .selectFrom('bind_requests')
    .select(['student_id', 'responded_at', 'submitted_at', 'ended_at'])
    .where('coach_id', '=', coachId)
    .where('status', 'in', ['accepted', 'ended'])
    .execute();
  const bindings = rows.map((row) => {
    const start = row.responded_at ?? row.submitted_at;
    return {
      student: row.student_id,
      startMonth: localCalendarDate(start, timezone).slice(0, 7),
      endMonth: row.ended_at && localCalendarDate(row.ended_at, timezone).slice(0, 7),
      activeNow: start <= now && (row.ended_at === null || row.ended_at > now),
    };
  });
  const months = Array.from({ length: count }, () => {
    const month = cursor.toISOString().slice(0, 7);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    const students = new Set<string>();
    let added = 0;
    let ended = 0;
    for (const binding of bindings) {
      if (binding.startMonth === month) added++;
      if (binding.endMonth === month) ended++;
      const active =
        month === currentMonth
          ? binding.activeNow
          : binding.startMonth <= month && (binding.endMonth === null || binding.endMonth > month);
      if (active) students.add(binding.student);
    }
    return { month, active_at_end: students.size, added, ended };
  });
  return { months };
}
