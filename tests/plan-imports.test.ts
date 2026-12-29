import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { createDeepSeekPlanImportModel } from '../src/services/plan-import/deepseek';
import { PlanImportModelError } from '../src/services/plan-import/retry';
import type {
  PlanImportModel,
  Outline,
  WeekInput,
  WeekResult,
} from '../src/services/plan-import/model';

import { request } from './helpers/inMemoryRequest';
import {
  auth,
  config,
  ids,
  makeContext,
  signToken,
  type TestContext,
} from './helpers/studentActions';

const outline: Outline = {
  sheet: '2026',
  header_region: null,
  weeks: [
    {
      index: 0,
      label: 'W1',
      start_date: null,
      training_days: 1,
      region: { r1: 1, c1: 1, r2: 3, c2: 4 },
    },
  ],
};
const input = {
  trainee_id: ids.trainee,
  source: 'file',
  sheets: [{ name: '2026', cells: [[1, 1, '深蹲 4×8 112.5']] }],
};
const weekResult = (index: number): WeekResult => ({
  index,
  start_date: null,
  unreadable: [],
  days: [
    {
      weekday: 0,
      day_index: 1,
      rest: false,
      exercises: [
        {
          source_cells: [],
          unparsed: [],
          name: '深蹲',
          sets: 4,
          reps: '8',
          intensity_kind: null,
          intensity_values: [],
          weight_values: ['112.5', '112.5', '112.5', '112.5'],
          note: '',
          family_guess: 'squat',
          flags: [],
        },
      ],
    },
  ],
});

async function enabledContext(
  model: PlanImportModel,
  logger = pino({ level: 'silent' }),
  billingEnforced = false,
) {
  const ctx = await makeContext();
  contexts.push(ctx);
  await sql.raw(readFileSync('db/migrations/0076-plan-import-runs.sql', 'utf8')).execute(ctx.db);
  ctx.app = createApp({
    db: ctx.db,
    logger,
    config: {
      ...config,
      COACH_BILLING_ENFORCED: billingEnforced,
      DEEPSEEK_API_KEY: 'test-placeholder',
    },
    planImportModel: model,
  });
  return ctx;
}

const contexts: TestContext[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(contexts.splice(0).map((ctx) => ctx.db.destroy()));
});

