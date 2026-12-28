import { describe, expect, it } from 'vitest';

import {
  effectiveDateBeforeBatch,
  planDayDates,
  weekDateOptions,
  effectivePlanDays,
  latestShiftBatch,
  plannedDate,
  trainingDateWindow,
} from '../../src/domain/plan-calendar';

const day = { id: 'day-1', week_number: 2, day_of_week: 3 };

describe('plan calendar', () => {
  it('projects plan days positionally from start_date', () => {
    expect(plannedDate('2026-07-15', 1, 1)).toBe('2026-07-15');
    expect(plannedDate('2026-07-15', 2, 3)).toBe('2026-07-24');
  });

  it('uses the latest shift batch even when rows are unordered', () => {
    const shifts = [
      {
        id: 'shift-b',
        plan_day_id: day.id,
        batch_id: 'batch-2',
        shifted_to_date: '2026-07-26',
        created_at: new Date('2026-07-14T00:00:00Z'),
        seq: 2,
      },
      {
        id: 'shift-a',
        plan_day_id: day.id,
        batch_id: 'batch-1',
        shifted_to_date: '2026-07-25',
        created_at: new Date('2026-07-16T00:00:00Z'),
        seq: 1,
      },
    ];

    expect(effectivePlanDays({ start_date: '2026-07-15' }, [day], shifts)).toEqual([
      { day, effectiveDate: '2026-07-26' },
    ]);
    expect(latestShiftBatch(shifts)).toEqual([shifts[0]]);
    expect(effectiveDateBeforeBatch({ start_date: '2026-07-15' }, day, shifts, 'batch-2')).toBe(
      '2026-07-25',
    );
  });

  it('orders an entire batch by its minimum day-level seq', () => {
    const tiedAt = new Date('2026-07-16T00:00:00Z');
    const shifts = [
      {
        id: 'shift-a',
        plan_day_id: day.id,
        batch_id: 'batch-z',
        shifted_to_date: '2026-07-27',
        created_at: tiedAt,
        seq: 4,
      },
      {
        id: 'shift-z',
        plan_day_id: day.id,
        batch_id: 'batch-a',
        shifted_to_date: '2026-07-26',
        created_at: tiedAt,
        seq: 2,
      },
      {
        id: 'shift-other-day',
        plan_day_id: 'day-2',
        batch_id: 'batch-z',
        shifted_to_date: '2026-07-27',
        created_at: tiedAt,
        seq: 3,
      },
    ];

    expect(effectivePlanDays({ start_date: '2026-07-15' }, [day], shifts)).toEqual([
      { day, effectiveDate: '2026-07-27' },
    ]);
    expect(latestShiftBatch(shifts)).toEqual([shifts[0], shifts[2]]);
    expect(effectiveDateBeforeBatch({ start_date: '2026-07-15' }, day, shifts, 'batch-z')).toBe(
      '2026-07-26',
    );
  });

  it('falls back to the planned date before the first shift batch', () => {
    const shift = {
      id: 'shift-a',
      plan_day_id: day.id,
      batch_id: 'batch-1',
      shifted_to_date: '2026-07-25',
      created_at: new Date('2026-07-15T00:00:00Z'),
      seq: 1,
    };
    expect(effectiveDateBeforeBatch({ start_date: '2026-07-15' }, day, [shift], 'batch-1')).toBe(
      '2026-07-24',
    );
  });
});

it('keeps the coach date underneath a move and lets the next shift replace it', () => {
  const shift = (seq: number, kind: 'shift' | 'student_week', date: string) => ({
    id: String(seq),
    batch_id: String(seq),
    plan_day_id: day.id,
    created_at: new Date(),
    seq,
    kind,
    shifted_to_date: date,
  });
  const first = shift(1, 'shift', '2026-07-27');
  const move = shift(2, 'student_week', '2026-07-24');
  const last = shift(3, 'shift', '2026-07-25');
  const plan = { start_date: '2026-07-15' };
  expect(planDayDates(plan, [day], [move, first])).toEqual([
    { day, effectiveDate: '2026-07-24', coachDate: '2026-07-27' },
  ]);
  expect(planDayDates(plan, [day], [last, first, move])).toEqual([
    { day, effectiveDate: '2026-07-25', coachDate: '2026-07-25' },
  ]);
});

it('pads from coach dates, respects effective neighbours, keeps occupied dates and omits completed weeks', () => {
  const slot = (id: string, week_number: number, coachDate: string, effectiveDate = coachDate) => ({
    day: { id, week_number, day_of_week: 1 },
    coachDate,
    effectiveDate,
  });
  const days = [
    slot('a', 1, '2026-05-01', '2026-05-03'),
    slot('b', 2, '2026-05-02', '2026-05-04'),
    slot('c', 2, '2026-05-05'),
    slot('d', 3, '2026-05-10', '2026-05-08'),
  ];
  expect(weekDateOptions(days, new Set(['a', 'c', 'd']), (date) => date !== '2026-05-05')).toEqual([
    { week_number: 2, dates: ['2026-05-04', '2026-05-05', '2026-05-06', '2026-05-07'] },
  ]);
  expect(weekDateOptions(days.slice(1, 3), new Set(), (date) => date !== '2026-05-07')).toEqual([
    {
      week_number: 2,
      dates: ['2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05', '2026-05-06', '2026-05-08'],
    },
  ]);
  expect(
    weekDateOptions(
      [slot('a', 1, '2026-05-01'), slot('e', 1, '2026-05-10')],
      new Set(),
      () => true,
    )[0]?.dates,
  ).toHaveLength(10);
});

describe('training date window', () => {
  const plan = { start_date: '2026-12-23', coach_id: 'coach' };
  const dates = ['2026-12-26', '2026-12-24', '2026-12-27', '2026-12-31'].map(
    (effectiveDate, index) => ({
      day: { id: String(index), week_number: 1, day_of_week: index + 1 },
      coachDate: effectiveDate,
      effectiveDate,
    }),
  );

  it('starts at the plan start even with completed days before and after an unfinished day', () => {
    expect(trainingDateWindow(plan, dates, new Set(['0', '1', '3']), [])).toEqual({
      from: '2026-12-23',
      to: null,
    });
  });

  it('stops before the first later training date for this coach, including over New Year', () => {
    const siblings = [
      { coach_id: 'coach', firstTrainingDate: '2027-01-10' },
      { coach_id: 'other', firstTrainingDate: '2027-01-01' },
      { coach_id: 'coach', firstTrainingDate: '2026-12-31' },
      { coach_id: 'coach', firstTrainingDate: null },
      { coach_id: 'coach', firstTrainingDate: '2027-01-03' },
    ];
    expect(trainingDateWindow(plan, dates, new Set(), siblings)).toEqual({
      from: '2026-12-23',
      to: '2027-01-02',
    });
  });

  it('omits the window without unfinished training and never goes before the plan start', () => {
    expect(trainingDateWindow(plan, [], new Set(), [])).toBeUndefined();
    expect(trainingDateWindow(plan, dates, new Set(['0', '1', '2', '3']), [])).toBeUndefined();
    expect(
      trainingDateWindow({ ...plan, start_date: '2026-12-28' }, dates, new Set(['0']), []),
    ).toEqual({ from: '2026-12-28', to: null });
  });
});
