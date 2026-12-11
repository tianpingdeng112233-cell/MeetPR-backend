import type { Gender, LiftFamily } from '../db/types';

export type MeetEquipment = 'raw' | 'equipped';

// IPF GL three-lift coefficients (2020), ordered A, B, C.
const coefficients = {
  male: { raw: [1199.72839, 1025.18162, 0.00921], equipped: [1236.25115, 1449.21864, 0.01644] },
  female: { raw: [610.32796, 1045.59282, 0.03048], equipped: [758.63878, 949.31382, 0.02435] },
} as const;

export function glPoints(
  total: number | null,
  bodyweight: number,
  gender: Gender | null,
  equipment: MeetEquipment,
) {
  if (total === null || gender === null || gender === 'other') return null;
  const [a, b, c] = coefficients[gender][equipment];
  return ((total * 100) / (a - b * Math.exp(-c * bodyweight))).toFixed(2);
}

export type MeetBest = Record<LiftFamily, number | null>;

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