describe('coach plan imports', () => {
  it('forwards partial_weekdays, keeps labels out of logs and rejects unknown fields', async () => {
    const logs: string[] = [];
    const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
    const days = [0, 0, null].map((weekday, i) => ({
      ...weekResult(0).days[0],
      day_index: i + 1,
      weekday,
      label_cell: [i + 1, 1],
    }));
    const parseWeek = vi.fn().mockResolvedValue({ index: 0, start_date: null, days });
    const ctx = await enabledContext(
      { outline: vi.fn().mockResolvedValue(outline), parseWeek },
      logger,
    );
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const post = (body: unknown) =>
      request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send(body);
    const cells = [
      [1, 1, 'PRIVATE_DAY1 周一'],
      [2, 1, 'PRIVATE_DAY2 周一'],
      [3, 1, 'PRIVATE_DAY3 周末'],
    ];
    const body = { partial_weekdays: true, header_cells: [], weeks: [{ index: 0, cells }] };
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(parseWeek.mock.calls[0]?.[0]).toMatchObject({ partial_weekdays: true });
    expect(response.body.weeks[0].days).toMatchObject([
      { weekday: 0, label: { text: 'PRIVATE_DAY1 周一' } },
      { weekday: null, weekday_conflict: 1, label: { text: 'PRIVATE_DAY2 周一' } },
      { weekday: null, label: { text: 'PRIVATE_DAY3 周末' } },
    ]);
    expect((await post({ ...body, unknown: true })).status).toBe(400);
    expect((await post({ ...body, partial_weekdays: 'true' })).status).toBe(400);
    expect(parseWeek).toHaveBeenCalledTimes(1);
    expect(logs.join('')).toContain('plan_import');
    expect(logs.join('')).not.toContain('PRIVATE_DAY');
  });

  it.each([
    {
      label: 'empty reps with unparsed reps',
      unparsed: [{ field: 'reps', text: '力竭' }],
      expected: [{ field: 'reps', text: '力竭' }],
    },
    {
      label: 'unknown field dropped alongside valid reps',
      unparsed: [
        { field: 'sets', text: 'PRIVATE_UNKNOWN_CELL' },
        { field: 'reps', text: '力竭' },
      ],
      expected: [{ field: 'reps', text: '力竭' }],
    },
    { label: 'missing unparsed defaults to empty', unparsed: undefined, expected: [] },
    {
      label: '40-character text accepted',
      unparsed: [{ field: 'weight', text: '文'.repeat(40) }],
      expected: [{ field: 'weight', text: '文'.repeat(40) }],
    },
    { label: 'empty text rejected', unparsed: [{ field: 'reps', text: '' }], expected: null },
    { label: 'blank text rejected', unparsed: [{ field: 'reps', text: '  ' }], expected: null },
    {
      label: '41-character text rejected',
      unparsed: [{ field: 'reps', text: '文'.repeat(41) }],
      expected: null,
    },
  ])('validates unparsed: $label', async ({ unparsed, expected }) => {
    const parsed = weekResult(0);
    const exercise = parsed.days[0]?.exercises[0];
    if (!exercise) throw new Error('Missing week fixture');
    Object.assign(exercise, { reps: '', unparsed, note: '力竭' });
    const ctx = await enabledContext({
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(parsed),
    });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ header_cells: [], weeks: [{ index: 0, cells: [[1, 1, '深蹲 4组 力竭 112.5']] }] });
    expect(response.status).toBe(200);
    const week = response.body.weeks[0];
    if (expected === null) {
      expect(week.days[0].exercises).toEqual([]);
      expect(week.unreadable).toEqual([
        { day_index: 1, weekday: 0, source_cells: [], reason: 'OTHER', detail: null },
      ]);
    } else {
      expect(week.days[0].exercises).toEqual([{ ...exercise, unparsed: expected }]);
      expect(week.unreadable).toEqual([]);
    }
    expect(response.text).not.toContain('PRIVATE_UNKNOWN_CELL');
  });
  it('returns trimmed unparsed text per field without logging it', async () => {
    const parsed = weekResult(0);
    const exercise = parsed.days[0]?.exercises[0];
    if (!exercise) throw new Error('Missing week fixture');
    Object.assign(exercise, {
      unparsed: [
        { field: 'reps', text: ' 力竭 ' },
        { field: 'intensity', text: '60%top' },
        { field: 'weight', text: '周二减7.5' },
      ],
      note: '力竭；60%top；周二减7.5',
      flags: ['note_fallback'],
    });
    const logs: string[] = [];
    const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
    const ctx = await enabledContext(
      {
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek: vi.fn().mockResolvedValue(parsed),
      },
      logger,
    );
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        header_cells: [],
        weeks: [{ index: 0, cells: [[1, 1, '深蹲 4×8 112.5 力竭 60%top 周二减7.5']] }],
      });
    expect(response.status).toBe(200);
    expect(response.body.weeks[0].days[0].exercises[0]).toMatchObject({
      unparsed: [
        { field: 'reps', text: '力竭' },
        { field: 'intensity', text: '60%top' },
        { field: 'weight', text: '周二减7.5' },
      ],
      note: '力竭；60%top；周二减7.5',
      flags: ['note_fallback'],
    });
    expect(logs.join('')).not.toMatch(/力竭|60%top|周二减7.5/);
  });
  it.each([
    {
      label: 'single weight for three sets',
      cells: '深蹲 3×8 120kg',
      sets: 3,
      intensity_values: [],
      weight_values: ['120'],
      expectedIntensity: [],
      expectedWeight: ['120', '120', '120'],
      unreadable: [],
    },
    {
      label: 'single intensity for four sets',
      cells: '深蹲 4×8 RPE 6',
      sets: 4,
      intensity_values: ['6'],
      weight_values: [],
      expectedIntensity: ['6', '6', '6', '6'],
      expectedWeight: [],
      unreadable: [],
    },
    {
      label: 'two weights for three sets',
      cells: '深蹲 3×8 120/125kg',
      sets: 3,
      intensity_values: [],
      weight_values: ['120', '125'],
      expectedIntensity: [],
      expectedWeight: [],
      unreadable: [
        {
          day_index: 1,
          weekday: 0,
          source_cells: [],
          reason: 'SETS_VALUES_MISMATCH',
          detail: { track: 'weight', sets: 3, got: 2 },
        },
      ],
    },
  ])('normalizes written values: $label', async (fixture) => {
    const parsed = weekResult(0);
    const day = parsed.days[0];
    const original = day?.exercises[0];
    if (!day || !original) throw new Error('Missing week fixture');
    const exercise = {
      ...original,
      sets: fixture.sets,
      intensity_kind: fixture.intensity_values.length ? 'rpe' : null,
      intensity_values: fixture.intensity_values,
      weight_values: fixture.weight_values,
    };
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi
        .fn()
        .mockResolvedValue({ ...parsed, days: [{ ...day, exercises: [exercise] }] }),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        header_cells: [],
        weeks: [{ index: 0, cells: [[1, 1, fixture.cells]] }],
      });
    expect(response.status).toBe(200);
    expect(response.body.weeks).toEqual([
      {
        ...parsed,
        days: [
          {
            ...day,
            exercises: fixture.unreadable.length
              ? []
              : [
                  {
                    ...exercise,
                    intensity_values: fixture.expectedIntensity,
                    weight_values: fixture.expectedWeight,
                    flags: [],
                  },
                ],
          },
        ],
        unreadable: fixture.unreadable,
      },
    ]);
    expect(model.parseWeek).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('drops out-of-region source cells for unreadable=%s', async (broken) => {
    const parsed = weekResult(0);
    const day = parsed.days[0];
    const original = day?.exercises[0];
    if (!day || !original) throw new Error('Missing week fixture');
    const exercise = {
      ...original,
      source_cells: [
        [2, 2],
        [4, 4],
        [3, 3],
        [1, 2],
        [5, 2],
        [2, 1],
        [2, 5],
        [0, 2],
        [2.5, 2],
        ['2', 2],
        [2, 2, 'PRIVATE_CELL_TEXT'],
      ],
      ...(broken ? { intensity_values: ['6', '6'] } : {}),
    };
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi
        .fn()
        .mockResolvedValue({ ...parsed, days: [{ ...day, exercises: [exercise] }] }),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        header_cells: [
          [1, 2, 'RPE'],
          [9, 9, 'header'],
        ],
        weeks: [
          {
            index: 0,
            cells: [
              [2, 2, '深蹲 4×8 112.5'],
              [4, 4, '6'],
            ],
          },
        ],
      });
    const source_cells = [
      [2, 2],
      [4, 4],
      [3, 3],
    ];
    expect(response.body.weeks).toEqual([
      {
        ...parsed,
        days: [{ ...day, exercises: broken ? [] : [{ ...exercise, source_cells }] }],
        unreadable: broken
          ? [
              {
                day_index: 1,
                weekday: 0,
                source_cells,
                reason: 'SETS_VALUES_MISMATCH',
                detail: { track: 'intensity', sets: 4, got: 2 },
              },
            ]
          : [],
      },
    ]);
    expect(model.parseWeek).toHaveBeenCalledTimes(1);
  });
  it.each([
    { fields: { name: undefined }, reason: 'MISSING_NAME' },
    { fields: { name: '   ' }, reason: 'MISSING_NAME' },
    { fields: { sets: undefined }, reason: 'MISSING_SETS' },
    { fields: { family_guess: 'PRIVATE_CELL_TEXT' }, reason: 'OTHER' },
  ])('locates $reason without leaking the failed exercise', async ({ fields, reason }) => {
    const parsed = weekResult(0);
    const day = parsed.days[0];
    if (!day) throw new Error('Missing week fixture');
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue({
        ...parsed,
        days: [
          {
            ...day,
            weekday: null,
            exercises: [
              {
                ...day.exercises[0],
                ...fields,
                note: 'PRIVATE_CELL_TEXT',
                source_cells: [[1, 1]],
              },
            ],
          },
        ],
      }),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ header_cells: [], weeks: [{ index: 0, cells: input.sheets[0]?.cells }] });
    expect(response.body.weeks).toEqual([
      {
        ...parsed,
        days: [{ ...day, weekday: null, exercises: [] }],
        unreadable: [{ day_index: 1, weekday: null, source_cells: [[1, 1]], reason, detail: null }],
      },
    ]);
    expect(response.text).not.toContain('PRIVATE_CELL_TEXT');
    expect(model.parseWeek).toHaveBeenCalledTimes(reason === 'OTHER' ? 2 : 1);
  });
  it.each(['fake model', 'HTTP adapter'])(
    'keeps readable exercises and locates a sets/intensity mismatch without retrying via %s',
    async (boundary) => {
      const parsed = weekResult(0);
      const day = parsed.days[0];
      const original = day?.exercises[0];
      if (!day || !original) throw new Error('Missing week fixture');
      const readable = { ...original, source_cells: [[2, 1]] };
      const broken = {
        ...readable,
        intensity_kind: 'rpe',
        intensity_values: ['6', '7', '8'],
        source_cells: [
          [3, 1],
          [3, 4],
        ],
      };
      const output = {
        ...parsed,
        days: [{ ...day, exercises: [readable, broken, readable] }],
      };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] }),
          ),
        );
      const adapter = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      const model = {
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek:
          boundary === 'HTTP adapter'
            ? vi.fn(adapter.parseWeek)
            : vi.fn().mockResolvedValue(output),
      };
      const ctx = await enabledContext(model);
      const created = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send(input);
      const response = await request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({
          header_cells: [],
          weeks: [
            {
              index: 0,
              cells: [
                [2, 1, '深蹲 4×8 112.5'],
                [3, 1, '卧推 4×8'],
                [3, 4, '6/7/8'],
              ],
            },
          ],
        });
      expect(response.status).toBe(200);
      expect(response.body.weeks).toEqual([
        {
          ...parsed,
          days: [{ ...day, exercises: [readable, readable] }],
          unreadable: [
            {
              day_index: 1,
              weekday: 0,
              source_cells: [
                [3, 1],
                [3, 4],
              ],
              reason: 'SETS_VALUES_MISMATCH',
              detail: { track: 'intensity', sets: 4, got: 3 },
            },
          ],
        },
      ]);
      expect(model.parseWeek).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(boundary === 'HTTP adapter' ? 1 : 0);
    },
  );
  it('drops date-only weeks and renumbers the remaining training weeks', async () => {
    const weeks = [0, 1, 2, 3].map((index) => ({
      index,
      label: `W${String(index + 1)}`,
      start_date: null,
      training_days: 5,
      region: { r1: index * 3 + 1, c1: 2, r2: index * 3 + 3, c2: 4 },
    }));
    const model = {
      outline: vi.fn<PlanImportModel['outline']>(({ sheets }) =>
        Promise.resolve({
          ...outline,
          sheet: sheets[0]?.name ?? '',
          weeks: sheets[0]?.name === outline.sheet ? weeks : [],
        }),
      ),
      parseWeek: vi.fn(),
    };
    const ctx = await enabledContext(model);
    const response = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({
        ...input,
        sheets: [
          {
            name: '2026',
            cells: [
              [1, 2, '2026-01-05'],
              [2, 3, '休息'],
              [3, 4, '112.5'],
              [4, 2, '卧推'],
              [7, 2, '1/19'],
              [7, 3, '星期一'],
              [8, 2, '休息'],
              [7, 1, '区域外动作'],
              [8, 5, '区域外动作'],
              [12, 4, '深蹲 4×8'],
            ],
          },
          {
            name: 'Other',
            cells: [
              [1, 2, '其他页的动作'],
              [7, 2, '其他页的动作'],
            ],
          },
        ],
      });
    expect(response.status).toBe(200);
    expect(response.body.weeks).toEqual([
      { ...weeks[1], index: 0, region: { ...weeks[1]?.region, sheet: outline.sheet } },
      { ...weeks[3], index: 1, region: { ...weeks[3]?.region, sheet: outline.sheet } },
    ]);
    expect(await ctx.db.selectFrom('plan_import_runs').selectAll().execute()).toHaveLength(1);
  });
  it('rejects outlines containing only calendar labels, rest and numbers without a quota row', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    const labels = [
      '2026-01-05',
      '46027',
      '1/5',
      '01/05',
      '周一',
      '周日',
      '星期天',
      '星期三',
      'Mon',
      'Tuesday',
      'Wed.',
      'Thursday',
      'Fri',
      'Saturday',
      'Sun',
      'Day1',
      'Day 2',
      'D3',
      '第4天',
      '休息',
      '112.5',
      '-3',
      '+2',
      '0',
    ];
    for (const label of labels) {
      const response = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send({ ...input, sheets: [{ name: '2026', cells: [[1, 1, label]] }] });
      expect(response.status, label).toBe(422);
      expect(response.body).toEqual({ error: 'NO_TRAINING_WEEKS' });
    }
    expect(model.outline).toHaveBeenCalledTimes(labels.length);
    expect(await ctx.db.selectFrom('plan_import_runs').selectAll().execute()).toEqual([]);
    const status = await request(ctx.app)
      .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
      .set(auth(ctx.coachToken));
    expect(status.body.remaining_today).toBe(3);
  });
  it.each([
    { layout: 'horizontal', reported: 5, expected: 2 },
    { layout: 'vertical', reported: 5, expected: 2 },
    { layout: 'horizontal', reported: 1, expected: 1 },
    { layout: 'uncovered', reported: 5, expected: 5 },
  ])(
    'bounds impossible training_days for $layout blocks ($reported -> $expected)',
    async ({ layout, reported, expected }) => {
      const cells: [number, number, string][] = [
        [1, 1, 'Day1'],
        [1, 3, 'Day2'],
        [1, 5, 'Day3'],
        [2, 1, '深蹲'],
        [2, 3, '卧推'],
        [2, 5, '休息'],
      ];
      if (layout === 'vertical') {
        for (const cell of cells) [cell[0], cell[1]] = [cell[1], cell[0]];
      }
      if (layout === 'uncovered') {
        for (const cell of cells) cell[0] += 1;
        cells.push([1, 1, '未归入日块的硬拉']);
      }
      const week = {
        index: 0,
        label: 'W1',
        start_date: null,
        training_days: reported,
        region: { r1: 1, c1: 1, r2: 6, c2: 6 },
      };
      const ctx = await enabledContext({
        outline: vi.fn().mockResolvedValue({ ...outline, weeks: [week] }),
        parseWeek: vi.fn(),
      });
      const response = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send({ ...input, sheets: [{ name: '2026', cells }] });
      expect(response.status).toBe(200);
      expect(response.body.weeks).toEqual([
        { ...week, training_days: expected, region: { ...week.region, sheet: outline.sheet } },
      ]);
    },
  );
  it('returns a day-only week in table order without inferring simplified names', async () => {
    const day = weekResult(0).days[0];
    const exercise = day?.exercises[0];
    const firstWeek = outline.weeks[0];
    if (!day || !exercise || !firstWeek) throw new Error('Missing week fixture');
    const parsed = {
      index: 0,
      start_date: null,
      unreadable: [],
      days: [1, 2, 3, 4].map((day_index) => ({
        ...day,
        weekday: null,
        day_index,
        exercises: [{ ...exercise, name: '杠铃深蹲' }],
      })),
    };
    const dayOutline = {
      ...outline,
      weeks: [{ ...firstWeek, training_days: 4, region: { r1: 1, c1: 1, r2: 8, c2: 2 } }],
    };
    const cells = [1, 2, 3, 4].flatMap((index) => [
      [index * 2 - 1, 1, `Day${String(index)}`],
      [index * 2, 2, '槓鈴深蹲 4×8 112.5'],
    ]);
    const ctx = await enabledContext({
      outline: vi.fn().mockResolvedValue(dayOutline),
      parseWeek: vi.fn().mockResolvedValue(parsed),
    });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [{ name: '2026', cells }] });
    expect(created.status).toBe(200);
    expect(created.body.weeks).toEqual(
      dayOutline.weeks.map((week) => ({
        ...week,
        region: { ...week.region, sheet: dayOutline.sheet },
      })),
    );
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ weeks: [{ index: 0, cells }], header_cells: [] });
    expect(response.status).toBe(200);
    expect(response.body.weeks).toEqual([parsed]);
  });
  it('rejects mixed weekdays and invalid day order with week BAD_OUTPUT', async () => {
    const firstDay = { weekday: 0, day_index: 1, rest: true, exercises: [] };
    const secondDay = { weekday: 2, day_index: 2, rest: true, exercises: [] };
    const parsed = {
      index: 0,
      start_date: null,
      unreadable: [],
      days: [firstDay, secondDay],
    };
    const parseWeek = vi.fn().mockResolvedValue(parsed);
    const ctx = await enabledContext({ outline: vi.fn().mockResolvedValue(outline), parseWeek });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const sendWeek = () =>
      request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({ weeks: [{ index: 0, cells: [[1, 1, '周一、周三休息']] }], header_cells: [] });
    expect((await sendWeek()).body.weeks).toEqual([{ ...parsed, days: [] }]);
    for (const days of [
      [{ ...firstDay, weekday: null }, secondDay],
      [firstDay, { ...secondDay, weekday: 0 }],
      [firstDay, { ...secondDay, day_index: 1 }],
      [
        { ...firstDay, day_index: 2 },
        { ...secondDay, day_index: 1 },
      ],
      [{ ...firstDay, day_index: 0 }, secondDay],
    ]) {
      parseWeek.mockClear().mockResolvedValue({ ...parsed, days });
      const response = await sendWeek();
      expect(response.status).toBe(200);
      expect(response.body.weeks).toEqual([
        { index: 0, error: 'PARSE_FAILED', reason: 'BAD_OUTPUT' },
      ]);
      expect(parseWeek).toHaveBeenCalledTimes(2);
    }
  });
  it.each([
    { kind: 'rpe', value: '6', cells: '深蹲 1×8 RPE 6 227.5kg', flags: [] },
    { kind: 'rir', value: '2', cells: '深蹲 1×8 RIR 2 227.5kg', flags: [] },
    { kind: 'pct', value: '75', cells: '深蹲 1×8 75% 227.5kg', flags: [] },
    { kind: 'rpe', value: '6', cells: '深蹲 1×8 RPE 6', flags: ['inferred'] },
    { kind: 'rpe', value: '6.5', cells: '深蹲 1×8 227.5kg', flags: ['inferred'] },
  ])(
    'returns both tracks with evidence flags for $cells / $value',
    async ({ kind, value, cells, flags }) => {
      const result = weekResult(0);
      const exercise = {
        source_cells: [],
        unparsed: [],
        name: '深蹲',
        sets: 1,
        reps: '8',
        intensity_kind: kind,
        intensity_values: [value],
        weight_values: ['227.5'],
        note: '',
        family_guess: 'squat',
        flags: [],
      };
      const parsed = {
        ...result,
        days: [{ weekday: 0, day_index: 1, rest: false, exercises: [exercise] }],
      };
      const ctx = await enabledContext({
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek: vi.fn().mockResolvedValue(parsed),
      });
      const created = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send(input);
      const response = await request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({ weeks: [{ index: 0, cells: [[1, 1, cells]] }], header_cells: [] });
      expect(response.status).toBe(200);
      expect(response.body.weeks).toEqual([
        {
          ...parsed,
          days: [{ weekday: 0, day_index: 1, rest: false, exercises: [{ ...exercise, flags }] }],
        },
      ]);
    },
  );
  it.each([
    {
      field: 'intensity_values',
      values: ['6', '6'],
      reason: 'SETS_VALUES_MISMATCH',
      detail: { track: 'intensity', sets: 1, got: 2 },
    },
    {
      field: 'weight_values',
      values: ['227.5', '227.5'],
      reason: 'SETS_VALUES_MISMATCH',
      detail: { track: 'weight', sets: 1, got: 2 },
    },
    {
      field: 'intensity_values',
      values: ['<=6'],
      reason: 'OTHER',
      detail: null,
    },
    {
      field: 'intensity_values',
      values: ['8-9'],
      reason: 'OTHER',
      detail: null,
    },
    {
      field: 'weight_values',
      values: ['-5'],
      reason: 'OTHER',
      detail: null,
    },
    {
      field: 'weight_values',
      values: ['PRIVATE_CELL_TEXT'],
      reason: 'OTHER',
      detail: null,
    },
  ])('isolates malformed $field: $values as $reason', async ({ field, values, reason, detail }) => {
    const exercise = {
      unparsed: [],
      name: '深蹲',
      sets: 1,
      reps: '8',
      intensity_kind: 'rpe',
      intensity_values: ['6'],
      weight_values: ['227.5'],
      note: '',
      family_guess: 'squat',
      flags: [],
      source_cells: [[1, 1]],
    };
    const parsed = {
      index: 0,
      start_date: null,
      days: [{ weekday: 0, day_index: 1, rest: false, exercises: [exercise] }],
      unreadable: [],
    };
    const parseWeek = vi.fn().mockResolvedValue(parsed);
    const ctx = await enabledContext({ outline: vi.fn().mockResolvedValue(outline), parseWeek });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const sendWeek = () =>
      request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({
          weeks: [{ index: 0, cells: [[1, 1, '深蹲 1×8 RPE 6 227.5kg']] }],
          header_cells: [],
        });
    expect((await sendWeek()).body.weeks).toEqual([parsed]);
    parseWeek.mockResolvedValue({
      ...parsed,
      days: [
        { weekday: 0, day_index: 1, rest: false, exercises: [{ ...exercise, [field]: values }] },
      ],
    });
    const response = await sendWeek();
    expect(response.status).toBe(200);
    expect(response.body.weeks).toEqual([
      {
        ...parsed,
        days: [{ ...parsed.days[0], exercises: [] }],
        unreadable: [{ day_index: 1, weekday: 0, source_cells: [[1, 1]], reason, detail }],
      },
    ]);
    expect(response.text).not.toContain('PRIVATE_CELL_TEXT');
    expect(parseWeek).toHaveBeenCalledTimes(reason === 'OTHER' ? 3 : 2);
  });
  it('ignores empty sheets and sends only the content sheet to the model', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    const response = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({
        ...input,
        sheets: [
          { name: 'Empty before', cells: [] },
          ...input.sheets,
          { name: 'Empty after', cells: [] },
        ],
      });
    expect(response.status).toBe(200);
    expect(response.body.weeks).toEqual(
      outline.weeks.map((week) => ({ ...week, region: { ...week.region, sheet: outline.sheet } })),
    );
    expect(model.outline).toHaveBeenCalledTimes(1);
    expect(model.outline.mock.calls[0]?.[0]).toEqual({ sheets: input.sheets });
  });
  it('rejects all-empty sheets without calling the model or creating a quota row', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    const response = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({
        ...input,
        sheets: [
          { name: 'Empty one', cells: [] },
          { name: 'Empty two', cells: [] },
        ],
      });
    expect(response.status).toBe(422);
    expect(response.body).toEqual({ error: 'NO_TRAINING_WEEKS' });
    expect(model.outline).not.toHaveBeenCalled();
    expect(await ctx.db.selectFrom('plan_import_runs').selectAll().execute()).toEqual([]);
  });
  it.each(['MODEL_BUSY', 'OUTPUT_TOO_LONG'] as const)(
    'returns outline failure reason %s without counting quota',
    async (reason) => {
      const model = {
        outline: vi.fn().mockRejectedValue(new PlanImportModelError(reason)),
        parseWeek: vi.fn(),
      };
      const ctx = await enabledContext(model);
      const response = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send(input);
      expect(response.status).toBe(502);
      expect(response.body).toEqual({ error: 'PARSE_FAILED', reason });
      expect(model.outline).toHaveBeenCalledTimes(2);
      const status = await request(ctx.app)
        .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
        .set(auth(ctx.coachToken));
      expect(status.body.remaining_today).toBe(3);
    },
  );
  it('does not multiply the adapter retry at the HTTP orchestration boundary', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ choices: [{ finish_reason: 'length', message: { content: '{' } }] }),
        ),
      );
    const adapter = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const ctx = await enabledContext({
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: adapter.parseWeek,
    });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ header_cells: [], weeks: [{ index: 0, cells: input.sheets[0]?.cells }] });
    expect(response.body).toEqual({
      weeks: [{ index: 0, error: 'PARSE_FAILED', reason: 'OUTPUT_TOO_LONG' }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('scopes quota to both coach and trainee', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    for (let i = 0; i < 3; i++)
      await request(ctx.app).post('/coach/plan-imports').set(auth(ctx.coachToken)).send(input);
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
          .set(auth(ctx.otherCoachToken))
      ).body.remaining_today,
    ).toBe(3);
    await ctx.db
      .insertInto('bind_requests')
      .values({
        student_id: ids.otherStudent,
        coach_id: ids.coach,
        status: 'accepted',
        expired_at: new Date(),
      })
      .execute();
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.otherStudent}`)
          .set(auth(ctx.coachToken))
      ).body.remaining_today,
    ).toBe(3);
  });
  it('accepts edited cells, enforces twelve distinct weeks, and does not log successful cell text', async () => {
    const logs: string[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn(({ index }: WeekInput) => Promise.resolve(weekResult(index))),
    };
    const ctx = await enabledContext(model, logger);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const path = `/coach/plan-imports/${String(created.body.import_id)}/weeks`;
    const cells = [[1, 1, 'PRIVATE_EDITED_CELL 4×8 112.5']];
    const weeks = Array.from({ length: 12 }, (_, index) => ({ index, cells }));
    const post = (body: unknown) =>
      request(ctx.app).post(path).set(auth(ctx.coachToken)).send(body);
    expect((await post({ header_cells: [], weeks: [...weeks, { index: 12, cells }] })).status).toBe(
      400,
    );
    expect(
      (
        await post({
          header_cells: [],
          weeks: [
            { index: 0, cells },
            { index: 0, cells },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (await post({ header_cells: [[1, 1, 'x'.repeat(400001)]], weeks: [{ index: 0, cells }] }))
        .status,
    ).toBe(413);
    expect(model.parseWeek).not.toHaveBeenCalled();
    expect((await post({ header_cells: [], weeks })).status).toBe(200);
    expect(model.parseWeek.mock.calls[0]?.[0].cells).toEqual(cells);
    expect(logs.join('')).not.toContain('PRIVATE_EDITED_CELL');
    expect(logs.join('')).not.toContain('深蹲');
  });
  it.each(['MODEL_BUSY', 'OUTPUT_TOO_LONG', 'BAD_OUTPUT', 'REGION_SUSPECT'] as const)(
    'returns safe %s for the failed week while keeping its neighbour',
    async (reason) => {
      const model: PlanImportModel = {
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek: vi.fn(({ index }: WeekInput) =>
          index === 0
            ? Promise.reject(new PlanImportModelError(reason))
            : Promise.resolve(weekResult(index)),
        ),
      };
      const ctx = await enabledContext(model);
      const created = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send(input);
      const response = await request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({
          header_cells: [],
          weeks: [0, 1].map((index) => ({ index, cells: input.sheets[0]?.cells })),
        });
      expect(response.status).toBe(200);
      expect(response.body.weeks).toEqual([
        { index: 0, error: 'PARSE_FAILED', reason },
        weekResult(1),
      ]);
      expect(model.parseWeek).toHaveBeenCalledTimes(3);
    },
  );
  it('caps cell text at 400k characters and retains headers plus newest rows within the outline budget', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    const cells = Array.from({ length: 1000 }, (_, index) => [index + 1, 1, '深'.repeat(400)]);
    const body = { ...input, sheets: [{ name: '2026', cells }] };
    const response = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(body);
    expect(response.status).toBe(200);
    const forwarded = model.outline.mock.calls[0]?.[0].sheets[0].cells as [
      number,
      number,
      string,
    ][];
    expect(forwarded.slice(0, 40).map((cell) => cell[0])).toEqual(
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    expect(forwarded.at(-1)?.[0]).toBe(1000);
    expect(forwarded.reduce((sum, cell) => sum + cell[2].length, 0)).toBeLessThanOrEqual(60_000);
    expect(response.body.truncated_rows).toBe(1000 - forwarded.length);
    expect(response.body.truncated_rows).toBeGreaterThan(0);
    const over = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [{ name: '2026', cells: [[1, 1, 'x'.repeat(400_001)]] }] });
    expect(over.status).toBe(413);
    expect(model.outline).toHaveBeenCalledTimes(1);
  });
  it('does not count failed outlines, retries once, and never logs or returns model error text', async () => {
    const privateText = 'PRIVATE_CELL_SENTINEL_深蹲';
    const logs: string[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const model = {
      outline: vi.fn().mockRejectedValue(new Error(privateText)),
      parseWeek: vi.fn(),
    };
    const ctx = await enabledContext(model, logger);
    const result = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [{ name: '2026', cells: [[1, 1, privateText]] }] });
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ error: 'PARSE_FAILED', reason: 'BAD_OUTPUT' });
    expect(model.outline).toHaveBeenCalledTimes(2);
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
          .set(auth(ctx.coachToken))
      ).body.remaining_today,
    ).toBe(3);
    expect(logs.join('')).not.toContain(privateText);
    expect(logs.join('')).not.toContain('test-placeholder');
  });
  it('rejects foreign trainees and requires a coach for every endpoint', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.otherStudent}`)
          .set(auth(ctx.coachToken))
      ).status,
    ).toBe(404);
    expect(
      (
        await request(ctx.app)
          .post('/coach/plan-imports')
          .set(auth(ctx.coachToken))
          .send({ ...input, trainee_id: ids.otherStudent })
      ).status,
    ).toBe(404);
    for (const token of [ctx.traineeToken, ctx.otherStudentToken]) {
      expect(
        (
          await request(ctx.app)
            .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
            .set(auth(token))
        ).status,
      ).toBe(403);
      expect(
        (await request(ctx.app).post('/coach/plan-imports').set(auth(token)).send(input)).status,
      ).toBe(403);
      expect(
        (
          await request(ctx.app)
            .post(`/coach/plan-imports/${ids.exercise}/weeks`)
            .set(auth(token))
            .send({})
        ).status,
      ).toBe(403);
    }
    expect(model.outline).not.toHaveBeenCalled();
  });
  it('rejects cross-coach imports and a ninth weeks call without spending outline quota', async () => {
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const path = `/coach/plan-imports/${String(created.body.import_id)}/weeks`;
    const body = { header_cells: [], weeks: [{ index: 0, cells: input.sheets[0]?.cells }] };
    expect(
      (await request(ctx.app).post(path).set(auth(ctx.otherCoachToken)).send(body)).status,
    ).toBe(404);
    for (let i = 0; i < 8; i++)
      expect((await request(ctx.app).post(path).set(auth(ctx.coachToken)).send(body)).status).toBe(
        200,
      );
    expect((await request(ctx.app).post(path).set(auth(ctx.coachToken)).send(body)).status).toBe(
      409,
    );
    expect(model.parseWeek).toHaveBeenCalledTimes(8);
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
          .set(auth(ctx.coachToken))
      ).body.remaining_today,
    ).toBe(2);
  });
  it('resets quota at Shanghai midnight and expires yesterday imports', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-22T15:59:59Z') });
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const status = () =>
      request(ctx.app)
        .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
        .set(auth(ctx.coachToken));
    expect((await status()).body.remaining_today).toBe(2);
    vi.setSystemTime(new Date('2026-10-22T16:00:00Z'));
    expect((await status()).body.remaining_today).toBe(3);
    expect(
      (
        await request(ctx.app)
          .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
          .set(auth(ctx.coachToken))
          .send({ header_cells: [], weeks: [{ index: 0, cells: input.sheets[0]?.cells }] })
      ).status,
    ).toBe(404);
    expect(model.parseWeek).not.toHaveBeenCalled();
  });
  it('rejects filename fields instead of accepting or forwarding them', async () => {
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
    };
    const ctx = await enabledContext(model);
    for (const body of [
      { ...input, filename: 'private.xlsx' },
      { ...input, sheets: [{ ...input.sheets[0], filename: 'private.xlsx' }] },
    ]) {
      expect(
        (await request(ctx.app).post('/coach/plan-imports').set(auth(ctx.coachToken)).send(body))
          .status,
      ).toBe(400);
    }
    expect(model.outline).not.toHaveBeenCalled();
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    expect(model.outline.mock.calls[0]?.[0]).toEqual({ sheets: input.sheets });
    expect(
      (
        await request(ctx.app)
          .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
          .set(auth(ctx.coachToken))
          .send({
            filename: 'private.xlsx',
            header_cells: [],
            weeks: [{ index: 0, cells: input.sheets[0]?.cells }],
          })
      ).status,
    ).toBe(400);
    expect(model.parseWeek).not.toHaveBeenCalled();
  });
  it.each([
    {
      label: 'RPE digit string 6788',
      cells: ['4*8', 'rpe', '6788'],
      intensity_kind: 'rpe' as const,
      weight_values: [],
      sets: 4,
      reps: '8',
      intensity_values: ['6', '7', '8', '8'],
      flags: [],
    },
    {
      label: 'RPE digit string 5677',
      cells: ['4*8', 'rpe', '5677'],
      intensity_kind: 'rpe' as const,
      weight_values: [],
      sets: 4,
      reps: '8',
      intensity_values: ['5', '6', '7', '7'],
      flags: [],
    },
    {
      label: 'RPE range endpoints',
      cells: ['4*8', 'rpe8-9'],
      intensity_kind: 'rpe' as const,
      weight_values: [],
      sets: 4,
      reps: '8',
      intensity_values: ['8', '8', '9', '9'],
      flags: [],
    },
    {
      label: 'broadcast weight',
      cells: ['4*8', '120'],
      intensity_kind: null,
      intensity_values: [],
      sets: 4,
      reps: '8',
      weight_values: ['120', '120', '120', '120'],
      flags: [],
    },
    {
      label: 'absent weight',
      cells: ['4*8', '120'],
      intensity_kind: null,
      intensity_values: [],
      sets: 4,
      reps: '8',
      weight_values: ['125', '125', '125', '125'],
      flags: ['inferred'],
    },
    {
      label: 'unreadable sets sentinel',
      cells: ['深蹲 力竭'],
      intensity_kind: null,
      weight_values: [],
      sets: 0,
      reps: '',
      intensity_values: [],
      flags: [],
    },
  ])(
    'checks inferred evidence for $label',
    async ({ cells, intensity_kind, sets, reps, intensity_values, weight_values, flags }) => {
      const parsed = weekResult(0);
      const exercise = parsed.days[0]?.exercises[0];
      if (!exercise) throw new Error('missing fixture exercise');
      Object.assign(exercise, {
        intensity_kind,
        sets,
        reps,
        intensity_values,
        weight_values,
        ...(sets === 0 ? { unparsed: [{ field: 'reps', text: '力竭' }] } : {}),
      });
      const ctx = await enabledContext({
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek: vi.fn().mockResolvedValue(parsed),
      });
      const created = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send(input);
      const response = await request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({
          header_cells: [],
          weeks: [{ index: 0, cells: cells.map((text, col) => [1, col + 1, text]) }],
        });
      expect(response.status).toBe(200);
      expect(response.body.weeks[0].days[0].exercises[0]).toEqual({ ...exercise, flags });
    },
  );
  it('adds inferred for new values, sets or reps using only that week, and preserves model flags', async () => {
    const model: PlanImportModel = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn(({ index }: WeekInput) => {
        const result = weekResult(index);
        const exercise = result.days[0]?.exercises[0];
        if (!exercise) throw new Error('missing fixture exercise');
        if (index === 0) exercise.weight_values = ['120', '120', '120', '120'];
        if (index === 1) {
          exercise.sets = 5;
          exercise.weight_values = [];
        }
        if (index === 2) exercise.reps = '9+';
        if (index === 3) exercise.flags = ['inferred', 'note_fallback'];
        if (index === 4) {
          exercise.weight_values = ['112.50', '112.50', '112.50', '112.50'];
        }
        return Promise.resolve(result);
      }),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const result = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        header_cells: [[1, 1, '120 5 9']],
        weeks: Array.from({ length: 5 }, (_, index) => ({ index, cells: input.sheets[0]?.cells })),
      });
    expect(result.status).toBe(200);
    expect(result.body.weeks.map((week: WeekResult) => week.days[0]?.exercises[0]?.flags)).toEqual([
      ['inferred'],
      ['inferred'],
      ['inferred'],
      ['inferred', 'note_fallback'],
      [],
    ]);
  });
  it('parses at most four weeks at once, retries once, and isolates a failed week', async () => {
    let active = 0;
    let peak = 0;
    const attempts = new Map<number, number>();
    const model: PlanImportModel = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn(async ({ index }: WeekInput) => {
        active++;
        peak = Math.max(peak, active);
        const attempt = (attempts.get(index) ?? 0) + 1;
        attempts.set(index, attempt);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        if (index === 2 || (index === 3 && attempt === 1)) throw new Error('private cell content');
        return weekResult(index);
      }),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const result = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        header_cells: [],
        weeks: Array.from({ length: 8 }, (_, index) => ({ index, cells: input.sheets[0]?.cells })),
      });
    expect(result.status).toBe(200);
    expect(result.body.weeks).toEqual(
      Array.from({ length: 8 }, (_, index) =>
        index === 2 ? { index, error: 'PARSE_FAILED', reason: 'BAD_OUTPUT' } : weekResult(index),
      ),
    );
    expect(peak).toBe(4);
    expect(attempts.get(2)).toBe(2);
    expect(attempts.get(3)).toBe(2);
    expect(
      (
        await request(ctx.app)
          .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
          .set(auth(ctx.coachToken))
      ).body.remaining_today,
    ).toBe(2);
  });
  it('counts only successful outlines and refuses a fourth success', async () => {
    const model = { outline: vi.fn().mockResolvedValue(outline), parseWeek: vi.fn() };
    const ctx = await enabledContext(model);
    const status = () =>
      request(ctx.app)
        .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
        .set(auth(ctx.coachToken));
    const post = () =>
      request(ctx.app).post('/coach/plan-imports').set(auth(ctx.coachToken)).send(input);
    expect((await status()).body).toEqual({ enabled: true, daily_limit: 3, remaining_today: 3 });
    model.outline.mockResolvedValueOnce({ ...outline, weeks: [] });
    const noWeeks = await post();
    expect(noWeeks.status).toBe(422);
    expect(noWeeks.body).toEqual({ error: 'NO_TRAINING_WEEKS' });
    expect((await status()).body.remaining_today).toBe(3);
    for (let remaining = 2; remaining >= 0; remaining--) {
      const result = await post();
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        ...outline,
        truncated_rows: 0,
        import_id: expect.any(String),
      });
      expect((await status()).body.remaining_today).toBe(remaining);
    }
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'IMPORT_DAILY_LIMIT', remaining_today: 0 });
    expect(model.outline).toHaveBeenCalledTimes(4);
  });
  it('starts without a key and disables both import steps', async () => {
    const ctx = await makeContext();
    contexts.push(ctx);
    const status = await request(ctx.app)
      .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
      .set(auth(ctx.coachToken));
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ enabled: false, daily_limit: 3, remaining_today: 0 });
    for (const path of ['/coach/plan-imports', `/coach/plan-imports/${ids.exercise}/weeks`]) {
      const response = await request(ctx.app).post(path).set(auth(ctx.coachToken)).send({});
      expect(response.status).toBe(404);
    }
  });
});

