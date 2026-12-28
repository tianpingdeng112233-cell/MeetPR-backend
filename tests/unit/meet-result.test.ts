import { expect, it } from 'vitest';

import { attemptGood, bestAttempts, glPoints, meetTotal } from '../../src/domain/meet-result';

it.each([
  ['female', 'raw', 75.4, 512.5, '101.42'],
  ['male', 'raw', 83, 700, '96.90'],
  ['male', 'equipped', 105, 900, '91.99'],
  ['female', 'equipped', 63, 500, '90.27'],
] as const)('scores %s %s at %s kg', (gender, equipment, bodyweight, total, expected) => {
  expect(glPoints(total, bodyweight, gender, equipment)).toBe(expected);
});

it.each([
  ['male', 'raw', 83, 150, '75.34'],
  ['female', 'raw', 75.4, 105, '80.87'],
  ['male', 'equipped', 105, 250, '77.63'],
  ['female', 'equipped', 63, 130, '78.45'],
] as const)(
  'scores bench only for %s %s at %s kg',
  (gender, equipment, bodyweight, kg, expected) => {
    expect(glPoints(kg, bodyweight, gender, equipment, 'bench')).toBe(expected);
  },
);

it('omits GL for deadlift, a missed bench or an unscored bench gender', () => {
  expect(glPoints(220, 83, 'male', 'raw', 'deadlift')).toBeNull();
  expect(glPoints(null, 83, 'male', 'raw', 'bench')).toBeNull();
  expect(glPoints(150, 83, 'other', 'raw', 'bench')).toBeNull();
  expect(glPoints(150, 83, null, 'raw', 'bench')).toBeNull();
});

it('omits GL for a missing total or an unscored gender', () => {
  expect(glPoints(null, 75.4, 'female', 'raw')).toBeNull();
  expect(glPoints(512.5, 75.4, 'other', 'raw')).toBeNull();
  expect(glPoints(512.5, 75.4, null, 'raw')).toBeNull();
});
it('scores nine attempts using lights or explicit results and sums only complete meets', () => {
  for (const lights of ['www', 'wwr', 'wrw', 'rww'])
    expect(attemptGood(180, lights, false)).toBe(true);
  for (const lights of ['rrr', 'rrw', 'rwr', 'wrr'])
    expect(attemptGood(185, lights, true)).toBe(false);
  expect(attemptGood(null, 'www', true)).toBeNull();
  expect(attemptGood(180, null, false)).toBe(false);
  const best = bestAttempts([
    { lift: 'squat', weight_kg: 182.5, good: true },
    { lift: 'squat', weight_kg: 185, good: false },
    { lift: 'squat', weight_kg: 180, good: true },
    { lift: 'bench', weight_kg: 100, good: false },
  ]);
  expect(best).toEqual({ squat: 182.5, bench: null, deadlift: null });
  expect(meetTotal(best)).toBeNull();
  expect(meetTotal({ squat: 192.5, bench: 100, deadlift: 220 })).toBe(512.5);
});
