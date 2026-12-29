import { utcDate, utcDateOnly } from '../utils/date';
import type { Gender, LiftFamily, MeetEvent } from '../db/types';

export type MeetEquipment = 'raw' | 'equipped';

// IPF GL coefficients (2020), ordered A, B, C.
const coefficients = {
  three_lift: {
    male: { raw: [1199.72839, 1025.18162, 0.00921], equipped: [1236.25115, 1449.21864, 0.01644] },
    female: { raw: [610.32796, 1045.59282, 0.03048], equipped: [758.63878, 949.31382, 0.02435] },
  },
  bench: {
    male: { raw: [320.98041, 281.40258, 0.01008], equipped: [381.22073, 733.79378, 0.02398] },
    female: { raw: [142.40398, 442.52671, 0.04724], equipped: [221.82209, 357.00377, 0.02937] },
  },
} as const;

export function glPoints(
  result: number | null,
  bodyweight: number,
  gender: Gender | null,
  equipment: MeetEquipment,
  event: MeetEvent = 'three_lift',
) {
  if (event === 'deadlift' || result === null || gender === null || gender === 'other') return null;
  const [a, b, c] = coefficients[event][gender][equipment];
  return ((result * 100) / (a - b * Math.exp(-c * bodyweight))).toFixed(2);
}

export type MeetBest = Record<LiftFamily, number | null>;

export function includesLift(event: MeetEvent, lift: LiftFamily) {
  return event === 'three_lift' || event === lift;
}

export function meetResultKg(event: MeetEvent, best: MeetBest) {
  return event === 'three_lift' ? meetTotal(best) : best[event];
}

export function attemptGood(weight: number | null, lights: string | null, good: boolean | null) {
  if (weight === null) return null;
  return lights === null ? good : lights.indexOf('w') !== lights.lastIndexOf('w');
}

export function bestAttempts(
  attempts: readonly { lift: LiftFamily; weight_kg: number | null; good: boolean | null }[],
): MeetBest {
  const best: MeetBest = { squat: null, bench: null, deadlift: null };
  for (const { lift, weight_kg, good } of attempts) {
    if (good && weight_kg !== null) best[lift] = Math.max(best[lift] ?? 0, weight_kg);
  }
  return best;
}

export function meetTotal({ squat, bench, deadlift }: MeetBest) {
  return squat === null || bench === null || deadlift === null ? null : squat + bench + deadlift;
}

// A lift's training 1RM looks at every meet within 7 days of its newest one.
export function meetWindowStart(meetDate: string) {
  const start = utcDate(meetDate);
  start.setUTCDate(start.getUTCDate() - 7);
  return utcDateOnly(start);
}