// All grounding fixtures are invented; no source workbook data is used here.
const groundingExercise = (source_cells: [number, number][], name = '合成动作甲') => ({
  name,
  source_cells,
  unparsed: [],
  sets: 2,
  reps: '11',
  intensity_kind: null,
  intensity_values: [],
  weight_values: [],
  note: '',
  family_guess: null,
  flags: [],
});

async function groundingResponse(
  days: unknown[],
  cells: [number, number, string][],
  start_date: string | null = null,
) {
  const model = {
    outline: vi.fn().mockResolvedValue(outline),
    parseWeek: vi.fn().mockResolvedValue({ index: 0, start_date, days }),
  };
  const ctx = await enabledContext(model);
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send(input);
  return compareGroundingResponses(ctx, String(created.body.import_id), cells);
}

async function compareGroundingResponses(
  ctx: TestContext,
  importId: string,
  cells: WeekInput['cells'],
  header_cells: WeekInput['header_cells'] = [],
) {
  const send = async (options: { partial_weekdays?: true }) => {
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${importId}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ ...options, header_cells, weeks: [{ index: 0, cells }] });
    expect(response.status).toBe(200);
    return response.body.weeks[0] as WeekResult;
  };
  const legacy = await send({});
  const partial = await send({ partial_weekdays: true });
  const comparable = structuredClone(partial);
  if ('days' in comparable) {
    for (const day of comparable.days) delete day.label;
  }
  expect(comparable, 'partial_weekdays=true must preserve legacy grounding').toEqual(legacy);
  return partial;
}

