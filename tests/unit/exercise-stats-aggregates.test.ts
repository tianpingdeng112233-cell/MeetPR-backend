import { describe, expect, it } from 'vitest';

import {
  buildE1RMSeries,
  buildTrackingAggregates,
  buildTrackingDaily,
  buildWeeklyVolume,
  classifyE1RMTrend,
  type E1RMSeries,
  type ExerciseStatsAggregationLog,
} from '../../src/handlers/exercise-stats';

const ONBOARDING = {
  squat_stance: 'low_bar',
  deadlift_style: 'conventional',
} as const;

function log(overrides: Partial<ExerciseStatsAggregationLog> = {}): ExerciseStatsAggregationLog {
  return {
    main_lift_family: 'squat',
    is_competition_lift: false,
    competition_stance: 'low_bar',
    weight_kg: '100.00',
    reps: 1,
    rpe: '10.0',
    coach_rpe: null,
    completed: true,
    failed: false,
    assumed: false,
    e1rm_confidence: 'normal',
    logged_date: '2026-06-29',
    ...overrides,
  };
}

function series(squatPoints: { date: string; value: string }[] = []): E1RMSeries {
  return {
    squat: { points: squatPoints, trend: 'new' },
    bench: { points: [], trend: 'new' },
    deadlift: { points: [], trend: 'new' },
  };
}

describe('buildTrackingDaily', () => {
  it('keeps a completed zero-rep set out of rep buckets, volume and e1RM', () => {
    const logs = [log({ reps: 0 })];
    const end = '2026-06-29';
    const estimates = buildE1RMSeries(logs, ONBOARDING, end);
    expect(estimates.squat.points).toEqual([]);
    expect(buildTrackingAggregates(logs, estimates, end).rep_distribution.squat).toEqual(
      Array.from({ length: 8 }, (_, i) => ({ reps: i + 1, count: 0 })),
    );
    expect(buildTrackingDaily(logs, ONBOARDING, end).squat).toMatchObject([
      { e1rm: null, volume_real_kg: '0.00', rep_buckets: [0, 0, 0, 0, 0, 0, 0, 0] },
    ]);
  });

  it.each(['hold', 'silent', null] as const)(
    'counts a backfill with filled_by=%s without real RPE',
    (filled_by) => {
      const daily = buildTrackingDaily(
        [log({ assumed: true, filled_by })],
        ONBOARDING,
        '2026-06-29',
      );

      expect(daily.squat).toEqual([
        {
          date: '2026-06-29',
          e1rm: { value: '100.00', backfilled: true },
          volume_real_kg: '0.00',
          volume_backfilled_kg: '100.00',
          rpe_sum_real: '0.00',
          rpe_count_real: 0,
          top_real: null,
          top_backfilled: { weight_kg: '100.00', reps: 1, to_failure: false, intensity: '100.0' },
          intensity_buckets: { lt70: 0, b70_80: 0, b80_90: 0, gte90: 1 },
          rep_buckets: [1, 0, 0, 0, 0, 0, 0, 0],
        },
      ]);
    },
  );

  it('prefers the best eligible real e1RM and separates top sets, volume and effective RPE', () => {
    const daily = buildTrackingDaily(
      [
        log({ assumed: true, weight_kg: '150.25', reps: 2 }),
        log({ weight_kg: '95.50', coach_rpe: '9.0' }),
        log({ weight_kg: '75.05', reps: 3, rpe: '8.5' }),
        log({ weight_kg: '97.25', competition_stance: 'high_bar', rpe: null }),
        log({ assumed: true, weight_kg: '70.01' }),
      ],
      ONBOARDING,
      '2026-06-29',
    );

    expect(daily.squat).toEqual([
      {
        date: '2026-06-29',
        e1rm: { value: '100.00', backfilled: false },
        volume_real_kg: '417.90',
        volume_backfilled_kg: '370.51',
        rpe_sum_real: '17.50',
        rpe_count_real: 2,
        top_real: { weight_kg: '97.25', reps: 1, to_failure: false, intensity: '97.3' },
        top_backfilled: { weight_kg: '150.25', reps: 2, to_failure: false, intensity: '150.3' },
        intensity_buckets: { lt70: 0, b70_80: 2, b80_90: 0, gte90: 3 },
        rep_buckets: [3, 1, 1, 0, 0, 0, 0, 0],
      },
    ]);
  });

  it('keeps history beyond 90 days and carries the latest eligible backfill forward only', () => {
    const daily = buildTrackingDaily(
      [
        log({ assumed: true, weight_kg: '80.00', reps: 12 }),
        log({ logged_date: '2024-01-01', failed: true }),
        log({ logged_date: '2025-03-01', assumed: true }),
        log({ logged_date: '2025-03-01', assumed: true, weight_kg: '90.00' }),
        log({ logged_date: '2025-03-01', e1rm_confidence: 'low', weight_kg: '130.00' }),
        log({ logged_date: '2024-02-01', weight_kg: '120.00' }),
      ],
      ONBOARDING,
      '2026-06-29',
    );

    expect(daily.squat.map((day) => day.date)).toEqual([
      '2024-01-01',
      '2024-02-01',
      '2025-03-01',
      '2026-06-29',
    ]);
    expect(daily.squat[0]).toMatchObject({
      e1rm: null,
      top_real: { intensity: null },
      intensity_buckets: { lt70: 0, b70_80: 0, b80_90: 0, gte90: 0 },
    });
    expect(daily.squat[2]?.e1rm).toEqual({ value: '100.00', backfilled: true });
    expect(daily.squat[3]).toMatchObject({
      e1rm: null,
      top_backfilled: { intensity: '80.0' },
      intensity_buckets: { lt70: 0, b70_80: 0, b80_90: 1, gte90: 0 },
      rep_buckets: [0, 0, 0, 0, 0, 0, 0, 1],
    });
  });

  it('omits warm-ups, incomplete, weightless, unclassified and future sets', () => {
    expect(
      buildTrackingDaily(
        [
          log({ is_warmup: true }),
          log({ completed: false }),
          log({ weight_kg: null }),
          log({ main_lift_family: null }),
          log({ logged_date: '2026-06-30', assumed: true }),
        ],
        ONBOARDING,
        '2026-06-29',
      ),
    ).toEqual({ squat: [], bench: [], deadlift: [] });
  });
});

