interface DayPosition {
  week_number: number;
  day_of_week: number;
  sort_order: number;
}

function comparePosition(a: DayPosition, b: DayPosition) {
  return (
    a.week_number - b.week_number || a.day_of_week - b.day_of_week || a.sort_order - b.sort_order
  );
}

export function trainingExtended(
  before: readonly (DayPosition & { is_rest: boolean; is_placeholder: boolean })[],
  upserts: readonly (DayPosition & {
    is_rest?: boolean | undefined;
    exercises: readonly unknown[];
  })[],
): boolean {
  let last: DayPosition | undefined;
  for (const day of before) {
    if (day.is_rest || day.is_placeholder) continue;
    if (!last || comparePosition(day, last) > 0) last = day;
  }
  if (!last) return false;
  return upserts.some(
    (day) => !day.is_rest && day.exercises.length > 0 && comparePosition(day, last) > 0,
  );
}