describe('sheet grounding', () => {
  it.each([false, true])(
    'keeps labels with recovered header blocks (calendar=%s)',
    async (calendar) => {
      const { headings, body, days } = regroupFixture(calendar);
      const reply = days.map((day, i) => ({
        ...day,
        label_cell: i < 4 ? [0] : headings[i - 4]?.slice(0, 2),
      }));
      const week = await groundingResponse(reply, [...headings, ...body]);
      expect(week.days.map((day) => day.label)).toEqual(
        headings.map(([row, col, text]) => ({ cell: [row, col], text })),
      );
    },
  );

  it('adds the original label without changing legacy cross-row diagnostics', async () => {
    const source: [number, number][] = [
      [1, 1],
      [2, 1],
      [2, 2],
    ];
    const week = await groundingResponse(
      [
        {
          weekday: 0,
          day_index: 1,
          rest: false,
          label_cell: [1, 1],
          exercises: [groundingExercise(source)],
        },
      ],
      [
        [1, 1, '合成日标签'],
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
      ],
    );
    expect(week.days[0]?.label).toEqual({ cell: [1, 1], text: '合成日标签' });
    expect(week.unreadable).toMatchObject([{ reason: 'OTHER', source_cells: source }]);
  });

  it('grounding case 1 normalizes serial dates only at model inputs', async () => {
    const cells: [number, number, string][] = [
      [1, 1, '36526'],
      [2, 1, '合成动作甲'],
      [2, 2, '2×11'],
    ];
    const model = {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
    };
    const ctx = await enabledContext(model);
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [{ name: '2026', cells }] });
    expect(created.status).toBe(200);
    await compareGroundingResponses(ctx, String(created.body.import_id), cells, [[9, 9, '73050']]);
    expect(model.outline.mock.calls[0]?.[0]).toMatchObject({
      sheets: [{ cells: [[1, 1, '2000-01-01'], ...cells.slice(1)] }],
    });
    expect(model.parseWeek).toHaveBeenCalledTimes(2);
    for (const [week] of model.parseWeek.mock.calls) {
      expect(week).toMatchObject({
        cells: [[1, 1, '2000-01-01'], ...cells.slice(1)],
        header_cells: [[9, 9, '2099-12-31']],
      });
    }
    expect(cells[0]?.[2]).toBe('36526');
  });
  it('grounding case 2 anchors weekdays across an empty horizontal column block', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: 0,
          day_index: 1,
          rest: false,
          exercises: [
            groundingExercise([
              [2, 1],
              [2, 2],
            ]),
          ],
        },
        {
          weekday: 1,
          day_index: 2,
          rest: false,
          exercises: [
            groundingExercise([
              [2, 7],
              [2, 8],
            ]),
          ],
        },
      ],
      [
        [1, 1, '2032-03-01'],
        [1, 4, '2032-03-02'],
        [1, 7, '2032-03-03'],
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
        [2, 7, '合成动作甲'],
        [2, 8, '2×11'],
      ],
      '2032-04-05',
    );
    expect(week.days.map((day) => day.weekday)).toEqual([0, 2]);
    expect(week.start_date).toBe('2032-03-01');
    expect(week.unreadable).toEqual([]);
  });

  it('grounding case 3 regroups four day blocks scattered across seven model days', async () => {
    const cells: [number, number, string][] = [
      [1, 1, 'Mon'],
      [1, 4, 'Wed'],
      [1, 7, 'Fri'],
      [1, 10, 'Sun'],
    ];
    const exercises = Array.from({ length: 8 }, (_, index) => {
      const row = index < 4 ? 2 : 3;
      const col = (index % 4) * 3 + 1;
      cells.push([row, col, '合成动作甲'], [row, col + 1, '2×11']);
      return groundingExercise([
        [row, col],
        [row, col + 1],
      ]);
    });
    const days = Array.from({ length: 7 }, (_, index) => ({
      weekday: index,
      day_index: index + 1,
      rest: false,
      exercises: index === 6 ? exercises.slice(6) : [exercises[index]],
    }));
    const week = await groundingResponse(days, cells);
    expect(
      week.days.map((day) => ({
        weekday: day.weekday,
        day_index: day.day_index,
        count: day.exercises.length,
      })),
    ).toEqual([0, 2, 4, 6].map((weekday, index) => ({ weekday, day_index: index + 1, count: 2 })));
    expect(week.unreadable).toEqual([]);
  });

  it('grounding case 4 locates an exercise that swallowed another named row', async () => {
    const source: [number, number][] = [
      [2, 1],
      [2, 2],
      [3, 1],
      [3, 2],
    ];
    const week = await groundingResponse(
      [{ weekday: 0, day_index: 1, rest: false, exercises: [groundingExercise(source)] }],
      [
        [1, 1, 'Mon'],
        [1, 5, 'Thu'],
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
        [3, 1, '合成动作乙'],
        [3, 2, '2×11'],
        [2, 5, '合成动作丙'],
      ],
    );
    expect(week.days[0]?.exercises).toEqual([]);
    expect(week.unreadable).toEqual([
      { day_index: 1, weekday: 0, source_cells: source, reason: 'OTHER', detail: null },
    ]);
  });

  it('grounding case 5 locates continuation sets relegated to a note', async () => {
    const source: [number, number][] = [
      [2, 1],
      [2, 2],
      [3, 2],
    ];
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [{ ...groundingExercise(source), note: '追加组：5×9' }],
        },
      ],
      [
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
        [3, 2, '5×9'],
      ],
    );
    expect(week.days[0]?.exercises).toEqual([]);
    expect(week.unreadable).toEqual([
      { day_index: 1, weekday: null, source_cells: source, reason: 'OTHER', detail: null },
    ]);
  });

  it('grounding case 6 reports numeric errors only with a supported track and source text', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [2, 1],
                [2, 2],
              ]),
              reps: '17m',
            },
            {
              ...groundingExercise([
                [3, 1],
                [3, 2],
              ]),
              weight_values: [null],
            },
            {
              ...groundingExercise([
                [4, 1],
                [4, 2],
              ]),
              intensity_kind: 'rpe',
              intensity_values: ['<=4'],
            },
          ],
        },
      ],
      [
        [2, 1, '合成动作甲'],
        [2, 2, '17m'],
        [3, 1, '合成动作甲'],
        [3, 2, '随意'],
        [4, 1, '合成动作甲'],
        [4, 2, '<=4'],
      ],
    );
    expect(week.unreadable.map(({ reason, detail }) => ({ reason, detail }))).toEqual([
      { reason: 'OTHER', detail: null },
      { reason: 'OTHER', detail: null },
      { reason: 'INVALID_NUMBER', detail: { track: 'intensity', value: '<=4' } },
    ]);
  });

  it('grounding case 7 moves zero-set warmups to located unreadable entries', async () => {
    const source: [number, number][] = [[2, 1]];
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [{ ...groundingExercise(source, '合成热身准备'), sets: 0 }],
        },
      ],
      [[2, 1, '合成热身准备']],
    );
    expect(week.days[0]?.exercises).toEqual([]);
    expect(week.unreadable).toEqual([
      { day_index: 1, weekday: null, source_cells: source, reason: 'MISSING_SETS', detail: null },
    ]);
  });
  it('grounds unordered vertical headers and partial dates from a source year', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: 0,
          day_index: 1,
          rest: false,
          exercises: [
            groundingExercise([
              [2, 2],
              [2, 3],
            ]),
          ],
        },
        {
          weekday: 1,
          day_index: 2,
          rest: false,
          exercises: [
            groundingExercise([
              [5, 2],
              [5, 3],
            ]),
          ],
        },
        {
          weekday: 2,
          day_index: 3,
          rest: false,
          exercises: [
            groundingExercise([
              [8, 2],
              [8, 3],
            ]),
          ],
        },
      ],
      [
        [7, 1, '3月5日'],
        [4, 1, '3/3'],
        [1, 1, '2032-03-01'],
        [2, 2, '合成动作甲'],
        [2, 3, '2×11'],
        [5, 2, '合成动作甲'],
        [5, 3, '2×11'],
        [8, 2, '合成动作甲'],
        [8, 3, '2×11'],
      ],
      '2032-04-05',
    );
    expect(week.days.map((day) => day.weekday)).toEqual([0, 2, 4]);
    expect(week.start_date).toBe('2032-03-01');
  });

  it.each([
    {
      label: 'duplicate corrected weekday',
      fallback: true,
      headers: [
        [1, 1, 'Mon'],
        [1, 4, '周一'],
      ],
      refs: [[[2, 1]], [[2, 4]]],
    },
    {
      label: 'one exercise across blocks',
      fallback: false,
      headers: [
        [1, 1, 'Mon'],
        [1, 4, 'Thu'],
      ],
      refs: [
        [
          [2, 1],
          [2, 4],
        ],
      ],
    },
    {
      label: 'unaligned day headers',
      fallback: true,
      headers: [
        [1, 1, 'Mon'],
        [4, 4, 'Thu'],
      ],
      refs: [[[2, 1]], [[5, 4]]],
    },
    {
      label: 'conflicting source weeks',
      fallback: true,
      headers: [
        [1, 1, '2032-03-01'],
        [1, 4, '2032-03-09'],
      ],
      refs: [[[2, 1]], [[2, 4]]],
    },
  ])('applies grounding certainty: $label', async ({ headers, refs, fallback }) => {
    const cells = headers as [number, number, string][];
    for (const source of refs)
      for (const [row, col] of source as [number, number][]) cells.push([row, col, '合成动作甲']);
    const week = await groundingResponse(
      refs.map((source, index) => ({
        weekday: index,
        day_index: index + 1,
        rest: false,
        exercises: [groundingExercise(source as [number, number][])],
      })),
      cells,
    );
    if (fallback) {
      expect(week.days.map((day) => day.weekday)).toEqual([0, 1]);
      expect(week.unreadable).toEqual([]);
    } else expect(week).toEqual({ index: 0, error: 'PARSE_FAILED', reason: 'REGION_SUSPECT' });
  });

  it('keeps model dates when yearless headers provide no year', async () => {
    const week = await groundingResponse(
      [{ weekday: 3, day_index: 1, rest: false, exercises: [groundingExercise([[2, 1]])] }],
      [
        [1, 1, '3/3'],
        [2, 1, '合成动作甲'],
      ],
      '2032-04-05',
    );
    expect(week.days[0]?.weekday).toBe(3);
    expect(week.start_date).toBe('2032-04-05');
  });

  it('detects names within each horizontal block and keeps unnamed continuation exercises', async () => {
    const week = await groundingResponse(
      [
        { weekday: 0, day_index: 1, rest: false, exercises: [groundingExercise([[2, 1]])] },
        {
          weekday: 3,
          day_index: 2,
          rest: false,
          exercises: [
            groundingExercise(
              [
                [2, 5],
                [2, 6],
              ],
              '合成动作乙',
            ),
            { ...groundingExercise([[3, 6]], '合成动作乙'), sets: 5, reps: '9' },
            groundingExercise(
              [
                [4, 5],
                [5, 5],
              ],
              '合成动作丙',
            ),
          ],
        },
      ],
      [
        [1, 1, 'Mon'],
        [1, 5, 'Thu'],
        [2, 1, '合成动作甲'],
        [2, 5, '合成动作乙'],
        [2, 6, '2×11'],
        [3, 6, '5×9'],
        [4, 5, '合成动作丙'],
        [5, 5, '合成动作丁'],
      ],
    );
    expect(week.days.map((day) => day.exercises.length)).toEqual([1, 2]);
    expect(week.unreadable).toEqual([
      {
        day_index: 2,
        weekday: 3,
        source_cells: [
          [4, 5],
          [5, 5],
        ],
        reason: 'OTHER',
        detail: null,
      },
    ]);
  });

  it.each([
    { name: '合成激活准备', reps: 'invalid', weight_values: [], unparsed: [] },
    { name: '合成Warm准备', reps: '', weight_values: ['43'], unparsed: [] },
    { name: '合成说明句子', reps: '', weight_values: [], unparsed: [] },
  ])('reports missing sets before validating zero-set non-exercises: $name', async (fields) => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [{ ...groundingExercise([[2, 1]]), ...fields, sets: 0 }],
        },
      ],
      [[2, 1, fields.name]],
    );
    if (fields.name === '合成说明句子') {
      expect(week.days).toEqual([]);
      expect(week.unreadable).toEqual([]);
    } else {
      expect(week.days[0]?.exercises).toEqual([]);
      expect(week.unreadable[0]?.reason).toBe('MISSING_SETS');
    }
  });
  it.each(['rpe4', 'RIR1'])(
    'does not treat a numeric intensity marker as another name: %s',
    async (marker) => {
      const week = await groundingResponse(
        [
          {
            weekday: null,
            day_index: 1,
            rest: false,
            exercises: [
              groundingExercise([
                [2, 1],
                [2, 2],
                [3, 2],
              ]),
            ],
          },
        ],
        [
          [2, 1, '合成动作甲'],
          [2, 2, '2×11'],
          [3, 2, marker],
        ],
      );
      expect(week.days[0]?.exercises).toHaveLength(1);
      expect(week.unreadable).toEqual([]);
    },
  );

  it('grounds a Chinese weekday with a trailing period without returning a negative index', async () => {
    const week = await groundingResponse(
      [{ weekday: 0, day_index: 1, rest: false, exercises: [groundingExercise([[2, 1]])] }],
      [
        [1, 1, '星期五.'],
        [2, 1, '合成动作甲'],
      ],
    );
    expect(week.days[0]?.weekday).toBe(4);
  });
  it('recognizes continuation notation even when the model changes the multiplication glyph', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [2, 1],
                [2, 2],
                [3, 2],
              ]),
              note: '追加组 5x9',
            },
          ],
        },
      ],
      [
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
        [3, 2, '5×9'],
      ],
    );
    expect(week.days[0]?.exercises).toEqual([]);
    expect(week.unreadable[0]?.reason).toBe('OTHER');
  });
  it.each([
    { rest: true, regroup: false },
    { rest: false, regroup: false },
    { rest: true, regroup: true },
    { rest: false, regroup: true },
  ])(
    'grounding D1 drops information-free days: rest=$rest regroup=$regroup',
    async ({ rest, regroup }) => {
      const first = groundingExercise([
        [2, 1],
        [2, 2],
      ]);
      const last = groundingExercise([
        [2, 5],
        [2, 6],
      ]);
      const training = regroup
        ? [{ weekday: 0, day_index: 1, rest: false, exercises: [first, last] }]
        : [
            { weekday: 0, day_index: 1, rest: false, exercises: [first] },
            { weekday: 1, day_index: 2, rest: false, exercises: [last] },
          ];
      const week = await groundingResponse(
        [...training, { weekday: 5, day_index: 3, rest, exercises: [] }],
        [
          [1, 1, 'Mon'],
          [1, 5, 'Sat'],
          [2, 1, '合成动作甲'],
          [2, 2, '2×11'],
          [2, 5, '合成动作甲'],
          [2, 6, '2×11'],
        ],
      );
      expect(week.days.map((day) => [day.weekday, day.exercises.length])).toEqual([
        [0, 1],
        [5, 1],
      ]);
      expect(week.unreadable).toEqual([]);
    },
  );

  it('grounding D1 drops empty days without headers', async () => {
    const week = await groundingResponse(
      [{ weekday: null, day_index: 1, rest: false, exercises: [] }],
      [[2, 1, '合成说明']],
    );
    expect(week.days).toEqual([]);
    expect(week.unreadable).toEqual([]);
  });

  it('grounding D1 retains days containing only unreadable entries', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: 0,
          day_index: 4,
          rest: false,
          exercises: [{ ...groundingExercise([[2, 1]]), reps: 'unsupported' }],
        },
      ],
      [
        [1, 1, 'Sat'],
        [2, 1, '合成动作甲'],
      ],
    );
    expect(week.days).toEqual([{ weekday: 5, day_index: 4, rest: false, exercises: [] }]);
    expect(week.unreadable).toEqual([
      { weekday: 5, day_index: 4, source_cells: [[2, 1]], reason: 'OTHER', detail: null },
    ]);
  });

  it.each([
    { label: 'empty note', weight: '73*3/61', values: ['73', '73', '73', '61'], note: '' },
    {
      label: 'prescription-only note',
      weight: '73*3/61',
      values: ['73', '73', '73', '61'],
      note: '处方 4×6',
    },
    {
      label: 'weight-list note',
      weight: '73*3/61',
      values: ['73', '73', '73', '61'],
      note: '重量 73*3/61',
    },
    {
      label: 'standalone repeated load',
      weight: '73*4',
      values: ['73', '73', '73', '73'],
      note: '重量 73*4',
    },
  ])('grounding D2 keeps a split back-off exercise: $label', async ({ weight, values, note }) => {
    const source: [number, number][] = [
      [4, 8],
      [4, 9],
    ];
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            { ...groundingExercise(source), sets: 4, reps: '6', weight_values: values, note },
          ],
        },
      ],
      [
        [4, 8, '4*6'],
        [4, 9, weight],
      ],
    );
    expect(week.days[0]?.exercises).toHaveLength(1);
    expect(week.days[0]?.exercises[0]).toMatchObject({
      source_cells: source,
      sets: 4,
      reps: '6',
      weight_values: values,
      note,
    });
    expect(week.unreadable).toEqual([]);
  });

  it('grounding D2 excludes marked intensity notation from prescriptions', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [4, 8],
                [4, 9],
              ]),
              sets: 4,
              reps: '6',
              intensity_kind: 'rpe',
              intensity_values: ['4', '4', '4', '4'],
              note: 'RPE4*4',
            },
          ],
        },
      ],
      [
        [4, 8, '4*6'],
        [4, 9, 'RPE4*4'],
      ],
    );
    expect(week.days[0]?.exercises).toHaveLength(1);
    expect(week.unreadable).toEqual([]);
  });

  it.each([
    { label: 'empty note', note: '', unreadable: false },
    { label: 'only the structured prescription in note', note: '处方 4×6', unreadable: false },
    { label: 'extra prescription in note', note: '追加 2×9', unreadable: true },
  ])(
    'grounding D2 requires the extra prescription in note: $label',
    async ({ note, unreadable }) => {
      const week = await groundingResponse(
        [
          {
            weekday: null,
            day_index: 1,
            rest: false,
            exercises: [
              {
                ...groundingExercise([
                  [4, 8],
                  [5, 8],
                ]),
                sets: 4,
                reps: '6',
                note,
              },
            ],
          },
        ],
        [
          [4, 8, '4*6'],
          [5, 8, '2*9'],
        ],
      );
      expect(week.days[0]?.exercises).toHaveLength(unreadable ? 0 : 1);
      expect(week.unreadable.map((item) => item.reason)).toEqual(unreadable ? ['OTHER'] : []);
    },
  );
  it.each([
    { label: 'matched low-load repeat', text: '23*4', value: '23', unreadable: false },
    {
      label: 'extra prescription with coincident load but different count',
      text: '2*9',
      value: '2',
      unreadable: true,
    },
  ])('grounding low-load repeat: $label', async ({ text, value, unreadable }) => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [4, 8],
                [4, 9],
              ]),
              sets: 4,
              reps: '6',
              weight_values: [value, value, value, value],
              note: text,
            },
          ],
        },
      ],
      [
        [4, 8, '4*6'],
        [4, 9, text],
      ],
    );
    expect(week.days[0]?.exercises).toHaveLength(unreadable ? 0 : 1);
    expect(week.unreadable.map((item) => item.reason)).toEqual(unreadable ? ['OTHER'] : []);
  });
  it('grounding explicit-set markers cannot be treated as weight repeats', async () => {
    const week = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [4, 8],
                [5, 8],
              ]),
              sets: 4,
              reps: '6',
              weight_values: ['2', '2', '2', '2'],
              note: '追加 2组×4',
            },
          ],
        },
      ],
      [
        [4, 8, '4*6'],
        [5, 8, '2组×4'],
      ],
    );
    expect(week.days[0]?.exercises).toEqual([]);
    expect(week.unreadable.map((item) => item.reason)).toEqual(['OTHER']);
  });
});

describe('batch fixes 1028d', () => {
  it.each([
    {
      label: 'cross-calendar dates',
      headers: [
        [1, 1, '2040-02-06'],
        [5, 1, '2040-02-14'],
      ],
    },
    {
      label: 'repeated weekday rows',
      headers: [
        [1, 1, 'Mon'],
        [5, 1, 'Mon'],
      ],
    },
    {
      label: 'parallel date and weekday headers',
      headers: [
        [1, 1, '2040-02-06'],
        [1, 2, 'Mon'],
        [5, 1, '2040-02-08'],
        [5, 2, 'Wed'],
      ],
    },
  ])('1028d F1 preserves model hints for $label', async ({ headers }) => {
    const week = await groundingResponse(
      [
        {
          weekday: 1,
          day_index: 1,
          rest: false,
          exercises: [
            groundingExercise([
              [2, 1],
              [2, 3],
            ]),
          ],
        },
        {
          weekday: 4,
          day_index: 2,
          rest: false,
          exercises: [
            groundingExercise([
              [6, 1],
              [6, 3],
            ]),
          ],
        },
      ],
      [...headers, [2, 1, '合成动作甲'], [2, 3, '2×11'], [6, 1, '合成动作甲'], [6, 3, '2×11']] as [
        number,
        number,
        string,
      ][],
      '2040-03-12',
    );
    expect(week).toMatchObject({
      start_date: '2040-03-12',
      days: [{ weekday: 1 }, { weekday: 4 }],
      unreadable: [],
    });
    expect(week.days.map((day) => day.exercises.length)).toEqual([1, 1]);
  });
});

describe('batch range fixes', () => {
  it.each(['11-13', '11~13', '11–13', '11—13', '11 到 13 个', '11至13次'])(
    '1028d F2a retains a written reps range: %s',
    async (reps) => {
      const week = await groundingResponse(
        [
          {
            weekday: null,
            day_index: 1,
            rest: false,
            exercises: [
              {
                ...groundingExercise([
                  [2, 1],
                  [2, 2],
                ]),
                reps,
              },
            ],
          },
        ],
        [
          [2, 1, '合成动作甲'],
          [2, 2, `2组 ${reps}`],
        ],
      );
      expect(week.unreadable).toEqual([]);
      expect(week.days[0]?.exercises[0]).toMatchObject({ reps: '11-13', flags: [] });
    },
  );
});

describe('batch note column fixes', () => {
  it.each(['备注', '说明', 'Notes', '反馈', 'unlabelled'])(
    '1028d F2b excludes a note cell from swallowed names: %s',
    async (header) => {
      const source: [number, number][] = [
        [2, 1],
        [2, 2],
        [3, 4],
      ];
      const cells: [number, number, string][] = [
        [2, 1, '合成动作甲'],
        [2, 2, '2×11'],
        [3, 4, '合成提醒'],
      ];
      if (header === 'unlabelled') {
        cells.push([3, 2, '11']);
        source.push([3, 2]);
      } else cells.push([1, 4, header]);
      const week = await groundingResponse(
        [{ weekday: null, day_index: 1, rest: false, exercises: [groundingExercise(source)] }],
        cells,
      );
      expect(week.unreadable).toEqual([]);
      expect(week.days[0]?.exercises).toHaveLength(1);
    },
  );
});