describe('exercise stats overview aggregates', () => {
  it('uses the shared e1RM qualification gates, student stance, and same-day maximum', () => {
    const series = buildE1RMSeries(
      [
        log(),
        log({ weight_kg: '105.00' }),
        log({ competition_stance: 'high_bar', weight_kg: '200.00' }),
        log({ assumed: true, weight_kg: '210.00' }),
        log({ completed: false, weight_kg: '220.00' }),
        log({ failed: true, weight_kg: '230.00' }),
        log({ e1rm_confidence: 'low', weight_kg: '240.00' }),
        log({ rpe: '6.5', weight_kg: '250.00' }),
        log({ reps: 11, weight_kg: '260.00' }),
        log({
          main_lift_family: 'deadlift',
          competition_stance: 'conventional',
          reps: 7,
          weight_kg: '300.00',
        }),
        log({ logged_date: '2026-04-01', weight_kg: '400.00' }),
      ],
      ONBOARDING,
      '2026-06-30',
    );

    expect(series.squat.points).toEqual([{ date: '2026-06-29', value: '284.74' }]);
    expect(series.bench.points).toEqual([]);
    expect(series.deadlift.points).toEqual([]);
  });

  it('classifies all four trend values with the shared 3% noise threshold', () => {
    expect(classifyE1RMTrend(104, 100)).toBe('up');
    expect(classifyE1RMTrend(96, 100)).toBe('down');
    expect(classifyE1RMTrend(103, 100)).toBe('flat');
    expect(classifyE1RMTrend(100, null)).toBe('new');
    expect(classifyE1RMTrend(null, 100)).toBe('down');
  });

  it('compares the best e1RM in adjacent 28-day windows', () => {
    const series = buildE1RMSeries(
      [log({ logged_date: '2026-06-01' }), log({ logged_date: '2026-06-29', weight_kg: '104.00' })],
      ONBOARDING,
      '2026-06-30',
    );

    expect(series.squat.trend).toBe('up');
  });

  it('sums only completed non-assumed sets and averages only present RPE values', () => {
    const weekly = buildWeeklyVolume(
      [
        log({
          logged_date: '2026-06-22',
          main_lift_family: 'deadlift',
          competition_stance: 'conventional',
          weight_kg: '110.00',
          reps: 5,
          rpe: '9.0',
        }),
        log({ logged_date: '2026-06-29', weight_kg: '100.50', reps: 5, rpe: '7.5' }),
        log({
          logged_date: '2026-06-29',
          main_lift_family: 'bench',
          competition_stance: null,
          weight_kg: '60.00',
          reps: 10,
          rpe: null,
        }),
        log({
          logged_date: '2026-06-30',
          main_lift_family: null,
          competition_stance: null,
          weight_kg: '10.00',
          reps: 4,
          rpe: '8.5',
        }),
        log({ completed: false, weight_kg: '200.00', reps: 2, rpe: '10.0' }),
        log({ assumed: true, weight_kg: '300.00', reps: 3, rpe: '10.0' }),
      ],
      '2026-06-30',
    );

    expect(weekly).toEqual([
      {
        week_start: '2026-06-22',
        volume_kg: '550.00',
        avg_rpe: '9.00',
        volume_by_family: {
          squat: '0.00',
          bench: '0.00',
          deadlift: '550.00',
          other: '0.00',
        },
      },
      {
        week_start: '2026-06-29',
        volume_kg: '1142.50',
        avg_rpe: '8.00',
        volume_by_family: {
          squat: '502.50',
          bench: '600.00',
          deadlift: '0.00',
          other: '40.00',
        },
      },
    ]);
  });

  it('uses the nearest e1RM point at or before each set and respects intensity boundaries', () => {
    const aggregates = buildTrackingAggregates(
      [
        log({ logged_date: '2026-06-23', weight_kg: '69.00' }),
        log({ logged_date: '2026-06-23', weight_kg: '70.00' }),
        log({ logged_date: '2026-06-23', weight_kg: '80.00' }),
        log({ logged_date: '2026-06-23', weight_kg: '90.00' }),
      ],
      series([
        { date: '2026-06-24', value: '50.00' },
        { date: '2026-06-20', value: '200.00' },
        { date: '2026-06-22', value: '100.00' },
      ]),
      '2026-06-30',
    );

    expect(aggregates.intensity_distribution.squat).toEqual({
      lt70: 1,
      b70_80: 1,
      b80_90: 1,
      gte90: 1,
    });
    expect(aggregates.weekly_family_metrics.squat[0]?.top_set_intensity).toBe('90.0');
  });

  it('skips sets without an eligible e1RM denominator from intensity calculations', () => {
    const aggregates = buildTrackingAggregates(
      [log({ logged_date: '2026-06-20', reps: 3 })],
      series([{ date: '2026-06-21', value: '100.00' }]),
      '2026-06-30',
    );

    expect(aggregates.intensity_distribution.squat).toEqual({
      lt70: 0,
      b70_80: 0,
      b80_90: 0,
      gte90: 0,
    });
    expect(aggregates.weekly_family_metrics.squat[0]?.top_set_intensity).toBeNull();
    expect(aggregates.rep_distribution.squat[2]?.count).toBe(1);
  });

  it('includes failed completed sets and excludes assumed or incomplete sets', () => {
    const aggregates = buildTrackingAggregates(
      [
        log({ failed: true, weight_kg: '100.00', reps: 2 }),
        log({ assumed: true, weight_kg: '200.00', reps: 3 }),
        log({ completed: false, weight_kg: '300.00', reps: 4 }),
      ],
      series([{ date: '2026-06-20', value: '100.00' }]),
      '2026-06-30',
    );

    expect(aggregates.weekly_family_metrics.squat).toEqual([
      {
        week_start: '2026-06-29',
        volume_kg: '200.00',
        avg_rpe: '10.00',
        top_set_intensity: '100.0',
      },
    ]);
    expect(aggregates.intensity_distribution.squat.gte90).toBe(1);
    expect(aggregates.rep_distribution.squat[1]?.count).toBe(1);
    expect(aggregates.rep_distribution.squat[2]?.count).toBe(0);
  });

  it('prefers coach RPE for both e1RM series and weekly family averages', () => {
    const calibrated = log({ rpe: '10.0', coach_rpe: '6.0' });
    const e1rmSeries = buildE1RMSeries([calibrated], ONBOARDING, '2026-06-30');
    const aggregates = buildTrackingAggregates(
      [calibrated, log({ rpe: '8.0' })],
      e1rmSeries,
      '2026-06-30',
    );

    expect(e1rmSeries.squat.points).toEqual([{ date: '2026-06-29', value: '115.87' }]);
    expect(aggregates.weekly_family_metrics.squat[0]?.avg_rpe).toBe('7.00');
  });

  it('merges reps of eight or more into the 8+ bucket', () => {
    const aggregates = buildTrackingAggregates(
      [log({ reps: 7 }), log({ reps: 8 }), log({ reps: 12 })],
      series(),
      '2026-06-30',
    );

    expect(aggregates.rep_distribution.squat[6]).toEqual({ reps: 7, count: 1 });
    expect(aggregates.rep_distribution.squat[7]).toEqual({ reps: 8, count: 2 });
  });

  it('buckets Sunday and Monday into their respective Monday-start weeks', () => {
    const aggregates = buildTrackingAggregates(
      [
        log({ logged_date: '2026-06-28', weight_kg: '50.00', reps: 2 }),
        log({ logged_date: '2026-06-29', weight_kg: '60.00', reps: 2 }),
        log({ logged_date: '2026-04-01', weight_kg: '500.00', reps: 2 }),
      ],
      series(),
      '2026-06-30',
    );

    expect(
      aggregates.weekly_family_metrics.squat.map(({ week_start, volume_kg }) => ({
        week_start,
        volume_kg,
      })),
    ).toEqual([
      { week_start: '2026-06-22', volume_kg: '100.00' },
      { week_start: '2026-06-29', volume_kg: '120.00' },
    ]);
  });
});