describe('batch zero-set fixes', () => {
  it.each([
    { text: '合成自选说明', unparsed: [], outcome: 'drop' },
    { text: '合成自选说明17', unparsed: [], outcome: 'unreadable' },
    { text: '合成动作甲', unparsed: [{ field: 'reps', text: '力竭' }], outcome: 'exercise' },
    { text: '合成热身准备', unparsed: [], outcome: 'unreadable' },
  ])(
    '1028d F3 applies the source-number guard: $outcome $text',
    async ({ text, unparsed, outcome }) => {
      const week = await groundingResponse(
        [
          {
            weekday: null,
            day_index: 1,
            rest: false,
            exercises: [{ ...groundingExercise([[2, 1]], text), sets: 0, reps: '', unparsed }],
          },
        ],
        [[2, 1, text]],
      );
      expect(week.days.flatMap((day) => day.exercises)).toHaveLength(
        outcome === 'exercise' ? 1 : 0,
      );
      expect(week.unreadable).toHaveLength(outcome === 'unreadable' ? 1 : 0);
      if (outcome === 'unreadable') expect(week.unreadable[0]?.reason).toBe('MISSING_SETS');
    },
  );
});

describe('batch ordinal cycle fixes', () => {
  it.each(['vertical', 'horizontal'])(
    '1028d F5 splits ordinal days in %s blocks before parsing',
    async (layout) => {
      const cells: [number, number, string][] = [];
      for (let day = 1; day <= 11; day++) {
        const row = layout === 'vertical' ? day * 3 : 3;
        const col = layout === 'horizontal' ? day * 3 : 1;
        cells.push(
          [row, col, `Day${String(day)}`],
          [row + 1, col, day === 4 || day === 9 ? '休息' : '合成动作甲'],
        );
        if (day !== 4 && day !== 9) cells.push([row + 1, col + 1, '2×11']);
      }
      const region = {
        r1: 3,
        c1: 1,
        r2: layout === 'vertical' ? 34 : 4,
        c2: layout === 'horizontal' ? 34 : 2,
      };
      const model: PlanImportModel = {
        outline: vi.fn().mockResolvedValue({
          ...outline,
          weeks: [{ ...outline.weeks[0], region, training_days: 7 }],
        }),
        parseWeek: vi.fn(({ index, cells }: WeekInput) =>
          Promise.resolve({
            index,
            start_date: '2041-01-07',
            days: cells
              .filter(([, , text]) => text === '合成动作甲')
              .map(([r, c], position) => ({
                weekday: position,
                day_index: position + 1,
                rest: false,
                exercises: [
                  groundingExercise([
                    [r, c],
                    [r, c + 1],
                  ]),
                ],
              })),
          }),
        ),
      };
      const ctx = await enabledContext(model);
      const created = await request(ctx.app)
        .post('/coach/plan-imports')
        .set(auth(ctx.coachToken))
        .send({ ...input, sheets: [{ name: outline.sheet, cells }] });
      expect(created.status).toBe(200);
      expect(created.body.weeks).toHaveLength(2);
      expect(created.body.weeks.map((w: Outline['weeks'][number]) => w.training_days)).toEqual([
        6, 3,
      ]);
      const weeks = created.body.weeks.map((w: Outline['weeks'][number]) => ({
        index: w.index,
        cells: cells.filter(
          ([r, c]) => r >= w.region.r1 && r <= w.region.r2 && c >= w.region.c1 && c <= w.region.c2,
        ),
      }));
      expect(
        weeks.map((w: WeekInput) =>
          w.cells.filter(([, , text]) => text.startsWith('Day')).map(([, , text]) => text),
        ),
      ).toEqual([
        ['Day1', 'Day2', 'Day3', 'Day4', 'Day5', 'Day6', 'Day7'],
        ['Day8', 'Day9', 'Day10', 'Day11'],
      ]);
      const parsed = await request(ctx.app)
        .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({ header_cells: [], weeks });
      expect(parsed.body.weeks.map((w: WeekResult) => w.days.length)).toEqual([6, 3]);
      for (const w of parsed.body.weeks as WeekResult[]) {
        expect(w.start_date).toBeNull();
        expect(w.days.every((d) => d.weekday === null)).toBe(true);
        expect(w.days.map((d) => d.day_index)).toEqual(
          w.days.length === 6 ? [1, 2, 3, 4, 5, 6] : [1, 2, 3],
        );
      }
    },
  );
});

it('1028d F1 keeps correct hints when source geometry cannot locate a name', async () => {
  const week = await groundingResponse(
    [
      {
        weekday: 0,
        day_index: 1,
        rest: false,
        exercises: [
          groundingExercise([
            [2, 1],
            [2, 2],
          ]),
        ],
      },
    ],
    [
      [1, 2, 'Mon'],
      [1, 5, 'Wed'],
      [2, 1, '合成动作甲'],
      [2, 2, '2×11'],
    ],
    '2042-05-12',
  );
  expect(week).toMatchObject({ start_date: '2042-05-12', days: [{ weekday: 0 }], unreadable: [] });
});

it('1028d F2b still detects swallowed names after a row-number column', async () => {
  const week = await groundingResponse(
    [
      {
        weekday: null,
        day_index: 1,
        rest: false,
        exercises: [
          groundingExercise([
            [2, 2],
            [2, 3],
            [3, 2],
            [3, 3],
          ]),
        ],
      },
    ],
    [
      [1, 1, '序号'],
      [1, 2, '动作'],
      [1, 3, '组次'],
      [2, 1, '17'],
      [2, 2, '合成动作甲'],
      [2, 3, '2×11'],
      [3, 1, '18'],
      [3, 2, '合成动作乙'],
      [3, 3, '2×11'],
    ],
  );
  expect(week.days[0]?.exercises).toEqual([]);
  expect(week.unreadable).toHaveLength(1);
  expect(week.unreadable[0]?.reason).toBe('OTHER');
});

it('1028e rejects an unsplit per-set prescription without relying on note', async () => {
  const result = await groundingResponse(
    [
      {
        weekday: null,
        day_index: 1,
        rest: false,
        exercises: [
          {
            ...groundingExercise([
              [2, 1],
              [2, 2],
            ]),
            sets: 1,
            reps: '7',
            weight_values: ['93'],
          },
        ],
      },
    ],
    [
      [2, 1, '合成动作甲'],
      [2, 2, '93x7/107x4/119x2+'],
    ],
  );
  expect(result.days[0]?.exercises).toEqual([]);
  expect(result.unreadable).toEqual([
    {
      day_index: 1,
      weekday: null,
      source_cells: [
        [2, 1],
        [2, 2],
      ],
      reason: 'OTHER',
      detail: null,
    },
  ]);
});

const splitCells: [number, number, string][] = [
  [2, 1, '合成动作甲'],
  [2, 2, '93x7/107x4/119x2+'],
];
const splitPrescriptions: [string, string][] = [
  ['93', '7'],
  ['107', '4'],
  ['119', '2+'],
];
const splitWeek = (split: boolean, start_date: string | null = null) => ({
  index: 0,
  start_date,
  days: [
    {
      weekday: null,
      day_index: 1,
      rest: false,
      exercises: (split ? splitPrescriptions : splitPrescriptions.slice(0, 1)).map(
        ([weight, reps]) => ({
          ...groundingExercise([
            [2, 1],
            [2, 2],
          ]),
          sets: 1,
          reps,
          weight_values: [weight],
        }),
      ),
    },
  ],
});

it.each(['improves', 'ties', 'fails'])(
  '1028e retries OTHER once and preserves the best result: %s',
  async (outcome) => {
    const parseWeek = vi.fn<PlanImportModel['parseWeek']>().mockResolvedValueOnce(splitWeek(false));
    if (outcome === 'fails')
      parseWeek.mockRejectedValueOnce(new PlanImportModelError('MODEL_BUSY'));
    else parseWeek.mockResolvedValueOnce(splitWeek(outcome === 'improves', '2044-04-04'));
    const ctx = await enabledContext({ outline: vi.fn().mockResolvedValue(outline), parseWeek });
    const created = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send(input);
    const response = await request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({ header_cells: [], weeks: [{ index: 0, cells: splitCells }] });
    expect(response.status).toBe(200);
    expect(parseWeek).toHaveBeenCalledTimes(2);
    expect(parseWeek.mock.calls[0]?.[0]).not.toHaveProperty('correction_cells');
    expect(parseWeek.mock.calls[1]?.[0]).toMatchObject({
      correction_cells: [
        [2, 1],
        [2, 2],
      ],
    });
    const result = response.body.weeks[0] as WeekResult;
    expect(result.start_date).toBe(outcome === 'improves' ? '2044-04-04' : null);
    if (outcome === 'improves') {
      expect(result.unreadable).toEqual([]);
      expect(
        result.days[0]?.exercises.map(({ name, sets, reps, weight_values }) => ({
          name,
          sets,
          reps,
          weight_values,
        })),
      ).toEqual([
        { name: '合成动作甲', sets: 1, reps: '7', weight_values: ['93'] },
        { name: '合成动作甲', sets: 1, reps: '4', weight_values: ['107'] },
        { name: '合成动作甲', sets: 1, reps: '2+', weight_values: ['119'] },
      ]);
    } else expect(result.unreadable).toMatchObject([{ reason: 'OTHER' }]);
  },
);

it('1028e corrective attempts keep the eight-call allowance and accumulate all tokens', async () => {
  const parseWeek = vi.fn<PlanImportModel['parseWeek']>().mockImplementation((_week, onUsage) => {
    onUsage?.({ prompt_tokens: 13, completion_tokens: 7 });
    return Promise.resolve(splitWeek(false));
  });
  const ctx = await enabledContext({ outline: vi.fn().mockResolvedValue(outline), parseWeek });
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send(input);
  const path = `/coach/plan-imports/${String(created.body.import_id)}/weeks`;
  const body = { header_cells: [], weeks: [{ index: 0, cells: splitCells }] };
  for (let i = 0; i < 8; i++)
    expect((await request(ctx.app).post(path).set(auth(ctx.coachToken)).send(body)).status).toBe(
      200,
    );
  expect((await request(ctx.app).post(path).set(auth(ctx.coachToken)).send(body)).status).toBe(409);
  expect(parseWeek).toHaveBeenCalledTimes(16);
  const run = await ctx.db
    .selectFrom('plan_import_runs')
    .select(['prompt_tokens', 'completion_tokens'])
    .executeTakeFirstOrThrow();
  expect(run).toEqual({ prompt_tokens: 208, completion_tokens: 112 });
});

it.each(['23s-47s', '23-47s', '23~47秒'])(
  '1028e falls back a time range to seconds while retaining its source: %s',
  async (reps) => {
    const result = await groundingResponse(
      [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            {
              ...groundingExercise([
                [2, 1],
                [2, 2],
              ]),
              reps,
              note: '合成说明',
            },
          ],
        },
      ],
      [
        [2, 1, '合成动作甲'],
        [2, 2, reps],
        [2, 3, '2组'],
      ],
    );
    expect(result.unreadable).toEqual([]);
    expect(result.days[0]?.exercises[0]).toMatchObject({
      reps: '23s',
      note: `合成说明；${reps}`,
      flags: ['note_fallback'],
    });
  },
);

it('1028e rejects unsplit per-set pairs spread across source cells', async () => {
  const result = await groundingResponse(
    [
      {
        weekday: null,
        day_index: 1,
        rest: false,
        exercises: [
          {
            ...groundingExercise([
              [2, 1],
              [2, 2],
              [2, 3],
              [2, 4],
            ]),
            sets: 1,
            reps: '7',
            weight_values: ['93'],
          },
        ],
      },
    ],
    [
      [2, 1, '合成动作甲'],
      [2, 2, '93x7'],
      [2, 3, '107x4'],
      [2, 4, '119x2+'],
    ],
  );
  expect(result.days[0]?.exercises).toEqual([]);
  expect(result.unreadable).toMatchObject([{ reason: 'OTHER' }]);
});

it('1028e preserves a fully covered weight-repeat list', async () => {
  const result = await groundingResponse(
    [
      {
        weekday: null,
        day_index: 1,
        rest: false,
        exercises: [
          {
            ...groundingExercise([
              [2, 1],
              [2, 2],
              [2, 3],
            ]),
            sets: 5,
            reps: '2',
            weight_values: ['87', '87', '87', '87', '87'],
          },
        ],
      },
    ],
    [
      [2, 1, '合成动作甲'],
      [2, 2, '2'],
      [2, 3, '87x2/87x3'],
    ],
  );
  expect(result.unreadable).toEqual([]);
  expect(result.days[0]?.exercises).toHaveLength(1);
});

it('1028e preserves weight repeats across cells beside an explicit set prescription', async () => {
  const result = await groundingResponse(
    [
      {
        weekday: null,
        day_index: 1,
        rest: false,
        exercises: [
          {
            ...groundingExercise([
              [2, 1],
              [2, 2],
              [2, 3],
              [2, 4],
            ]),
            sets: 5,
            reps: '3',
            weight_values: ['89', '89', '89', '103', '103'],
          },
        ],
      },
    ],
    [
      [2, 1, '合成动作甲'],
      [2, 2, '5x3'],
      [2, 3, '89x3'],
      [2, 4, '103x2'],
    ],
  );
  expect(result.unreadable).toEqual([]);
  expect(result.days[0]?.exercises).toHaveLength(1);
});

function regroupFixture(calendar = false) {
  const headings: [number, number, string][] = ['Mon', 'Tue', 'Thu', 'Sat'].map((label, i) => [
    2,
    i * 4 + 2,
    calendar ? label : `D${String(i + 1)}`,
  ]);
  const body: [number, number, string][] = [];
  const days: WeekResult['days'] = Array.from({ length: 9 }, (_, i) => {
    const block = i % 4;
    const row = 4 + Math.floor(i / 4);
    const col = block * 4 + 2;
    const name = `合成动作${String(i)}`;
    body.push([row, col, name], [row, col + 1, '2×11']);
    return {
      weekday: calendar ? 0 : null,
      day_index: i + 1,
      rest: false,
      exercises: [
        groundingExercise(
          [
            [row, col],
            [row, col + 1],
          ],
          name,
        ),
      ],
    };
  });
  return { headings, body, days };
}

it.each([false, true])(
  '1028f case 1 regroups nine containers by four header blocks (calendar=%s)',
  async (calendar) => {
    const { headings, body, days } = regroupFixture(calendar);
    const result = await groundingResponse(days, [...headings, ...body]);
    expect(result).not.toHaveProperty('error');
    expect(result.days.map((day) => day.exercises.map((exercise) => exercise.name))).toEqual([
      ['合成动作0', '合成动作4', '合成动作8'],
      ['合成动作1', '合成动作5'],
      ['合成动作2', '合成动作6'],
      ['合成动作3', '合成动作7'],
    ]);
    expect(result.days.map((day) => day.weekday)).toEqual(
      calendar ? [0, 1, 3, 5] : [null, null, null, null],
    );
    expect(result.days.map((day) => day.day_index)).toEqual([1, 2, 3, 4]);
    expect(result.unreadable).toEqual([]);
  },
);

it('1028f case 2 requires source headers to recover the same valid exercises', async () => {
  const { headings, body, days } = regroupFixture();
  expect(await groundingResponse(days, body)).toEqual({
    index: 0,
    error: 'PARSE_FAILED',
    reason: 'BAD_OUTPUT',
  });
  const recoverable = await groundingResponse(days, [...headings, ...body]);
  expect(recoverable).not.toHaveProperty('error');
  expect(recoverable.days).toHaveLength(4);
});

it('1028f case 3 rejects other structure errors despite sufficient header evidence', async () => {
  const { headings, body, days } = regroupFixture(true);
  const malformedDays = [
    days.map((day, i) => (i === 0 ? { ...day, rest: 'false' } : day)),
    days.map((day, i) => (i === 0 ? { ...day, weekday: 7 } : day)),
    days.map((day, i) => (i === 0 ? { ...day, weekday: null } : day)),
    days.map((day, i) => (i === 1 ? { ...day, day_index: 1 } : day)),
    days.map((day, i) =>
      i === 0
        ? {
            ...day,
            exercises: day.exercises.map((exercise) => ({ ...exercise, sets: 'invalid' })),
          }
        : day,
    ),
    days.map((day, i) =>
      i === 0
        ? {
            ...day,
            exercises: day.exercises.map((exercise) => ({ ...exercise, source_cells: [] })),
          }
        : day,
    ),
    days.map((day, i) =>
      i === 0
        ? {
            ...day,
            exercises: day.exercises.map((exercise) => ({
              ...exercise,
              source_cells: [
                [4, 2],
                [4, 6],
              ],
            })),
          }
        : day,
    ),
  ];
  for (const malformed of malformedDays) {
    expect(await groundingResponse(malformed, [...headings, ...body])).toEqual({
      index: 0,
      error: 'PARSE_FAILED',
      reason: 'BAD_OUTPUT',
    });
  }
  const recoverable = await groundingResponse(days, [...headings, ...body]);
  expect(recoverable).not.toHaveProperty('error');
  expect(recoverable.days).toHaveLength(4);
});

it.each(['rest slot', 'normalized intensity', 'blank reference'] as const)(
  '1028f recovers valid exercises with %s',
  async (variant) => {
    const { headings, body, days } = regroupFixture(true);
    if (variant === 'rest slot')
      days.push({ weekday: 6, day_index: 10, rest: true, exercises: [] });
    const first = days[0]?.exercises[0];
    if (!first) throw new Error('missing synthetic exercise');
    if (variant === 'normalized intensity') {
      first.intensity_kind = 'rpe';
      first.intensity_values = ['6'];
    }
    if (variant === 'blank reference') first.source_cells.push([4, 4]);
    const result = await groundingResponse(days, [...headings, ...body]);
    expect(result).not.toHaveProperty('error');
    expect(result.days).toHaveLength(4);
    expect(result.days.flatMap((day) => day.exercises)).toHaveLength(9);
    expect(result.unreadable).toEqual([]);
    if (variant === 'normalized intensity')
      expect(result.days[0]?.exercises[0]?.intensity_values).toEqual(['6', '6']);
  },
);

it('1028f regroups split prescriptions before checking same-day coverage', async () => {
  const refs: [number, number][] = [
    [2, 1],
    [2, 2],
  ];
  const exercises = [
    { ...groundingExercise(refs), sets: 1, reps: '5', weight_values: ['71'] },
    { ...groundingExercise(refs), sets: 1, reps: '3', weight_values: ['83'] },
  ];
  const result = await groundingResponse(
    exercises.map((exercise, i) => ({
      weekday: 0,
      day_index: i + 1,
      rest: false,
      exercises: [exercise],
    })),
    [
      [1, 1, 'Mon'],
      [2, 1, '合成动作甲'],
      [2, 2, '71x5/83x3'],
    ],
  );
  expect(result).not.toHaveProperty('error');
  expect(result.days).toHaveLength(1);
  expect(result.days[0]?.exercises).toEqual(exercises);
  expect(result.unreadable).toEqual([]);
});

function blockSheet(name: string) {
  return {
    name,
    cells: [
      [1, 1, '动作'],
      [1, 2, '组数'],
      [1, 3, '次数'],
      [2, 1, '合成动作甲'],
      [2, 2, '2'],
      [2, 3, '11'],
    ] as [number, number, string][],
  };
}

function blockModel(): PlanImportModel {
  return {
    outline: vi.fn(({ sheets }, onUsage) => {
      const sheet = sheets[0];
      if (!sheet) throw new Error('Missing synthetic sheet');
      onUsage?.({ prompt_tokens: 3, completion_tokens: 2 });
      return Promise.resolve({
        sheet: sheet.name,
        header_region: { r1: 1, c1: 1, r2: 1, c2: 3 },
        weeks:
          sheet.name === '说明'
            ? []
            : [
                {
                  index: 0,
                  label: '合成周',
                  start_date:
                    sheet.name === '合成新计划'
                      ? '2032-06-07'
                      : sheet.name === '合成旧计划'
                        ? '2032-05-03'
                        : null,
                  training_days: 1,
                  region: { r1: 2, c1: 1, r2: 2, c2: 3 },
                },
              ],
      });
    }),
    parseWeek: vi.fn(({ index }) => Promise.resolve(weekResult(index))),
  };
}

it('1029 returns every independent block and skipped sheets with legacy default fields', async () => {
  const model = blockModel();
  const ctx = await enabledContext(model);
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: ['合成新计划', '合成旧计划', '说明'].map(blockSheet) });
  expect(result.status).toBe(200);
  expect(result.body.blocks).toHaveLength(2);
  expect(result.body.skipped_sheets).toEqual(['说明']);
  expect(result.body.blocks[0]).toEqual({
    id: expect.any(String),
    label: '合成新计划',
    sheets: ['合成新计划'],
    header_region_by_sheet: { 合成新计划: { r1: 1, c1: 1, r2: 1, c2: 3 } },
    weeks: [
      {
        index: 0,
        label: '合成周',
        start_date: '2032-06-07',
        training_days: 1,
        region: { sheet: '合成新计划', r1: 2, c1: 1, r2: 2, c2: 3 },
      },
    ],
  });
  expect(result.body.blocks[1].sheets).toEqual(['合成旧计划']);
  expect(result.body.blocks[1].id).not.toBe(result.body.blocks[0].id);
  expect(result.body.sheet).toBe('合成新计划');
  expect(result.body.weeks).toEqual(result.body.blocks[0].weeks);
  expect(result.body.header_region).toEqual(
    result.body.blocks[0].header_region_by_sheet['合成新计划'],
  );
  expect(result.body.truncated_rows).toBe(0);
  expect(result.body.import_id).toEqual(expect.any(String));
});

it.each([
  {
    kind: 'week',
    names: [
      'Week 12',
      '第1周',
      'Week 2',
      '第3周',
      'Week 4',
      '第5周',
      'Week 6',
      '第7周',
      'Week 8',
      '第9周',
      'Week 10',
      '第11周',
    ],
    ordered: [
      '第1周',
      'Week 2',
      '第3周',
      'Week 4',
      '第5周',
      'Week 6',
      '第7周',
      'Week 8',
      '第9周',
      'Week 10',
      '第11周',
      'Week 12',
    ],
  },
  {
    kind: 'day',
    names: ['Day 4', 'D1', '第3天', 'Day 2'],
    ordered: ['D1', 'Day 2', '第3天', 'Day 4'],
  },
])(
  '1029 merges structurally matching $kind sheets in numeric order',
  async ({ names, ordered }) => {
    const ctx = await enabledContext(blockModel());
    const sheets = names.map(blockSheet);
    const result = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets });
    expect(result.status).toBe(200);
    expect(result.body.blocks).toHaveLength(1);
    const block = result.body.blocks[0];
    expect(block.sheets).toEqual(ordered);
    expect(block.weeks.map((week: { region: { sheet: string } }) => week.region.sheet)).toEqual(
      ordered,
    );
    expect(block.weeks.map((week: { index: number }) => week.index)).toEqual(
      ordered.map((_, i) => i),
    );
    expect(Object.keys(block.header_region_by_sheet)).toEqual(ordered);
    expect(result.body.weeks).toEqual(block.weeks);
    expect(result.body.sheet).toBe(ordered[0]);

    // Names alone cannot merge unrelated layouts.
    const first = sheets[0];
    if (!first) throw new Error('Missing synthetic sheet');
    first.cells = [
      [1, 1, '重量'],
      [1, 5, 'RPE'],
      [2, 1, '合成动作乙'],
    ];
    const separate = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets });
    expect(separate.status).toBe(200);
    expect(separate.body.blocks).toHaveLength(2);
  },
);

it('1029 budgets independent blocks separately while retaining shared-block and total limits', async () => {
  const model = blockModel();
  const ctx = await enabledContext(model);
  const sheets = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((suffix) => ({
    ...blockSheet(`合成计划${suffix}`),
    cells: [
      ...blockSheet('unused').cells.slice(0, 3),
      ...Array.from(
        { length: 50 },
        (_, i) => [i + 2, 1, '合成内容'.repeat(210)] as [number, number, string],
      ),
    ],
  }));
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets });
  expect(result.status).toBe(200);
  expect(result.body.blocks).toHaveLength(8);
  expect(result.body.truncated_rows).toBe(0);
  for (const [forwarded] of vi.mocked(model.outline).mock.calls) {
    expect(forwarded.sheets).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(forwarded), 'utf8') / 3).toBeLessThan(60_000);
  }
  const grouped = sheets.map((sheet, i) => ({ ...sheet, name: `Week ${String(i + 1)}` }));
  const shared = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: grouped });
  expect(shared.status).toBe(413);
  expect(shared.body.error).toBe('IMPORT_HEADERS_TOO_LARGE');
  const oversized = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: [{ name: '合成计划', cells: [[1, 1, 'x'.repeat(400_001)]] }] });
  expect(oversized.status).toBe(413);
  expect(oversized.body.error).toBe('PAYLOAD_TOO_LARGE');
});

it('1029 parses cross-sheet weeks with their own headers and switches blocks without another daily charge', async () => {
  const model = blockModel();
  model.parseWeek = vi.fn(({ index, header_cells }) =>
    Promise.resolve({
      index,
      start_date: null,
      days: [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            { ...groundingExercise([[2, 1]], '合成动作甲'), note: header_cells[0]?.[2] ?? '' },
          ],
        },
      ],
    }),
  );
  const ctx = await enabledContext(model);
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: ['合成甲', '合成乙'].map(blockSheet) });
  expect(created.status).toBe(200);
  expect(created.body.sheet).toBe('合成乙'); // No dates: last block is default.
  const headers = { 合成甲: [[1, 1, '合成甲列含义']], 合成乙: [[1, 1, '合成乙列含义']] };
  const parsed = await request(ctx.app)
    .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
    .set(auth(ctx.coachToken))
    .send({
      header_cells_by_sheet: headers,
      weeks: [
        { index: 0, sheet: '合成甲', cells: [[2, 1, '合成动作甲 2×11']] },
        { index: 1, sheet: '合成乙', cells: [[2, 1, '合成动作甲 2×11']] },
      ],
    });
  expect(parsed.status).toBe(200);
  expect(parsed.body.weeks[0].days[0].exercises[0].note).toBe('合成甲列含义');
  expect(parsed.body.weeks[1].days[0].exercises[0].note).toBe('合成乙列含义');
  const switched = await request(ctx.app)
    .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
    .set(auth(ctx.coachToken))
    .send({
      header_cells: [[1, 1, '合成旧格式表头']],
      header_cells_by_sheet: headers,
      weeks: [
        { index: 0, sheet: '合成乙', cells: [[2, 1, '合成动作甲 2×11']] },
        { index: 1, cells: [[2, 1, '合成动作甲 2×11']] },
      ],
    });
  expect(switched.status).toBe(200);
  expect(switched.body.weeks[0].days[0].exercises[0].note).toBe('合成乙列含义');
  expect(switched.body.weeks[1].days[0].exercises[0].note).toBe('合成旧格式表头');
  const status = await request(ctx.app)
    .get(`/coach/plan-imports/status?trainee_id=${ids.trainee}`)
    .set(auth(ctx.coachToken));
  expect(status.body.remaining_today).toBe(2);
});

it('1029 skips reference sheets before spending a block budget or model call', async () => {
  const model = blockModel();
  const ctx = await enabledContext(model);
  const skipped = ['说明', '计算器', 'RPE 表', '动作库', '记录页'];
  const references = skipped.map(blockSheet);
  const notes = references[0];
  if (!notes) throw new Error('Missing synthetic reference sheet');
  notes.cells = Array.from({ length: 40 }, (_, i) => [i + 1, 1, '合成说明'.repeat(500)]);
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: [blockSheet('合成计划'), ...references] });
  expect(result.status).toBe(200);
  expect(result.body.blocks).toHaveLength(1);
  expect(result.body.skipped_sheets).toEqual(skipped);
  expect(
    vi.mocked(model.outline).mock.calls.map(([call]) => call.sheets.map((sheet) => sheet.name)),
  ).toEqual([['合成计划']]);
});

it('1029 uses the legacy header fallback for sheet names matching object properties', async () => {
  const model = blockModel();
  model.parseWeek = vi.fn(({ index, header_cells }) =>
    Promise.resolve({
      index,
      start_date: null,
      days: [
        {
          weekday: null,
          day_index: 1,
          rest: false,
          exercises: [
            { ...groundingExercise([[2, 1]], '合成动作甲'), note: header_cells[0]?.[2] ?? '' },
          ],
        },
      ],
    }),
  );
  const ctx = await enabledContext(model);
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: [blockSheet('constructor')] });
  const result = await request(ctx.app)
    .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
    .set(auth(ctx.coachToken))
    .send({
      header_cells_by_sheet: { 合成其他页: [] },
      header_cells: [[1, 1, '合成兼容表头']],
      weeks: [{ index: 0, sheet: 'constructor', cells: [[2, 1, '合成动作甲 2×11']] }],
    });
  expect(result.status).toBe(200);
  expect(result.body.weeks[0]).not.toHaveProperty('error');
  expect(result.body.weeks[0].days[0].exercises[0].note).toBe('合成兼容表头');
});

it('1029 merges split sheets when body length moves repeated day headers', async () => {
  const sheets = [blockSheet('Week 1'), blockSheet('Week 2')];
  sheets.forEach((sheet, i) => {
    const row = i === 0 ? 8 : 9;
    sheet.cells.push(
      [row, 1, '动作'],
      [row, 2, '组数'],
      [row, 3, '次数'],
      [row + 1, 1, '合成动作乙'],
    );
  });
  const ctx = await enabledContext(blockModel());
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets });
  expect(result.status).toBe(200);
  expect(result.body.blocks).toHaveLength(1);
  expect(result.body.blocks[0].sheets).toEqual(['Week 1', 'Week 2']);
});

it.each([
  { kind: '周', total: 12, last: '第12周（比赛周）' },
  { kind: '周', total: 12, last: 'Week 12 (deload)' },
  { kind: '周', total: 12, last: '第12周-减量' },
  { kind: '周', total: 12, last: 'Week 12 test week' },
  { kind: '周', total: 12, last: '第12周【比赛周】' },
  { kind: '天', total: 4, last: '第4天（比赛周）' },
  { kind: '天', total: 4, last: 'Day 4 (deload)' },
  { kind: '天', total: 4, last: 'D4-减量' },
  { kind: '天', total: 4, last: 'Day 4 test week' },
  { kind: '天', total: 4, last: 'D4[test week]' },
])(
  '1029 qualifier merges $last into its ordinal block and keeps the complete default',
  async ({ kind, total, last }) => {
    const names = [
      ...Array.from({ length: total - 1 }, (_, i) => `第${String(i + 1)}${kind}`),
      last,
    ];
    const model = blockModel();
    const outlinePage = model.outline;
    model.outline = (page, usage) =>
      page.sheets[0]?.name === '计划说明'
        ? Promise.resolve({ sheet: '计划说明', header_region: null, weeks: [] })
        : outlinePage(page, usage);
    const ctx = await enabledContext(model);
    const result = await request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [...names, '计算器', '计划说明'].map(blockSheet) });
    expect(result.status).toBe(200);
    expect(result.body.blocks).toHaveLength(1);
    expect(result.body.blocks[0].sheets).toEqual(names);
    expect(result.body.blocks[0].weeks).toHaveLength(total);
    expect(
      result.body.blocks[0].weeks.map((week: { region: { sheet: string } }) => week.region.sheet),
    ).toEqual(names);
    expect(result.body.weeks).toEqual(result.body.blocks[0].weeks);
    expect(result.body.sheet).toBe(names[0]);
    expect(result.body.skipped_sheets).toEqual(['计算器', '计划说明']);
  },
);

it('1029 qualifier guard requires matching structure even for the same suffixed ordinal', async () => {
  const sheets = Array.from({ length: 11 }, (_, i) => blockSheet(`第${String(i + 1)}周`));
  const named = blockSheet('第12周说明');
  const ctx = await enabledContext(blockModel());
  const post = (last: ReturnType<typeof blockSheet>) =>
    request(ctx.app)
      .post('/coach/plan-imports')
      .set(auth(ctx.coachToken))
      .send({ ...input, sheets: [...sheets, last] });
  const different = await post({
    ...named,
    cells: [
      [1, 1, '重量'],
      [1, 5, 'RPE'],
      [2, 1, '合成动作乙'],
    ],
  });
  expect(different.status).toBe(200);
  expect(different.body.blocks).toHaveLength(2);
  expect(different.body.blocks[0].sheets).toHaveLength(11);
  expect(different.body.blocks[1].sheets).toEqual(['第12周说明']);
  // Same name and ordinal, only the header structure changes.
  const matching = await post(named);
  expect(matching.status).toBe(200);
  expect(matching.body.blocks).toHaveLength(1);
  expect(matching.body.blocks[0].sheets).toHaveLength(12);
});

it.each([
  ['Week 1 Day 1', 'Week 1 Day 2'],
  ['第1周D1', '第1周D2'],
  ['Week 1 Day 1', 'Week 1 Day 2 (deload)'],
  ['第1周D1', '第1周D2（比赛周）'],
])('1029 qualifier preserves the day sequence in %s / %s', async (first, last) => {
  const ctx = await enabledContext(blockModel());
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: [last, first].map(blockSheet) });
  expect(result.status).toBe(200);
  expect(result.body.blocks).toHaveLength(1);
  expect(result.body.blocks[0].sheets).toEqual([first, last]);
  expect(result.body.weeks).toEqual(result.body.blocks[0].weeks);
});
it.each(['trial', 'vip'])('allows 11 outlines across students until %s expiry', async (kind) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
  const ctx = await enabledContext(
    {
      outline: vi.fn().mockResolvedValue(outline),
      parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
    },
    undefined,
    true,
  );
  await sql.raw(readFileSync('db/migrations/0095-coach-entitlements.sql', 'utf8')).execute(ctx.db);
  await ctx.db
    .updateTable('coach_entitlements')
    .set(
      kind === 'vip'
        ? { vip_tier: 'growth', vip_student_limit: 25, vip_until: '2026-12-01' }
        : { trial_until: '2026-12-01' },
    )
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const thirdStudent = '10000000-0000-4000-8000-000000000006';
  await ctx.db
    .insertInto('users')
    .values({ id: thirdStudent, role: 'coached_student', password_hash: 'disabled' })
    .execute();
  await ctx.db
    .insertInto('bind_requests')
    .values(
      [ids.otherStudent, thirdStudent].map((student_id) => ({
        student_id,
        coach_id: ids.coach,
        status: 'accepted' as const,
        expired_at: new Date(),
      })),
    )
    .execute();
  const api = request(ctx.app),
    coach = auth(ctx.coachToken);
  const start = (id: string) =>
    api
      .post('/coach/plan-imports')
      .set(coach)
      .send({ ...input, trainee_id: id });
  for (let i = 0; i < 5; i++) {
    expect((await start(ids.trainee)).status).toBe(200);
    expect((await start(ids.otherStudent)).status).toBe(200);
  }
  const status = () => api.get('/coach/plan-imports/status?trainee_id=' + ids.trainee).set(coach);
  expect.soft((await status()).body).toMatchObject({
    daily_limit: 5,
    remaining_today: 0,
    rule: 'per_student_daily',
  });
  const sixth = await start(ids.trainee);
  expect.soft([sixth.status, sixth.body.error]).toEqual([429, 'IMPORT_DAILY_LIMIT']);
  const eleventh = await start(thirdStudent);
  expect(eleventh.status).toBe(200);
  const last = String(eleventh.body.import_id);
  const weeks = () =>
    api
      .post('/coach/plan-imports/' + last + '/weeks')
      .set(coach)
      .send({ header_cells: [], weeks: [{ index: 0, cells: [[1, 1, 'squat']] }] });
  expect((await weeks()).status).toBe(200);
  vi.setSystemTime(new Date('2026-12-01T16:00:00Z'));
  // Renew only the access token. The original outline crosses Shanghai midnight.
  Object.assign(coach, auth(signToken(ids.coach, 'coach')));
  for (const r of [await start(ids.trainee), await weeks()])
    expect([r.status, r.body]).toEqual([
      402,
      { error: 'ENTITLEMENT_REQUIRED', reason: 'expired', status: 'expired' },
    ]);
  expect((await status()).body).toMatchObject({ rule: 'blocked', remaining_today: 0 });
});

it.each(['vip', 'legacy_free', 'trial'])(
  'allows five %s outlines per student and resets at Shanghai midnight',
  async (status) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T15:59:00Z'));
    const ctx = await enabledContext(
      {
        outline: vi.fn().mockResolvedValue(outline),
        parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
      },
      undefined,
      true,
    );
    await sql
      .raw(readFileSync('db/migrations/0095-coach-entitlements.sql', 'utf8'))
      .execute(ctx.db);
    await ctx.db
      .updateTable('coach_entitlements')
      .set(
        status === 'vip'
          ? {
              vip_tier: 'growth',
              vip_student_limit: 25,
              vip_until: '2099-12-01',
            }
          : status === 'trial'
            ? { trial_until: '2099-12-01' }
            : { legacy_free_until: '2099-12-01' },
      )
      .where('coach_user_id', '=', ids.coach)
      .execute();
    await ctx.db
      .insertInto('bind_requests')
      .values({
        student_id: ids.otherStudent,
        coach_id: ids.coach,
        status: 'accepted',
        expired_at: new Date(),
      })
      .execute();
    const api = request(ctx.app),
      coach = auth(ctx.coachToken);
    const start = (id: string) =>
      api
        .post('/coach/plan-imports')
        .set(coach)
        .send({ ...input, trainee_id: id });
    expect(
      (await api.get('/coach/plan-imports/status?trainee_id=' + ids.trainee).set(coach)).body,
    ).toMatchObject({ daily_limit: 5, rule: 'per_student_daily' });
    let last = '';
    for (let i = 0; i < 5; i++) {
      const run = await start(ids.trainee);
      expect(run.status).toBe(200);
      last = String(run.body.import_id);
    }
    expect(
      (
        await api
          .post('/coach/plan-imports/' + last + '/weeks')
          .set(coach)
          .send({ header_cells: [], weeks: [{ index: 0, cells: [[1, 1, 'squat']] }] })
      ).status,
    ).toBe(200);
    const sixth = await start(ids.trainee);
    expect([sixth.status, sixth.body.error]).toEqual([429, 'IMPORT_DAILY_LIMIT']);
    expect((await start(ids.otherStudent)).status).toBe(200);
    vi.setSystemTime(new Date('2026-12-01T16:00:00Z'));
    expect((await start(ids.trainee)).status).toBe(200);
  },
);

it('detailed imports forward both day options, count internal calls once and log only safe totals', async () => {
  const logs: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
  const parseWeek = vi.fn<PlanImportModel['parseWeek']>(({ index, cells }, onUsage) => {
    onUsage?.({ prompt_tokens: 2, completion_tokens: 1 });
    if (index === 1) return Promise.reject(new PlanImportModelError('REGION_SUSPECT'));
    if (index === 2) return Promise.reject(new PlanImportModelError('MODEL_BUSY', 402));
    if (cells.some(([row]) => row === 6))
      return Promise.reject(new PlanImportModelError('BAD_OUTPUT'));
    const week = weekResult(index);
    const exercise = week.days[0]?.exercises[0];
    if (exercise && index === 0) exercise.name = '';
    return Promise.resolve(week);
  });
  const ctx = await enabledContext(
    { outline: vi.fn().mockResolvedValue(outline), parseWeek },
    logger,
  );
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send(input);
  const importId = String(created.body.import_id);
  const cells = [
    [1, 1, 'DAY1 周一'],
    [2, 1, '合成推举'],
    [5, 1, 'DAY2 周末'],
    [6, 1, '合成硬拉'],
  ];
  const response = await request(ctx.app)
    .post(`/coach/plan-imports/${importId}/weeks`)
    .set(auth(ctx.coachToken))
    .send({
      detailed_failures: true,
      header_cells: [],
      weeks: [
        { index: 0, cells, only_days: [1, 2] },
        {
          index: 1,
          cells: [
            [1, 1, 'WEEK 84'],
            [2, 1, '合成推举'],
            [3, 1, 'WEEK 85'],
          ],
        },
        { index: 2, cells },
        {
          index: 3,
          cells: [
            [3, 1, '合成推举'],
            [7, 1, '合成硬拉'],
          ],
          day_starts: { axis: 'row', at: [3, 7] },
          only_days: [2],
        },
      ],
    });
  expect(response.status).toBe(200);
  expect(response.body.weeks).toMatchObject([
    {
      days: [
        { day_index: 1 },
        { day_index: 2, failed: 'INCOMPLETE', label: { text: 'DAY2 周末' } },
      ],
      unreadable: [{ reason: 'MISSING_NAME' }],
    },
    { reason: 'REGION_SUSPECT', evidence: { text: 'WEEK 85' } },
    { reason: 'SERVICE_UNAVAILABLE' },
    { days: [{ day_index: 2 }] },
  ]);
  expect(parseWeek).toHaveBeenCalledTimes(7);
  expect(parseWeek.mock.calls.find(([w]) => w.index === 3)?.[0].cells).toEqual([
    [7, 1, '合成硬拉'],
  ]);
  expect(
    await ctx.db
      .selectFrom('plan_import_runs')
      .select(['week_calls', 'prompt_tokens', 'completion_tokens'])
      .where('id', '=', importId)
      .executeTakeFirst(),
  ).toEqual({ week_calls: 1, prompt_tokens: 14, completion_tokens: 7 });
  const entries = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(entries).toContainEqual(
    expect.objectContaining({
      msg: 'plan_import',
      import_id: importId,
      split_weeks: 2,
      week_failures: { REGION_SUSPECT: 1, SERVICE_UNAVAILABLE: 1 },
      day_failures: { INCOMPLETE: 1 },
      unreadable: { MISSING_NAME: 1 },
      provider_status: 402,
    }),
  );
  expect(entries).toContainEqual(expect.objectContaining({ level: 50, provider_status: 402 }));
  expect(logs.join('')).not.toMatch(/DAY1|DAY2|周末|周一|合成推举|合成硬拉|深蹲|WEEK 8/);
});

it('rejects invalid detailed day options before claiming a call', async () => {
  const model = {
    outline: vi.fn().mockResolvedValue(outline),
    parseWeek: vi.fn().mockResolvedValue(weekResult(0)),
  };
  const ctx = await enabledContext(model);
  const created = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send(input);
  const post = (options: object, flag: object = { detailed_failures: true }) =>
    request(ctx.app)
      .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
      .set(auth(ctx.coachToken))
      .send({
        ...flag,
        header_cells: [],
        weeks: [{ index: 0, cells: [], ...options }],
      });
  expect((await post({ only_days: [2] }, {})).status).toBe(400);
  expect((await post({ day_starts: { axis: 'row', at: [2] } }, {})).status).toBe(400);
  expect((await post({ only_days: [2] }, { detailed_failures: false })).status).toBe(400);
  for (const at of [[], [0], [1, 1], [1.5], [1, 2, 3, 4, 5, 6, 7, 8]]) {
    expect((await post({ day_starts: { axis: 'col', at } })).status).toBe(400);
    expect((await post({ only_days: at })).status).toBe(400);
  }
  expect((await post({ day_starts: { axis: 'row', at: [9, 2] } })).status).toBe(400);
  expect((await post({ day_starts: { axis: 'other', at: [9] } })).status).toBe(400);
  expect((await post({ only_days: [8] })).status).toBe(400);
  expect((await post({}, { detailed_failures: false })).status).toBe(200);
  expect(model.parseWeek).toHaveBeenCalledTimes(1);
});

it('logs provider refusals and never retries a 402 for outlines or legacy weeks', async () => {
  const logs: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
  const fetch = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(new Response('private billing text', { status: 402 })),
  );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const ctx = await enabledContext(
    { ...model, outline: vi.fn().mockResolvedValueOnce(outline).mockImplementation(model.outline) },
    logger,
  );
  const post = () =>
    request(ctx.app).post('/coach/plan-imports').set(auth(ctx.coachToken)).send(input);
  const created = await post();
  const weeks = await request(ctx.app)
    .post(`/coach/plan-imports/${String(created.body.import_id)}/weeks`)
    .set(auth(ctx.coachToken))
    .send({ header_cells: [], weeks: [{ index: 0, cells: [] }] });
  expect(weeks.body.weeks).toEqual([{ index: 0, error: 'PARSE_FAILED', reason: 'MODEL_BUSY' }]);
  expect((await post()).body).toEqual({ error: 'PARSE_FAILED', reason: 'MODEL_BUSY' });
  expect(fetch).toHaveBeenCalledTimes(2);
  const refusals = logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.provider_status === 402);
  expect(refusals.filter((entry) => entry.level === 50)).toHaveLength(2);
  expect(refusals.filter((entry) => entry.msg === 'plan_import')).toHaveLength(2);
  expect(logs.join('')).not.toMatch(/private billing text|test-placeholder/);
});

it('retains a provider alert when another outline worker fails first', async () => {
  const logs: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
  const model: PlanImportModel = {
    parseWeek: vi.fn(),
    outline: ({ sheets }) =>
      Promise.reject(
        sheets[0]?.name === 'A'
          ? new PlanImportModelError('BAD_OUTPUT')
          : new PlanImportModelError('MODEL_BUSY', 402),
      ),
  };
  const ctx = await enabledContext(model, logger);
  const result = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets: ['A', 'B'].map((name) => ({ name, cells: [[1, 1, '合成推举']] })) });
  expect(result.status).toBe(502);
  const entries = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(entries).toContainEqual(expect.objectContaining({ provider_status: 402, level: 50 }));
  expect(entries).toContainEqual(
    expect.objectContaining({ provider_status: 402, msg: 'plan_import' }),
  );
});

type CalendarRow = [source: string, guess: string | null];
interface CalendarPage {
  name: string;
  rows: CalendarRow[];
  title?: string;
  positions?: [number, number][];
  extraCells?: WeekInput['cells'];
  weekCells?: WeekInput['cells'][];
}
function position(page: CalendarPage, index: number): [number, number] {
  return page.positions?.[index] ?? [(page.title ? 3 : 2) + 2 * index, 1];
}
async function calendarImport(pages: CalendarPage[], parseWeek?: PlanImportModel['parseWeek']) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T16:00:00Z') });
  const sheets = pages.map((page) => ({
    name: page.name,
    cells: [
      ...(page.title ? [[1, 1, page.title]] : []),
      [page.title ? 2 : 1, 1, '动作'],
      [page.title ? 2 : 1, 2, '次数'],
      ...page.rows.flatMap(([source], i) => {
        const [r, c] = position(page, i);
        return (
          page.weekCells?.[i] ?? [
            [r, c, source],
            [r + 1, c, '合成动作甲'],
          ]
        );
      }),
      ...(page.extraCells ?? []),
    ],
  }));
  const ctx = await enabledContext({
    outline: ({ sheets: [sheet] }) => {
      const page = pages.find((p) => p.name === sheet?.name);
      if (!page) throw new Error('Missing fixture sheet');
      return Promise.resolve({
        sheet: page.name,
        header_region: { r1: page.title ? 2 : 1, c1: 1, r2: page.title ? 2 : 1, c2: 2 },
        weeks: page.rows.map(([, start_date], i) => {
          const [r, c] = position(page, i);
          return {
            index: i,
            label: 'W' + String(i + 1),
            training_days: 1,
            start_date,
            region: {
              r1: r,
              r2: Math.max(r + 1, ...(page.weekCells?.[i] ?? []).map((cell) => cell[0])),
              c1: c,
              c2: c + 1,
            },
          };
        }),
      });
    },
    parseWeek:
      parseWeek ??
      (({ index, cells }) => {
        return Promise.resolve({
          index,
          start_date: pages.flatMap((p) => p.rows)[index]?.[1] ?? null,
          days: [
            {
              day_index: 1,
              weekday: 6,
              rest: false,
              label_cell: [cells[0]?.[0] ?? 1, 1] as [number, number],
              exercises: [
                groundingExercise([[cells.find((c) => c[2] === '合成动作甲')?.[0] ?? 2, 1]]),
              ],
            },
          ],
        });
      }),
  });
  const response = await request(ctx.app)
    .post('/coach/plan-imports')
    .set(auth(ctx.coachToken))
    .send({ ...input, sheets });
  expect(response.status).toBe(200);
  return {
    outline: response.body,
    weeks: (weeks: unknown[], extra = {}) =>
      request(ctx.app)
        .post(`/coach/plan-imports/${String(response.body.import_id)}/weeks`)
        .set(auth(ctx.coachToken))
        .send({ header_cells: [], weeks, ...extra }),
  };
}

it('places the January block in the coming year before choosing the latest block', async () => {
  const january: CalendarRow[] = [
    ['1/4', '2026-01-05'],
    ['1/11', '2026-01-12'],
    ['1/18', '2026-01-19'],
    ['1/25', '2026-01-26'],
  ];
  const { outline } = await calendarImport([
    { name: '准备', rows: [['12/14', '2026-12-14']] },
    { name: '比赛', rows: january },
  ]);
  expect(outline.sheet).toBe('比赛');
  expect(outline.weeks.map((w: WeekResult) => w.start_date)).toEqual([
    '2027-01-04',
    '2027-01-11',
    '2027-01-18',
    '2027-01-25',
  ]);
});

it('corrects date-only weekdays with or without an outline hint, including day retries', async () => {
  const { weeks } = await calendarImport([{ name: '冬训', rows: [['1/18', '2026-01-19']] }]);
  const region = {
    index: 0,
    cells: [
      [1, 1, '1/18'],
      [2, 1, '合成动作甲'],
    ],
  };
  for (const [options, week, expected, day] of [
    [{ partial_weekdays: true }, region, '2027-01-18', 0],
    [{}, region, '2027-01-18', 6],
    [{ partial_weekdays: true }, { ...region, start_date: '2028-01-17' }, '2028-01-17', 1],
    [
      { detailed_failures: true },
      { ...region, start_date: '2028-01-17', day_starts: { axis: 'row', at: [1] }, only_days: [1] },
      '2028-01-17',
      6,
    ],
    [
      { partial_weekdays: true },
      {
        ...region,
        cells: [
          [1, 1, '1/18 周四'],
          [2, 1, '合成动作甲'],
        ],
      },
      '2027-01-18',
      6,
    ],
  ] as const) {
    const response = await weeks([week], options);
    expect(response.status).toBe(200);
    expect(response.body.weeks).toMatchObject([{ start_date: expected, days: [{ weekday: day }] }]);
  }
  for (const invalid of ['2027-02-29', '27-1-18', null]) {
    const response = await weeks([{ ...region, start_date: invalid }]);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'VALIDATION_ERROR' });
  }
});

describe('workbook calendar years', () => {
  const winter: CalendarRow[] = [
    ['12/14', '2025-12-15'],
    ['12/21', '2026-12-21'],
    ['12/28', '2025-12-29'],
    ['1/4', '2026-01-05'],
  ];
  const resolvedWinter = ['2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04'];
  it.each([
    { name: '冬训', rows: winter, expected: resolvedWinter },
    { name: '倒序', rows: [...winter].reverse(), expected: [...resolvedWinter].reverse() },
    {
      name: '秋训',
      rows: [
        ['9/7', '2025-09-08'],
        ['9/14', '2025-09-15'],
        ['9/21', '2025-09-22'],
        ['9/28', '2025-09-29'],
      ],
      expected: ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28'],
    },
    {
      name: '归档 2024',
      rows: [
        ['9/2', '2026-09-07'],
        ['9月16日', '2026-09-14'],
      ],
      expected: ['2024-09-02', '2024-09-16'],
    },
    {
      name: '备赛',
      title: '开始 2027-01-04',
      rows: [
        ['WEEK 1 (1/4-1/10)', '2027-01-04'],
        ['WEEK 2 (1/11-1/17)', '2026-01-12'],
        ['WEEK 3', '2026-01-19'],
      ],
      expected: ['2027-01-04', '2027-01-11', '2027-01-18'],
    },
    {
      name: '年锚',
      rows: [
        ['12/21', '2026-12-21'],
        ['28.1.3', '2026-01-05'],
        ['1/10', '2026-01-12'],
      ],
      expected: ['2027-12-20', '2028-01-03', '2028-01-10'],
    },
    { name: '短年', rows: [['27.1.4', '2026-01-05']], expected: ['2027-01-04'] },
  ])('resolves $name for both import steps', async ({ name, title, rows, expected }) => {
    const calendar = await calendarImport([
      { name, rows: rows as CalendarRow[], ...(title ? { title } : {}) },
    ]);
    expect(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual(expected);
    const response = await calendar.weeks(
      rows.map(([source], index) => ({
        index,
        sheet: name,
        cells: [
          [2 + 2 * index, 1, source],
          [3 + 2 * index, 1, '合成动作甲'],
        ],
      })),
      { header_cells: title ? [[1, 1, title]] : [] },
    );
    expect(response.status).toBe(200);
    expect(response.body.weeks.map((w: WeekResult) => w.start_date)).toEqual(expected);
  });

  it('keeps the full January to December span in 2026', async () => {
    const dates = Array.from({ length: 52 }, (_, i) =>
      new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10),
    );
    const calendar = await calendarImport([
      {
        name: '全年',
        rows: dates.map((date) => [date.slice(5).replace('-', '/'), '2025' + date.slice(4)]),
      },
    ]);
    expect(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual(dates);
  });

  it('uses an explicit date across split sheets and ignores a conflicting retry hint', async () => {
    const calendar = await calendarImport([
      { name: 'Week 1', rows: [['2029/12/24', '2029-12-24']] },
      { name: 'Week 2', rows: [['1/7', '2026-01-05']] },
    ]);
    expect(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual([
      '2029-12-24',
      '2030-01-07',
    ]);
    const reply = await calendar.weeks([
      {
        index: 0,
        cells: [
          [1, 1, '2029/12/24'],
          [2, 1, '合成动作甲'],
        ],
        start_date: '2026-12-21',
      },
    ]);
    expect(reply.body.weeks[0]).toMatchObject({ start_date: '2029-12-24', days: [{ weekday: 6 }] });
  });

  it.each([
    ['2027-01-04', '2027-01-04', 0],
    ['46391', '2027-01-04', 0],
    ['计划', null, 6],
  ] as const)('preserves the full response for %s', async (source, start_date, weekday) => {
    const calendar = await calendarImport([{ name: '计划', rows: [[source, start_date]] }]);
    const week = {
      index: 0,
      cells: [
        [2, 1, source],
        [3, 1, '合成动作甲'],
      ],
    };
    expect(calendar.outline.weeks).toEqual([
      {
        index: 0,
        label: 'W1',
        start_date,
        training_days: 1,
        region: { r1: 2, c1: 1, r2: 3, c2: 2, sheet: '计划' },
      },
    ]);
    const reply = await calendar.weeks([week]);
    expect(reply.body.weeks).toEqual([
      {
        index: 0,
        start_date,
        days: [
          {
            day_index: 1,
            weekday,
            rest: false,
            exercises: [{ ...groundingExercise([[3, 1]]), flags: ['inferred'] }],
          },
        ],
        unreadable: [],
      },
    ]);
  });
});

it('1 keeps the HEAD outline and latest block for normalized Excel dates', async () => {
  const latest = '最新';
  const previous = '上一周';
  const { outline } = await calendarImport([
    { name: latest, rows: [['46026', '2026-01-05']], extraCells: [[2, 2, '46027']] },
    { name: previous, rows: [['2025-12-29', '2025-12-29']] },
  ]);
  const header = { r1: 1, c1: 1, r2: 1, c2: 2 };
  const block = (id: string, sheet: string, start_date: string) => ({
    id,
    label: sheet,
    sheets: [sheet],
    weeks: [
      {
        index: 0,
        label: 'W1',
        training_days: 1,
        start_date,
        region: { r1: 2, c1: 1, r2: 3, c2: 2, sheet },
      },
    ],
    header_region_by_sheet: { [sheet]: header },
  });
  const blocks = [block('block-1', latest, '2026-01-05'), block('block-2', previous, '2025-12-29')];
  expect(outline).toEqual({
    import_id: expect.any(String),
    sheet: latest,
    weeks: blocks[0]?.weeks,
    header_region: header,
    blocks,
    skipped_sheets: [],
    truncated_rows: 0,
  });
});

it('7 reads the title above the column headings even with a header region', async () => {
  const { outline } = await calendarImport([
    {
      name: '计划',
      title: '开始 2024-01-08',
      rows: [
        ['WEEK 1 (1/8-1/14)', '2026-01-05'],
        ['WEEK 2 (1/15-1/21)', '2026-01-12'],
      ],
    },
  ]);
  expect(outline.weeks.map((w: WeekResult) => w.start_date)).toEqual(['2024-01-08', '2024-01-15']);
});

it.each(['columns', 'sheets'])('8 resolves grouped week indices across %s', async (layout) => {
  const rows: CalendarRow[] = [
    ['2026-01-05', '2026-01-05'],
    ['1/12', '2025-01-13'],
    ['7/7', '2025-07-07'],
    ['7/14', '2025-07-14'],
  ];
  const pages: CalendarPage[] =
    layout === 'columns'
      ? [
          {
            name: '并排',
            rows,
            positions: [
              [2, 1],
              [4, 1],
              [2, 4],
              [4, 4],
            ],
          },
        ]
      : [0, 2, 1, 3].map((i) => ({ name: 'Week ' + String(i + 1), rows: rows.slice(i, i + 1) }));
  const { outline } = await calendarImport(pages);
  expect(outline.weeks.map((w: WeekResult) => w.start_date)).toEqual([
    '2026-01-05',
    '2026-01-12',
    '2026-07-06',
    '2026-07-13',
  ]);
});

it('3 keeps the outline years in successive four-week requests, including a matched range end', async () => {
  const rows: CalendarRow[] = [
    ['12/14', '2025-12-15'],
    ['12/21', '2025-12-22'],
    ['12/28–1/3', '2026-01-05'],
    ['1/4', '2026-01-05'],
    ['1/11', '2026-01-12'],
    ['1/18', '2026-01-19'],
    ['1/25', '2026-01-26'],
    ['2/1', '2026-02-02'],
  ];
  const expected = [
    '2026-12-14',
    '2026-12-21',
    '2026-12-28',
    '2027-01-04',
    '2027-01-11',
    '2027-01-18',
    '2027-01-25',
    '2027-02-01',
  ];
  const calendar = await calendarImport([{ name: '冬训', rows }]);
  expect(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual(expected);
  const requests = rows.map(([source], index) => ({
    index,
    start_date: expected[index],
    cells: [
      [1, 1, source],
      [2, 1, '合成动作甲'],
    ],
  }));
  for (const start of [0, 4]) {
    const reply = await calendar.weeks(requests.slice(start, start + 4));
    expect(reply.status).toBe(200);
    expect(reply.body.weeks.map((w: WeekResult) => w.start_date)).toEqual(
      expected.slice(start, start + 4),
    );
  }
});

it('checks the whole worksheet row before reading a numeric date inside a narrow region', async () => {
  const { outline } = await calendarImport([
    {
      name: '计划',
      positions: [[2, 2]],
      extraCells: [[2, 1, '深蹲']],
      rows: [['3/5', '2025-03-03']],
    },
  ]);
  expect(outline.weeks[0].start_date).toBe('2025-03-03');
});

it.each([
  ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
  ['W1', 'W2', 'W3', 'W4'],
  ['1月', '2月', '3月', '4月'],
])('lets the first sheet of a plan date the sheets after it: %s', async (...names) => {
  const starts = ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26'];
  const { outline } = await calendarImport(
    ['1/5', '1/12', '1/19', '1/26'].map((text, i) => ({
      name: names[i] ?? '',
      ...(i ? {} : { title: '计划开始 2026-01-05' }),
      rows: [[`第${String(i + 1)}周 ${text}`, starts[i] ?? null]],
    })),
  );
  const found = outline.blocks.flatMap((b: { weeks: WeekResult[] }) => b.weeks);
  expect(found.map((w: WeekResult) => w.start_date)).toEqual(starts);
});

it('orders an unhinted weeks request by index while returning the request order', async () => {
  const rows: CalendarRow[] = [
    ['2026-01-05', '2026-01-05'],
    ['1/12', '2025-01-13'],
    ['7/7', '2025-07-07'],
    ['7/14', '2025-07-14'],
  ];
  const calendar = await calendarImport([{ name: '乱序', rows }]);
  const requests = rows.map(([text], index) => ({
    index,
    cells: [
      [1, 1, text],
      [2, 1, '合成动作甲'],
    ],
  }));
  const response = await calendar.weeks([requests[0], requests[2], requests[1], requests[3]]);
  expect(response.body.weeks.map((w: WeekResult) => [w.index, w.start_date])).toEqual([
    [0, '2026-01-05'],
    [2, '2026-07-06'],
    [1, '2026-01-12'],
    [3, '2026-07-13'],
  ]);
});

it('treats a decimal weight outside the week region as numeric row content', async () => {
  const { outline } = await calendarImport([
    {
      name: '重量',
      positions: [[2, 2]],
      extraCells: [[2, 1, '82.5']],
      rows: [['3/5', '2025-03-03']],
    },
  ]);
  expect(outline.weeks[0].start_date).toBe('2025-03-03');
});

it('carries the model spacing through four weeks with only January 4 written', async () => {
  const rows: CalendarRow[] = [
    ['1/4', '2025-12-29'],
    ['W2', '2026-01-05'],
    ['W3', '2026-01-12'],
    ['W4', '2026-01-19'],
  ];
  const expected = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'];
  const calendar = await calendarImport([{ name: '冬训', rows, extraCells: [[5, 2, '3-5']] }]);
  const reply = await calendar.weeks(
    rows.map(([text], index) => ({
      index,
      start_date: expected[index],
      cells: [
        [2, 1, text],
        [3, 1, '合成动作甲'],
        [3, 2, '3-5'],
      ],
    })),
  );
  for (const result of [calendar.outline, reply.body])
    expect.soft(result.weeks.map((week: WeekResult) => week.start_date)).toEqual(expected);
});

it.each([
  ['1/18', '82.5', '2026-01-19', '2027-01-18', 0],
  ['1/18', '12/10/8', '2026-01-19', '2027-01-18', 0],
  ['12/7', '25/12/10', '2026-12-07', '2026-12-07', 0],
  ...['1 / 18', '1 月 18 日', 'Day1 (1/18)', '第1天（1月18日）', '1/18（腿日）'].map(
    (text) => [text, '', '2026-01-19', '2027-01-18', 0] as const,
  ),
] as const)(
  'reads %s in the heading and ignores %s in the body',
  async (text, value, model, expected, weekday) => {
    const cells: WeekInput['cells'] = [
      [2, 1, text],
      [3, 1, '合成动作甲'],
    ];
    if (value === '82.5') cells.push([4, 1, '82.5'], [4, 2, '7.5']);
    else if (value) cells.push([3, 2, value]);
    const calendar = await calendarImport([
      { name: '训练', rows: [[text, model]], weekCells: [cells] },
    ]);
    const reply = await calendar.weeks([{ index: 0, start_date: expected, cells }], {
      partial_weekdays: true,
    });
    expect.soft(calendar.outline.weeks[0].start_date).toBe(expected);
    expect(reply.body.weeks[0]).toMatchObject({ start_date: expected, days: [{ weekday }] });
  },
);

it('reads a date column across four winter weeks and assigns both training weekdays', async () => {
  const rows: CalendarRow[] = [
    ['12/14', '2025-12-15'],
    ['12月21日', '2025-12-22'],
    ['12.28', '2025-12-29'],
    ['27/1/4', '2026-01-05'],
  ];
  const expected = ['2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04'];
  const wednesdays = ['12/16', '12/23', '12/30', '1/6'];
  const weekCells = rows.map(([text], i): WeekInput['cells'] => {
    const r = 3 + i * 3;
    return [
      [r, 3, text],
      [r, 4, '合成动作甲'],
      [r + 1, 3, wednesdays[i] ?? ''],
      [r + 1, 4, 'Monster Walk'],
      [r + 2, 4, '合成动作乙'],
    ];
  });
  const page: CalendarPage = {
    name: '跨年',
    extraCells: [[1, 3, 'D a T e']],
    rows,
    weekCells,
    positions: rows.map((_, i) => [3 + i * 3, 3]),
  };
  const calendar = await calendarImport([page], ({ index, cells }) => {
    const r = cells[0]?.[0] ?? 0;
    return Promise.resolve({
      index,
      start_date: rows[index]?.[1] ?? null,
      days: [
        {
          day_index: 1,
          weekday: 6,
          rest: false,
          label_cell: [r, 3],
          exercises: [groundingExercise([[r, 4]])],
        },
        {
          day_index: 2,
          weekday: 1,
          rest: false,
          label_cell: [r + 1, 3],
          exercises: [groundingExercise([[r + 2, 4]], '合成动作乙')],
        },
      ],
    });
  });
  const reply = await calendar.weeks(
    weekCells.map((cells, index) => ({
      index,
      cells,
      start_date: expected[index],
    })),
    { header_cells: [[1, 3, '日期']], partial_weekdays: true },
  );
  expect.soft(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual(expected);
  expect(reply.body.weeks).toMatchObject(
    expected.map((start_date) => ({
      start_date,
      days: [{ weekday: 0 }, { weekday: 2 }],
    })),
  );
});

it('restores a written Sunday after its old conflict disappears', async () => {
  const cells: WeekInput['cells'] = [
    [2, 1, '1/18'],
    [3, 1, '合成动作甲'],
    [4, 1, '周日'],
    [5, 1, '合成动作乙'],
  ];
  const calendar = await calendarImport(
    [{ name: '训练', rows: [['1/18', '2026-01-19']], weekCells: [cells] }],
    ({ index }) =>
      Promise.resolve({
        index,
        start_date: '2026-01-19',
        days: [
          {
            day_index: 1,
            weekday: 6,
            rest: false,
            label_cell: [2, 1],
            exercises: [groundingExercise([[3, 1]])],
          },
          {
            day_index: 2,
            weekday: 6,
            rest: false,
            label_cell: [4, 1],
            exercises: [groundingExercise([[5, 1]], '合成动作乙')],
          },
        ],
      }),
  );
  expect(calendar.outline.weeks[0].start_date).toBe('2027-01-18');
  for (const options of [{ partial_weekdays: true }, { detailed_failures: true }]) {
    const reply = await calendar.weeks([{ index: 0, cells, start_date: '2027-01-18' }], options);
    const days = reply.body.weeks[0].days as WeekResult['days'];
    expect.soft(days.map((day) => [day.weekday, day.weekday_conflict])).toEqual([
      [0, undefined],
      [6, undefined],
    ]);
  }
});

it('applies a date-column heading that appears between two outline weeks', async () => {
  const page: CalendarPage = {
    name: '训练',
    rows: [
      ['W1', null],
      ['1/18', '2026-01-19'],
    ],
    positions: [
      [2, 1],
      [5, 1],
    ],
    extraCells: [
      [4, 1, '日期'],
      [5, 2, '深蹲'],
    ],
  };
  const calendar = await calendarImport([page]);
  expect(calendar.outline.weeks.map((w: WeekResult) => w.start_date)).toEqual([null, '2027-01-18']);
});
