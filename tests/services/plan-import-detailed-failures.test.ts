import { afterEach, expect, it, vi } from 'vitest';
import fixture from '../../specs/089-import-partial-weekdays/fixtures/weekend-week.json';
import type {
  Cell,
  PlanImportModel,
  WeekInput,
  WeekSkeleton,
} from '../../src/services/plan-import/model';
import { parseWeeks } from '../../src/services/plan-import/parse-weeks';
import { PlanImportModelError } from '../../src/services/plan-import/retry';

const weekend: WeekInput = {
  index: fixture.index,
  cells: fixture.cells as Cell[],
  header_cells: fixture.header_cells as Cell[],
  detailed_failures: true,
};
const failure = (reason: string) => ({ index: 0, error: 'PARSE_FAILED', reason });
function read(parseWeek: PlanImportModel['parseWeek'], input = weekend) {
  return parseWeeks({ outline: vi.fn(), parseWeek }, [input], vi.fn());
}
afterEach(() => {
  vi.useRealTimers();
});

it('reports 402 once as a service failure and preserves the legacy reason', async () => {
  const parse = vi.fn().mockRejectedValue(new PlanImportModelError('MODEL_BUSY', 402));
  expect(await read(parse)).toEqual([failure('SERVICE_UNAVAILABLE')]);
  expect(parse).toHaveBeenCalledTimes(1);
  expect(await read(parse, { ...weekend, detailed_failures: false })).toEqual([
    failure('MODEL_BUSY'),
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
});

it.each([true, false])('retries a busy week only after 2s, success=%s', async (success) => {
  vi.useFakeTimers();
  const busy = new PlanImportModelError('MODEL_BUSY');
  const parse = vi.fn().mockRejectedValueOnce(busy);
  if (success) parse.mockResolvedValue(fixture.model_reply);
  else parse.mockRejectedValue(busy);
  const pending = read(parse);
  await vi.advanceTimersByTimeAsync(1999);
  expect(parse).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  const [week] = await pending;
  if (success) {
    if (!week || 'error' in week) throw new Error('missing weekend');
    expect(week.days.map((d) => d.weekday)).toEqual([0, 1, 3, null]);
    expect(week.days.flatMap((d) => d.exercises)).toHaveLength(29);
    expect(week.unreadable).toEqual([]);
  } else expect(week).toEqual(failure('SERVICE_UNAVAILABLE'));
  expect(parse).toHaveBeenCalledTimes(2);
});

const three: WeekInput = {
  index: 0,
  detailed_failures: true,
  header_cells: [[1, 1, '动作']],
  cells: [
    [2, 1, 'DAY1 周一'],
    [3, 1, '深蹲'],
    [4, 1, '第2天 周三'],
    [5, 1, '卧推'],
    [6, 1, 'DAY3 周末'],
    [7, 1, '硬拉'],
  ],
};
const fields = {
  name: '深蹲',
  sets: 1,
  reps: '5',
  intensity_kind: null,
  intensity_values: [],
  weight_values: [],
  note: '',
  family_guess: 'squat',
  flags: [],
};
function reply(exercises: unknown[], index = 0): WeekSkeleton {
  return {
    index,
    start_date: null,
    days: [{ day_index: 1, weekday: null, rest: false, exercises }],
  };
}
function fromNames({ cells, index }: WeekInput) {
  return Promise.resolve(
    reply(
      cells
        .filter(([, , text]) => ['深蹲', '卧推', '硬拉'].includes(text))
        .map(([row, col, name]) => ({ ...fields, name, source_cells: [[row, col]] })),
      index,
    ),
  );
}

it('splits a truncated week immediately and keeps three days with all their exercises', async () => {
  const parse = vi.fn(fromNames).mockRejectedValueOnce(new PlanImportModelError('OUTPUT_TOO_LONG'));
  const [week] = await read(parse, three);
  expect(week).toMatchObject({
    days: [
      { day_index: 1, weekday: 0, exercises: [{ name: '深蹲' }] },
      { day_index: 2, weekday: 2, exercises: [{ name: '卧推' }] },
      { day_index: 3, weekday: null, exercises: [{ name: '硬拉' }] },
    ],
    unreadable: [],
  });
  if (week && 'days' in week) for (const day of week.days) expect(day).not.toHaveProperty('failed');
  expect(parse.mock.calls.map(([input]) => input.cells.length)).toEqual([6, 2, 2, 2]);
});

it('retries invalid output per week and per day, preserving the second day label on failure', async () => {
  const parse = vi.fn((input: WeekInput) =>
    input.cells.some(([r]) => r === 5)
      ? Promise.resolve({ ...reply([]), index: 99 })
      : fromNames(input),
  );
  expect(await read(parse, three)).toMatchObject([
    {
      days: [
        { day_index: 1, exercises: [{ name: '深蹲' }] },
        {
          day_index: 2,
          weekday: 2,
          rest: false,
          label: { cell: [4, 1], text: '第2天 周三' },
          exercises: [],
          failed: 'INCOMPLETE',
        },
        { day_index: 3, exercises: [{ name: '硬拉' }] },
      ],
    },
  ]);
  expect(parse.mock.calls.map(([input]) => input.cells.length)).toEqual([6, 6, 2, 2, 2, 2]);
});

it('splits across columns with shared names, restores dates and resolves conflicts', async () => {
  const cells: Cell[] = [
    [1, 2, '2026-01-05 周一'],
    [1, 4, 'DAY2周一'],
    [2, 1, '深蹲'],
    [2, 2, '5'],
    [2, 4, '8'],
  ];
  const parse = vi.fn(fromNames).mockRejectedValueOnce(new PlanImportModelError('OUTPUT_TOO_LONG'));
  const result = await read(parse, { ...three, cells });
  expect(result).toMatchObject([
    {
      start_date: '2026-01-05',
      days: [
        { day_index: 1, weekday: 0, exercises: [{ name: '深蹲' }] },
        { day_index: 2, weekday: null, weekday_conflict: 1, exercises: [{ name: '深蹲' }] },
      ],
    },
  ]);
  expect(parse.mock.calls.slice(1).map(([w]) => w.cells)).toEqual([
    [cells[0], cells[2], cells[3]],
    [cells[1], cells[2], cells[4]],
  ]);
});

it.each(['row', 'col'] as const)(
  'reports unclear boundaries then uses explicit %s starts without a whole-week call',
  async (axis) => {
    const vertical: Cell[] = [
      [23, 1, '动作'],
      [27, 1, '深蹲'],
      [31, 2, '5'],
      [32, 1, '卧推'],
      [35, 2, '8'],
      [36, 1, '硬拉'],
    ];
    const cells: Cell[] = axis === 'row' ? vertical : vertical.map(([r, c, t]) => [c, r, t]);
    const parse = vi
      .fn(fromNames)
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(new Error());
    expect(await read(parse, { ...three, cells })).toEqual([failure('DAYS_UNCLEAR')]);
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();
    const result = await read(parse, { ...three, cells, day_starts: { axis, at: [27, 32, 36] } });
    expect(parse.mock.calls.map(([w]) => w.cells)).toEqual([
      [cells[0], cells[1], cells[2]],
      [cells[0], cells[3], cells[4]],
      [cells[0], cells[5]],
    ]);
    expect(result).toMatchObject([
      { days: [{ day_index: 1 }, { day_index: 2 }, { day_index: 3 }] },
    ]);
  },
);

it('reads only the requested day, keeping its original index and merging model containers', async () => {
  const parse = vi.fn().mockResolvedValue({
    index: 0,
    start_date: null,
    days: [
      { day_index: 1, weekday: 1, rest: false, exercises: [fields] },
      { day_index: 2, weekday: 2, rest: false, exercises: [{ ...fields, name: '卧推' }] },
    ],
  });
  const result = await read(parse, { ...three, only_days: [2] });
  expect(parse).toHaveBeenCalledTimes(1);
  expect(parse).toHaveBeenCalledWith(
    expect.objectContaining({ cells: three.cells.slice(2, 4) }),
    expect.any(Function),
  );
  expect(result).toMatchObject([
    { days: [{ day_index: 2, weekday: 2, exercises: [{ name: '深蹲' }, { name: '卧推' }] }] },
  ]);
});

it('skips empty and rest blocks and preserves a service failure next to a rest day', async () => {
  const parse = vi.fn().mockRejectedValue(new PlanImportModelError('MODEL_BUSY', 402));
  const cells: Cell[] = [
    [1, 1, '共用列头'],
    [2, 1, '周一'],
    [3, 1, '周二'],
    [4, 1, '休息'],
    [5, 1, '周三'],
    [6, 1, '深蹲'],
  ];
  const result = await read(parse, { ...three, cells, only_days: [1, 2, 3] });
  expect(parse).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject([
    {
      days: [
        { day_index: 1, rest: true, weekday: 0 },
        { day_index: 2, rest: true, weekday: 1 },
        { day_index: 3, rest: false, failed: 'SERVICE_UNAVAILABLE' },
      ],
    },
  ]);
});

const suspect = new PlanImportModelError('REGION_SUSPECT');
const twoWeeks: WeekInput = {
  ...three,
  cells: [
    [1, 1, 'WEEK 3'],
    [2, 1, '深蹲'],
    [5, 1, 'WEEK 4'],
    [6, 1, '硬拉'],
  ],
};

it.each(['row', 'col'])('cuts off WEEK 4 on a clean %s boundary before rereading', async (axis) => {
  const cells: Cell[] =
    axis === 'row' ? twoWeeks.cells : twoWeeks.cells.map(([r, c, t]) => [c, r, t]);
  const parse = vi.fn(fromNames).mockRejectedValueOnce(suspect);
  const result = await read(parse, { ...three, cells });
  expect(parse.mock.calls.map(([w]) => w.cells)).toEqual([cells, cells.slice(0, 2)]);
  expect(result).toMatchObject([{ days: [{ exercises: [{ name: '深蹲' }] }] }]);
});

it('reports only observed evidence after suspect regions resist recovery', async () => {
  const parse = vi.fn().mockRejectedValue(suspect);
  expect(await read(parse, twoWeeks)).toEqual([
    { ...failure('REGION_SUSPECT'), evidence: { cell: [5, 1], text: 'WEEK 4' } },
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(await read(parse, { ...three, cells: twoWeeks.cells.slice(0, 2) })).toEqual([
    failure('REGION_SUSPECT'),
  ]);
  expect(parse).toHaveBeenCalledTimes(3);
  const cells: Cell[] = [
    [1, 1, '2026-01-05 周一'],
    [2, 1, '深蹲'],
    [4, 1, '2026-01-12'],
    [5, 1, '硬拉'],
  ];
  expect(await read(parse, { ...three, cells })).toEqual([
    { ...failure('REGION_SUSPECT'), evidence: { cell: [4, 1], text: '2026-01-12' } },
  ]);
});

it('preserves each independently valid field, including mismatched weights and missing sets or name', async () => {
  const exercise = {
    ...fields,
    sets: 4,
    reps: '8',
    intensity_kind: 'rpe',
    intensity_values: ['7', '7', '7', '7'],
    weight_values: ['100', '105', '110'],
  };
  const parse = vi
    .fn()
    .mockResolvedValue(
      reply([
        exercise,
        { ...fields, sets: 0 },
        { ...fields, name: '   ' },
        { ...fields, sets: undefined, reps: '' },
      ]),
    );
  const [result] = await read(parse);
  if (!result || 'error' in result) throw new Error('missing diagnoses');
  expect(result.unreadable.map(({ reason, parsed }) => ({ reason, parsed }))).toEqual([
    { reason: 'SETS_VALUES_MISMATCH', parsed: exercise },
    { reason: 'MISSING_SETS', parsed: { ...fields, sets: null } },
    { reason: 'MISSING_NAME', parsed: { ...fields, name: null } },
    { reason: 'MISSING_SETS', parsed: { ...fields, sets: null, reps: null } },
  ]);
  expect(result.unreadable[0]?.detail).toEqual({ track: 'weight', sets: 4, got: 3 });
});

const mergedCells: Cell[] = [
  [20, 1, '传统硬拉'],
  [20, 2, '1×5'],
  [21, 1, '罗马尼亚硬拉'],
  [21, 2, '1×5'],
];
const merged = reply([
  {
    ...fields,
    name: '传统硬拉',
    source_cells: [
      [20, 1],
      [20, 2],
      [21, 1],
      [21, 2],
    ],
  },
]);
it('rereads two merged rows once each only after the correction, in source order', async () => {
  const parse = vi.fn((input: WeekInput) => {
    if (input.cells.length > 2) return Promise.resolve(merged);
    if (!input.cells[0]) throw new Error('no source row');
    const [r, , name] = input.cells[0];
    return Promise.resolve(
      reply([
        {
          ...fields,
          name,
          source_cells: [
            [r, 1],
            [r, 2],
          ],
        },
      ]),
    );
  });
  const result = await read(parse, { ...three, cells: mergedCells });
  expect(result).toMatchObject([
    {
      unreadable: [
        {
          reason: 'MERGED_ROWS',
          parsed: { name: '传统硬拉' },
          detail: {
            names: [
              { cell: [20, 1], text: '传统硬拉' },
              { cell: [21, 1], text: '罗马尼亚硬拉' },
            ],
            exercises: [
              {
                ...fields,
                name: '传统硬拉',
                source_cells: [
                  [20, 1],
                  [20, 2],
                ],
                unparsed: [],
              },
              {
                ...fields,
                name: '罗马尼亚硬拉',
                source_cells: [
                  [21, 1],
                  [21, 2],
                ],
                unparsed: [],
              },
            ],
          },
        },
      ],
    },
  ]);
  expect(parse.mock.calls[1]?.[0].correction_cells).toEqual([
    [20, 1],
    [20, 2],
    [21, 1],
    [21, 2],
  ]);
  expect(parse.mock.calls.map(([w]) => w.cells)).toEqual([
    mergedCells,
    mergedCells,
    mergedCells.slice(0, 2),
    mergedCells.slice(2),
  ]);
});

it('distinguishes unsplit prescriptions, invalid reps and source-only numeric evidence', async () => {
  const cells: Cell[] = [
    [2, 1, '深蹲'],
    [2, 2, '100*5/110*3'],
    [3, 1, '深蹲'],
    [3, 2, '看情况'],
    [4, 1, '卧推'],
    [4, 2, '随意'],
    [5, 1, '推举'],
    [5, 2, '2组×5/3组×8'],
  ];
  const parse = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        weight_values: ['100'],
        source_cells: [
          [2, 1],
          [2, 2],
        ],
      },
      {
        ...fields,
        reps: '看情况',
        source_cells: [
          [3, 1],
          [3, 2],
        ],
      },
      {
        ...fields,
        name: '卧推',
        weight_values: ['编造'],
        source_cells: [
          [4, 1],
          [4, 2],
        ],
      },
      {
        ...fields,
        name: '推举',
        sets: 2,
        note: '3组×8',
        source_cells: [
          [5, 1],
          [5, 2],
        ],
      },
      { ...fields, reps: '看情况', source_cells: [[4, 1]] },
    ]),
  );
  const [week] = await read(parse, { ...three, cells });
  if (!week || 'error' in week) throw new Error('missing week');
  expect(week.unreadable).toHaveLength(5);
  expect(week.unreadable).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        reason: 'UNSPLIT_SETS',
        detail: {
          segments: [
            { sets: 1, reps: '5', weight: '100' },
            { sets: 1, reps: '3', weight: '110' },
          ],
        },
      }),
      expect.objectContaining({
        reason: 'UNSPLIT_SETS',
        detail: {
          segments: [
            { sets: 2, reps: '5', weight: null },
            { sets: 3, reps: '8', weight: null },
          ],
        },
      }),
      expect.objectContaining({
        reason: 'INVALID_REPS',
        detail: { value: '看情况' },
        parsed: { ...fields, reps: null },
      }),
      expect.objectContaining({ reason: 'INVALID_REPS', detail: { value: null } }),
      expect.objectContaining({
        reason: 'INVALID_NUMBER',
        detail: { track: 'weight', value: null },
        parsed: { ...fields, name: '卧推', weight_values: null },
      }),
    ]),
  );
  expect(parse).toHaveBeenCalledTimes(2);
});

it('shares eight active calls across twelve weeks and their daily reads', async () => {
  vi.useFakeTimers();
  let active = 0,
    peak = 0;
  const parse = vi.fn(async (input: WeekInput) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    if (input.cells.length > 2) throw new PlanImportModelError('OUTPUT_TOO_LONG');
    return fromNames(input);
  });
  const pending = parseWeeks(
    { outline: vi.fn(), parseWeek: parse },
    Array.from({ length: 12 }, (_, index) => ({ ...three, index })),
  );
  await vi.runAllTimersAsync();
  const results = await pending;
  expect(peak).toBeLessThanOrEqual(8);
  expect(parse).toHaveBeenCalledTimes(48);
  expect(results.filter((w) => 'days' in w && w.days.length === 3)).toHaveLength(12);
});

it('stops at 90 seconds even for queued days and keeps calls already in flight', async () => {
  vi.useFakeTimers();
  const parse = vi.fn(async (input: WeekInput) => {
    await new Promise((resolve) => setTimeout(resolve, 45000));
    if (input.cells.length > 2) throw new PlanImportModelError('OUTPUT_TOO_LONG');
    return fromNames(input);
  });
  const pending = parseWeeks(
    { outline: vi.fn(), parseWeek: parse },
    Array.from({ length: 5 }, (_, index) => ({ ...three, index })),
  );
  await vi.runAllTimersAsync();
  const results = await pending;
  expect(parse).toHaveBeenCalledTimes(12);
  expect(results[2]).toMatchObject({
    days: [
      { day_index: 1, exercises: [{ name: '深蹲' }] },
      { day_index: 2, exercises: [{ name: '卧推' }] },
      { day_index: 3, failed: 'SERVICE_UNAVAILABLE' },
    ],
  });
  expect(results.slice(3)).toEqual(
    [3, 4].map((index) => ({ ...failure('SERVICE_UNAVAILABLE'), index })),
  );
});

it('accepts one-day containers before ordinal normalization, and rejects missing days', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, '深蹲'],
    [3, 1, 'DAY2'],
    [4, 1, '卧推'],
    [5, 1, 'DAY3'],
    [6, 1, '补休'],
  ];
  const parse = vi.fn(({ cells }: WeekInput) => {
    const row = cells[0]?.[0];
    const days =
      row === 1
        ? [
            { day_index: 1, weekday: 4, rest: false, exercises: [fields] },
            { day_index: 1, weekday: null, rest: false, exercises: [{ ...fields, name: '卧推' }] },
          ]
        : row === 3
          ? []
          : [{ day_index: 1, weekday: 6, rest: true, exercises: [] }];
    return Promise.resolve({ index: 0, start_date: null, days });
  });
  expect(await read(parse, { ...three, cells, only_days: [1, 2, 3] })).toMatchObject([
    {
      days: [
        { day_index: 1, weekday: 4, exercises: [{ name: '深蹲' }, { name: '卧推' }] },
        { day_index: 2, failed: 'INCOMPLETE' },
        { day_index: 3, weekday: 6, rest: true },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(4);
});

it('does not reread a combined heading cited alongside a single action as a merged name', async () => {
  const parse = vi.fn().mockResolvedValue({
    index: 0,
    start_date: null,
    days: [
      {
        day_index: 1,
        weekday: 0,
        rest: false,
        label_cell: [2, 1],
        exercises: [
          {
            ...fields,
            source_cells: [
              [2, 1],
              [3, 1],
              [3, 2],
            ],
          },
        ],
      },
    ],
  });
  expect(
    await read(parse, {
      ...three,
      cells: [
        [2, 1, 'DAY1 周一'],
        [3, 1, '深蹲'],
        [3, 2, '1×5'],
      ],
    }),
  ).toMatchObject([{ days: [{ exercises: [{ name: '深蹲' }] }], unreadable: [] }]);
  expect(parse).toHaveBeenCalledTimes(1);
});

it('finds explicit missing set segments without relying on notes and accepts fully split replies', async () => {
  const cells: Cell[] = [
    [2, 1, '深蹲'],
    [2, 2, '2组×5/3组×8'],
  ];
  const first = {
    ...fields,
    sets: 2,
    source_cells: [
      [2, 1],
      [2, 2],
    ],
  };
  const complete = reply([first, { ...first, sets: 3, reps: '8' }]);
  const parse = vi.fn().mockResolvedValue(reply([first]));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      unreadable: [
        {
          reason: 'UNSPLIT_SETS',
          detail: {
            segments: [
              { sets: 2, reps: '5', weight: null },
              { sets: 3, reps: '8', weight: null },
            ],
          },
        },
      ],
    },
  ]);
  parse.mockResolvedValue(complete);
  expect(await read(parse, { ...three, cells })).toMatchObject([
    { unreadable: [], days: [{ exercises: [{ sets: 2 }, { sets: 3 }] }] },
  ]);
  expect(parse).toHaveBeenCalledTimes(3);
});

it.each(['8+', '5'])('keeps covered explicit segments ending in %s', async (last) => {
  const cells: Cell[] = [
    [2, 1, '深蹲'],
    [2, 2, '2组×5/3组×' + last],
  ];
  const first = {
    ...fields,
    sets: 2,
    source_cells: [
      [2, 1],
      [2, 2],
    ],
  };
  const exercises =
    last === '5' ? [{ ...first, sets: 5 }] : [first, { ...first, sets: 3, reps: last }];
  const parse = vi.fn().mockResolvedValue(reply(exercises));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    { unreadable: [], days: [{ exercises }] },
  ]);
  expect(parse).toHaveBeenCalledTimes(1);
  parse.mockResolvedValue(reply([first]));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      unreadable: [
        {
          reason: 'UNSPLIT_SETS',
          detail: {
            segments: [
              { sets: 2, reps: '5', weight: null },
              { sets: 3, reps: last, weight: null },
            ],
          },
        },
      ],
    },
  ]);
});

it('recovers the 089 weekend fixture by day after a suspect week without clipping ordinary text', async () => {
  const parse = vi
    .fn(({ cells }: WeekInput) => {
      const number = cells.find(([, , text]) => text.startsWith('DAY'))?.[2].at(3);
      const day = fixture.model_reply.days[Number(number) - 1];
      if (!day) throw new Error('missing day in fixture');
      return Promise.resolve({ ...fixture.model_reply, days: [day] });
    })
    .mockRejectedValueOnce(suspect);
  const [week] = await read(parse);
  if (!week || 'error' in week) throw new Error('missing weekend');
  expect(parse).toHaveBeenCalledTimes(5);
  expect(week.days.map((day) => day.exercises.length)).toEqual([8, 7, 7, 7]);
  expect(week.days.map((day) => day.weekday)).toEqual([0, 1, 3, null]);
  expect(week.days[3]?.label).toEqual({ cell: [59, 1], text: 'DAY4 周末' });
  expect(week.unreadable).toEqual([]);
});

it('keeps a corrected candidate and never recursively retries a failed row', async () => {
  const parse = vi
    .fn()
    .mockResolvedValueOnce(merged)
    .mockResolvedValueOnce(merged)
    .mockRejectedValueOnce(new PlanImportModelError('BAD_OUTPUT'))
    .mockResolvedValueOnce(
      reply([
        {
          ...fields,
          name: '罗马尼亚硬拉',
          source_cells: [
            [21, 1],
            [21, 2],
          ],
        },
      ]),
    );
  const input = { ...three, cells: mergedCells };
  expect(await read(parse, input)).toMatchObject([
    {
      unreadable: [
        {
          reason: 'MERGED_ROWS',
          detail: {
            exercises: [null, { name: '罗马尼亚硬拉' }],
          },
        },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(4);
  parse.mockClear();
  parse.mockResolvedValueOnce(merged).mockResolvedValueOnce(
    reply([
      {
        ...fields,
        name: '传统硬拉',
        source_cells: [
          [20, 1],
          [20, 2],
        ],
      },
      {
        ...fields,
        name: '罗马尼亚硬拉',
        source_cells: [
          [21, 1],
          [21, 2],
        ],
      },
    ]),
  );
  expect(await read(parse, input)).toMatchObject([
    { unreadable: [], days: [{ exercises: [{ name: '传统硬拉' }, { name: '罗马尼亚硬拉' }] }] },
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
});

it('uses the same clipped week for a failed day and an only_days retry', async () => {
  const cells: Cell[] = [
    [1, 1, 'WEEK 3'],
    [2, 1, 'DAY1'],
    [3, 1, '深蹲'],
    [4, 1, 'DAY2'],
    [5, 1, '卧推'],
    [6, 1, 'DAY3'],
    [7, 1, '硬拉'],
    [8, 1, 'DAY4'],
    [9, 1, '深蹲'],
    [10, 1, 'WEEK 4'],
    [11, 1, 'DAY1'],
    [12, 1, '硬拉'],
    [13, 1, 'DAY2'],
    [14, 1, '深蹲'],
    [15, 1, 'DAY3'],
    [16, 1, '卧推'],
    [17, 1, 'DAY4'],
    [18, 1, '硬拉'],
  ];
  const initial = vi
    .fn((input: WeekInput) =>
      input.cells.some(([row]) => row === 4)
        ? Promise.reject(new PlanImportModelError('BAD_OUTPUT'))
        : fromNames(input),
    )
    .mockRejectedValueOnce(suspect)
    .mockRejectedValueOnce(suspect);
  expect(await read(initial, { ...three, cells })).toMatchObject([
    {
      days: [
        { day_index: 1 },
        { day_index: 2, failed: 'INCOMPLETE', label: { cell: [4, 1] } },
        { day_index: 3 },
        { day_index: 4 },
      ],
    },
  ]);
  const retry = vi.fn(fromNames);
  expect(await read(retry, { ...three, cells, only_days: [2] })).toMatchObject([
    { days: [{ day_index: 2, label: { cell: [4, 1] }, exercises: [{ name: '卧推' }] }] },
  ]);
  expect(retry.mock.calls.map(([w]) => w.cells)).toEqual([
    [
      [1, 1, 'WEEK 3'],
      [4, 1, 'DAY2'],
      [5, 1, '卧推'],
    ],
  ]);
});

it.each([
  {
    layout: 'across a row',
    first: [1, 1, 'DAY1'],
    second: [9, 1, 'DAY2'],
    a: [1, 2, '周一'],
    b: [9, 2, '周三'],
    squat: [3, 1, '深蹲'],
    bench: [11, 1, '卧推'],
  },
  {
    layout: 'down a column',
    first: [1, 1, 'DAY1'],
    second: [9, 1, 'DAY2'],
    a: [2, 1, '周一'],
    b: [10, 1, '周三'],
    squat: [3, 1, '深蹲'],
    bench: [11, 1, '卧推'],
  },
  {
    layout: 'in two header rows',
    first: [1, 1, 'DAY1'],
    second: [1, 2, 'DAY2'],
    a: [2, 1, '周一'],
    b: [2, 2, '周三'],
    squat: [3, 1, '深蹲'],
    bench: [3, 2, '卧推'],
  },
  {
    layout: 'in date and weekday rows',
    first: [1, 1, '2026-01-05'],
    second: [1, 2, '2026-01-07'],
    a: [2, 1, '周一'],
    b: [2, 2, '周三'],
    squat: [3, 1, '深蹲'],
    bench: [3, 2, '卧推'],
  },
] satisfies {
  layout: string;
  first: Cell;
  second: Cell;
  a: Cell;
  b: Cell;
  squat: Cell;
  bench: Cell;
}[])(
  'treats paired headers $layout as one day each',
  async ({ first, second, a, b, squat, bench }) => {
    const parse = vi
      .fn(fromNames)
      .mockRejectedValueOnce(new PlanImportModelError('OUTPUT_TOO_LONG'));
    const cells = [first, second, a, b, squat, bench];
    expect(await read(parse, { ...three, cells })).toMatchObject([
      {
        days: [
          {
            day_index: 1,
            weekday: 0,
            label: { cell: first.slice(0, 2), text: first[2] },
            exercises: [{ name: '深蹲' }],
          },
          {
            day_index: 2,
            weekday: 2,
            label: { cell: second.slice(0, 2), text: second[2] },
            exercises: [{ name: '卧推' }],
          },
        ],
      },
    ]);
    expect(parse.mock.calls.slice(1).map(([w]) => w.cells)).toEqual([
      [first, a, squat],
      [second, b, bench],
    ]);
  },
);

it('recognizes short descriptions only after a full ordinal and a separator', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1 腿日'],
    [2, 1, '深蹲'],
    [2, 2, '周二减7.5'],
    [3, 1, 'DAY 2 - 推'],
    [4, 1, '卧推'],
    [4, 2, 'D1 说明'],
    [5, 1, '第3天 深蹲'],
    [6, 1, '硬拉'],
    [6, 2, '星期三 说明'],
    [7, 1, '第 4 天：一二三四五六七八九十甲乙'],
    [8, 1, '卧推'],
    [8, 2, 'DAY5 甲乙丙丁戊己庚辛壬癸一二三'],
    [8, 3, 'DAY6腿日'],
  ];
  const parse = vi.fn(fromNames).mockRejectedValueOnce(new PlanImportModelError('OUTPUT_TOO_LONG'));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      days: [
        { day_index: 1, label: { text: 'DAY1 腿日' }, weekday: null },
        { day_index: 2, label: { text: 'DAY 2 - 推' }, weekday: null },
        { day_index: 3, label: { text: '第3天 深蹲' }, weekday: null },
        { day_index: 4, label: { text: '第 4 天：一二三四五六七八九十甲乙' }, weekday: null },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(5);
});

it('excludes both paired headers from rest checks and counts days after pairing', async () => {
  const cells: Cell[] = [];
  for (const [i, weekday] of ['周一', '周二', '周三', '周四'].entries()) {
    cells.push([1, i + 1, 'DAY' + String(i + 1)], [2, i + 1, weekday]);
  }
  cells.push([3, 2, '休息'], [3, 3, '深蹲'], [3, 4, '卧推']);
  const parse = vi.fn(fromNames);
  expect(await read(parse, { ...three, cells, only_days: [1, 2, 3, 4] })).toMatchObject([
    {
      days: [
        { day_index: 1, weekday: 0, rest: true },
        { day_index: 2, weekday: 1, rest: true },
        { day_index: 3, weekday: 2, rest: false },
        { day_index: 4, weekday: 3, rest: false },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
});

it('keeps consecutive weekdays and labels separated by training as different days', async () => {
  const cells: Cell[] = [
    [1, 1, '周一'],
    [2, 1, '周二'],
    [3, 2, '卧推'],
    [4, 1, 'DAY3'],
    [5, 2, '深蹲'],
    [6, 1, '周五'],
    [7, 2, '硬拉'],
  ];
  const parse = vi.fn(fromNames);
  expect(await read(parse, { ...three, cells, only_days: [1, 2, 3, 4] })).toMatchObject([
    {
      days: [
        { day_index: 1, weekday: 0, rest: true },
        { day_index: 2, weekday: 1, rest: false },
        { day_index: 3, weekday: null, exercises: [{ name: '深蹲' }] },
        { day_index: 4, weekday: 4, exercises: [{ name: '硬拉' }] },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(3);
});

it.each([
  ['DAY1 周一 腿日', 0],
  ['第1天：周一 腿日', 0],
  ['DAY1 周二减7.5', null],
] as const)(
  'only uses a complete weekday before a short description in %s',
  async (text, weekday) => {
    const cells: Cell[] = [
      [1, 1, text],
      [2, 1, '深蹲'],
    ];
    expect(await read(fromNames, { ...three, cells, only_days: [1] })).toMatchObject([
      { days: [{ weekday, label: { text } }] },
    ]);
  },
);

it('pairs an ordinal and a date separated only by rest', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, '休息'],
    [3, 1, '2026-01-05'],
    [4, 1, 'DAY2'],
    [5, 1, '卧推'],
  ];
  const parse = vi.fn(fromNames);
  expect(await read(parse, { ...three, cells, only_days: [1, 2] })).toMatchObject([
    {
      start_date: '2026-01-05',
      days: [
        { day_index: 1, weekday: 0, rest: true, label: { text: 'DAY1' } },
        { day_index: 2, exercises: [{ name: '卧推' }] },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(1);
});

it.each(['row', 'col'])('keeps training on the first header line separate (%s)', async (axis) => {
  const vertical: Cell[] = [
    [1, 1, 'DAY1'],
    [1, 2, '深蹲'],
    [2, 1, '周二'],
    [2, 2, '卧推'],
  ];
  const cells: Cell[] = axis === 'row' ? vertical : vertical.map(([r, c, t]) => [c, r, t]);
  expect(await read(fromNames, { ...three, cells, only_days: [2] })).toMatchObject([
    { days: [{ day_index: 2, weekday: 1, exercises: [{ name: '卧推' }] }] },
  ]);
});

it('leaves a rest day alone when a second label sits beside the next header', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, '周二'],
    [2, 2, 'DAY2'],
    [3, 1, '卧推'],
  ];
  expect(await read(fromNames, { ...three, cells, only_days: [1, 2] })).toMatchObject([
    {
      days: [
        { day_index: 1, weekday: null, rest: true },
        { day_index: 2, weekday: 1, label: { text: '周二' }, exercises: [{ name: '卧推' }] },
      ],
    },
  ]);
});

it('honors manual starts across a week boundary even with only_days', async () => {
  const parse = vi.fn(fromNames);
  expect(
    await read(parse, { ...twoWeeks, day_starts: { axis: 'row', at: [1, 5] }, only_days: [2] }),
  ).toMatchObject([{ days: [{ day_index: 2, exercises: [{ name: '硬拉' }] }] }]);
  expect(parse.mock.calls.map(([w]) => w.cells)).toEqual([twoWeeks.cells.slice(2)]);
});

it.each([
  ['2026-01-05', '周二'],
  ['DAY1', '待定'],
  ['机动', '第2天'],
])('keeps non-complementary labels %s and %s separate', async (a, b) => {
  const cells: Cell[] = [
    [1, 1, a],
    [2, 1, b],
    [3, 1, '深蹲'],
  ];
  expect(await read(fromNames, { ...three, cells, only_days: [1, 2] })).toMatchObject([
    {
      days: [
        { rest: true, label: { text: a } },
        { rest: false, label: { text: b } },
      ],
    },
  ]);
});

it('rejects unaligned day labels with descriptions', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1 腿日'],
    [2, 1, '深蹲'],
    [3, 2, '第2天 推'],
    [4, 2, '卧推'],
  ];
  const parse = vi.fn(fromNames);
  expect(await read(parse, { ...three, cells, only_days: [1] })).toEqual([failure('DAYS_UNCLEAR')]);
  expect(parse).not.toHaveBeenCalled();
});

it('keeps a single pair on the header row together when the exercise is below the first cell', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [1, 2, '周一'],
    [2, 1, '深蹲'],
  ];
  const parse = vi.fn(fromNames).mockRejectedValueOnce(new PlanImportModelError('OUTPUT_TOO_LONG'));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      days: [{ day_index: 1, weekday: 0, label: { text: 'DAY1' }, exercises: [{ name: '深蹲' }] }],
    },
  ]);
  expect(parse.mock.calls[1]?.[0].cells).toEqual(cells);
});

it('does not pair a diagonal ordinal and weekday', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [1, 2, '深蹲'],
    [2, 2, '周一'],
  ];
  expect(await read(fromNames, { ...three, cells, only_days: [1] })).toEqual([
    failure('DAYS_UNCLEAR'),
  ]);
});

const coachTable: WeekInput = {
  index: 0,
  detailed_failures: true,
  header_cells: [
    [1, 1, '动作'],
    [1, 2, '组数'],
    [1, 3, '次数'],
    [1, 4, '重量'],
    [1, 5, 'RPE'],
    [1, 6, '备注'],
  ],
  cells: [
    [2, 1, 'DAY1'],
    [3, 1, '哈克深蹲'],
    [3, 2, '4'],
    [3, 3, '8'],
    [3, 4, '100/105/110'],
    [3, 5, '7'],
    [4, 1, '臀桥'],
    [4, 3, '12'],
    [4, 4, '80'],
    [4, 5, '7'],
    [5, 1, '髋部激活'],
  ],
};
function providerOutput() {
  return reply([
    {
      ...fields,
      name: '哈克深蹲',
      sets: 4,
      reps: '8',
      intensity_kind: 'rpe',
      intensity_values: ['7'],
      weight_values: [],
      unparsed: [{ field: 'weight', text: '100/105/110' }],
      note: '重量 100/105/110 仅列 3 个值，按 4 组无法逐组对应',
      source_cells: [
        [3, 1],
        [3, 2],
        [3, 3],
        [3, 4],
        [3, 5],
      ],
    },
    {
      ...fields,
      name: '臀桥',
      sets: 0,
      reps: '12',
      note: '组数未写',
      source_cells: [
        [4, 1],
        [4, 3],
      ],
    },
  ]);
}

it.each([
  {
    reason: 'SETS_VALUES_MISMATCH',
    detail: { track: 'weight', sets: 4, got: 3 },
    parsed: { name: '哈克深蹲', weight_values: ['100', '105', '110'] },
  },
  {
    reason: 'MISSING_SETS',
    parsed: {
      name: '臀桥',
      sets: null,
      reps: '12',
      weight_values: ['80'],
      intensity_kind: 'rpe',
      intensity_values: ['7'],
    },
  },
  {
    reason: 'MISSING_SETS',
    source_cells: [[5, 1]],
    parsed: {
      name: '髋部激活',
      sets: null,
      reps: null,
      intensity_kind: null,
      intensity_values: null,
      weight_values: null,
      flags: null,
      note: null,
      family_guess: null,
    },
  },
])('recovers $parsed.name from provider output without a retry', async (expected) => {
  const parse = vi.fn().mockResolvedValue(providerOutput());
  const [result] = await read(parse, coachTable);
  if (!result || 'error' in result) throw new Error('missing week');
  expect(
    result.unreadable.find((item) => item.parsed?.name === expected.parsed.name),
  ).toMatchObject(expected);
  expect(parse).toHaveBeenCalledTimes(1);
});

it('strips provider output explanations from an unreadable note', async () => {
  const [result] = await read(vi.fn().mockResolvedValue(providerOutput()), coachTable);
  if (!result || 'error' in result) throw new Error('missing week');
  expect(result.unreadable.find((item) => item.parsed?.name === '臀桥')?.parsed?.note).toBe('');
});

it('leaves provider output unchanged in the legacy path', async () => {
  const [result] = await read(vi.fn().mockResolvedValue(providerOutput()), {
    ...coachTable,
    detailed_failures: false,
  });
  expect(result).toMatchObject({
    unreadable: [],
    days: [
      {
        exercises: [
          {
            name: '哈克深蹲',
            weight_values: [],
            unparsed: [{ field: 'weight', text: '100/105/110' }],
            note: '重量 100/105/110 仅列 3 个值，按 4 组无法逐组对应',
          },
          { name: '臀桥', note: '组数未写' },
        ],
      },
    ],
  });
});

it('restores complete unparsed lists on both tracks and keeps nonnumeric entries', async () => {
  const cells: Cell[] = [
    [1, 1, '深蹲'],
    [1, 2, '4'],
    [1, 3, '57.5/65、57.5*2'],
    [1, 4, '7, 7.5，8/9'],
  ];
  const unparsed = [
    { field: 'weight', text: '57.5/65、57.5*2' },
    { field: 'intensity', text: '7, 7.5，8/9' },
    { field: 'reps', text: '6/8' },
    { field: 'weight', text: '100/未知' },
  ];
  const model = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        sets: 4,
        intensity_kind: 'rpe',
        unparsed,
        source_cells: [
          [1, 1],
          [1, 2],
          [1, 3],
          [1, 4],
        ],
      },
    ]),
  );
  expect(await read(model, { ...three, cells })).toMatchObject([
    {
      unreadable: [],
      days: [
        {
          exercises: [
            {
              unparsed: unparsed.slice(2),
              weight_values: ['57.5', '65', '57.5', '57.5'],
              intensity_values: ['7', '7.5', '8', '9'],
            },
          ],
        },
      ],
    },
  ]);
});

it.each([
  ['6.5*2/7', ['6.5', '6.5', '7']],
  ['7', ['7']],
] as const)(
  'checks recovered intensity against actual unparsed counts for %s',
  async (text, values) => {
    const model = vi.fn().mockResolvedValue(
      reply([
        {
          ...fields,
          sets: 4,
          intensity_kind: 'rir',
          unparsed: [{ field: 'intensity', text }],
          source_cells: [[3, 1]],
        },
      ]),
    );
    expect(await read(model, three)).toMatchObject([
      {
        unreadable: [
          {
            reason: 'SETS_VALUES_MISMATCH',
            detail: { track: 'intensity', sets: 4, got: values.length },
            parsed: { intensity_values: values },
          },
        ],
      },
    ]);
  },
);

it('leaves malformed unparsed lists and populated tracks untouched', async () => {
  const unparsed = [
    ...['100/', '60%top', '7//8', '1*0', '1*999999999999', '100*5/不明', '3.4.5'].map((text) => ({
      field: 'weight',
      text,
    })),
    { field: 'intensity', text: '9' },
  ];
  const model = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        intensity_kind: 'rpe',
        intensity_values: ['8'],
        unparsed,
        source_cells: [[3, 1]],
      },
    ]),
  );
  expect(await read(model, three)).toMatchObject([
    {
      unreadable: [],
      days: [
        {
          exercises: [
            {
              unparsed,
              intensity_values: ['8'],
              weight_values: [],
            },
          ],
        },
      ],
    },
  ]);
});

it('filters only explanation segments absent from this source row, even for valid exercises', async () => {
  const cells: Cell[] = [
    [1, 1, '深蹲'],
    [1, 6, '教练说无法完成则停'],
    [2, 1, '卧推'],
    [2, 6, '组数未写'],
  ];
  const model = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        source_cells: [[1, 1]],
        note: '组数未写；无法完成则停;次数未写明·节奏 310\n仅 3 个值；仅列两组；不匹配；未展开；留空',
      },
      { ...fields, name: '卧推', source_cells: [[2, 1]], note: '组数未写·暂停 2s' },
    ]),
  );
  const [week] = await read(model, { ...three, cells });
  if (!week || 'error' in week) throw new Error('missing week');
  const notes = week.days[0]?.exercises.map((exercise) => exercise.note);
  expect(notes?.[0]?.split(/[；;·\n]/)).toEqual(['无法完成则停', '节奏 310']);
  expect(notes?.[1]).toBe('组数未写·暂停 2s');
});

it.each(['重量', '重量(kg)', '预期重量', 'weight', 'Load'])(
  'recovers missing sets from the closest inline %s and RIR columns during a day retry',
  async (weight) => {
    const cells: Cell[] = [
      [1, 1, 'DAY1'],
      [2, 1, '动作'],
      [2, 4, '重量'],
      [2, 5, 'RPE'],
      [4, 1, '动作'],
      [4, 4, 'RIR'],
      [4, 5, weight],
      [6, 1, '臀桥'],
      [6, 3, '12'],
      [6, 4, '2.5、2'],
      [6, 5, '80*2'],
      [9, 1, '动作'],
      [9, 4, '重量'],
      [9, 5, 'RPE'],
    ];
    const parse = vi.fn().mockResolvedValue(
      reply([
        {
          ...fields,
          name: '臀桥',
          sets: 0,
          reps: '12',
          source_cells: [
            [1, 1],
            [6, 1],
          ],
        },
      ]),
    );
    expect(await read(parse, { ...coachTable, cells, only_days: [1] })).toMatchObject([
      {
        unreadable: [
          {
            reason: 'MISSING_SETS',
            parsed: {
              name: '臀桥',
              sets: null,
              reps: '12',
              weight_values: ['80', '80'],
              intensity_kind: 'rir',
              intensity_values: ['2.5', '2'],
            },
          },
        ],
      },
    ]);
  },
);

it('keeps written values for missing sets when only the other track needs a header', async () => {
  const cells: Cell[] = [
    [4, 1, '臀桥'],
    [4, 3, '12'],
    [4, 4, '80'],
    [4, 5, '7'],
  ];
  const parse = vi
    .fn()
    .mockResolvedValue(
      reply([
        { ...fields, name: '臀桥', sets: 0, weight_values: ['65', '70'], source_cells: [[4, 1]] },
      ]),
    );
  expect(await read(parse, { ...coachTable, cells })).toMatchObject([
    {
      unreadable: [
        { parsed: { weight_values: ['65', '70'], intensity_kind: 'rpe', intensity_values: ['7'] } },
      ],
    },
  ]);
});

it('leaves missing sets without guessed values for unknown headers and nonnumeric cells', async () => {
  const parse = vi
    .fn()
    .mockResolvedValue(reply([{ ...fields, name: '臀桥', sets: 0, source_cells: [[4, 1]] }]));
  const row: Cell[] = [
    [4, 1, '臀桥'],
    [4, 3, '12'],
    [4, 4, '80'],
    [4, 5, '7'],
  ];
  const inputs: WeekInput[] = [
    { ...coachTable, cells: row, header_cells: [] },
    { ...coachTable, cells: [[3, 1, '动作'], [3, 4, '实际重量'], [3, 5, '实际RPE'], ...row] },
    {
      ...coachTable,
      cells: [
        [4, 1, '臀桥'],
        [4, 4, '80kg'],
        [4, 5, '7-8'],
      ],
    },
  ];
  for (const input of inputs)
    expect(await read(parse, input)).toMatchObject([
      {
        unreadable: [{ parsed: { weight_values: [], intensity_kind: null, intensity_values: [] } }],
      },
    ]);
});

it.each([false, true])(
  'recovers omitted names only from the name column of their own day, dated=%s',
  async (dated) => {
    const cells: Cell[] = [
      [1, 1, dated ? 'DAY1 周一' : 'DAY1'],
      [2, 1, '深蹲'],
      [2, 2, '4×5'],
      [3, 1, '髋部激活'],
      [4, 2, '其他列文字'],
      [5, 1, dated ? 'DAY2 周三' : 'DAY2'],
      [6, 1, '不是动作列'],
      [7, 2, '泡沫轴放松'],
      [8, 2, '卧推'],
      [8, 3, '3×8'],
      [9, 1, dated ? 'DAY3 周五' : 'DAY3'],
      [10, 2, '没有其他动作'],
    ];
    const parse = vi.fn().mockResolvedValue({
      index: 0,
      start_date: null,
      days: [
        {
          day_index: 1,
          weekday: 0,
          rest: false,
          exercises: [
            {
              ...fields,
              sets: 4,
              source_cells: [
                [2, 1],
                [2, 2],
              ],
            },
          ],
        },
        {
          day_index: 2,
          weekday: 2,
          rest: false,
          exercises: [
            {
              ...fields,
              name: '卧推',
              sets: 3,
              reps: '8',
              source_cells: [
                [8, 2],
                [8, 3],
              ],
            },
          ],
        },
      ],
    });
    expect(await read(parse, { ...three, cells })).toMatchObject([
      {
        unreadable: [
          {
            reason: 'MISSING_SETS',
            day_index: 1,
            weekday: dated ? 0 : null,
            source_cells: [[3, 1]],
            parsed: { name: '髋部激活' },
          },
          {
            reason: 'MISSING_SETS',
            day_index: 2,
            weekday: dated ? 2 : null,
            source_cells: [[7, 2]],
            parsed: { name: '泡沫轴放松' },
          },
        ],
      },
    ]);
  },
);

it('excludes titles, instructions and referenced name-only rows on a day retry', async () => {
  const ignored = [
    '热身',
    '激活',
    '主项',
    '辅助',
    '辅助项',
    '力量',
    '放松',
    '拉伸',
    '有氧',
    '备注',
  ].flatMap((text) => [text, text + '：', text + ':']);
  ignored.push(
    '休息',
    '动作',
    '组数',
    '次数',
    '重量(kg)',
    'RPE',
    'WEEK 3',
    '一二三四五六七八九十甲乙丙',
    '提示。',
    '提示，放松',
    '提示；放松',
    '提示,放松',
    '提示;放松',
    '4×8',
    '3组×5',
    '5',
  );
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, 'DAY2 周三'],
    [3, 1, '深蹲'],
    [4, 1, '臀桥'],
    [5, 1, '髋部激活'],
    [6, 1, '提示'],
    [6, 2, '和其他内容'],
    ...ignored.map((text, i): Cell => [i + 7, 1, text]),
  ];
  const parse = vi.fn().mockResolvedValue(
    reply([
      { ...fields, source_cells: [[3, 1]] },
      { ...fields, name: '臀桥', sets: 0, source_cells: [[4, 1]] },
    ]),
  );
  expect(await read(parse, { ...three, cells, only_days: [2] })).toMatchObject([
    {
      days: [{ day_index: 2, exercises: [{ name: '深蹲' }] }],
      unreadable: [
        { reason: 'MISSING_SETS', day_index: 2, source_cells: [[4, 1]], parsed: { name: '臀桥' } },
        {
          reason: 'MISSING_SETS',
          day_index: 2,
          weekday: 2,
          source_cells: [[5, 1]],
          parsed: { name: '髋部激活' },
        },
      ],
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(1);
});

it('leaves unnamed continuation sets on the preceding exercise and excludes titles before the day', async () => {
  const cells: Cell[] = [
    [1, 1, '标题'],
    [2, 1, 'DAY1'],
    [3, 1, '深蹲'],
    [3, 2, '4×5'],
    [4, 2, '2×8'],
    [5, 1, '泡沫轴放松'],
  ];
  const parse = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        sets: 4,
        source_cells: [
          [3, 1],
          [3, 2],
        ],
      },
      { ...fields, sets: 2, reps: '8', source_cells: [[4, 2]] },
    ]),
  );
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      days: [
        {
          exercises: [
            { name: '深蹲', sets: 4 },
            { name: '深蹲', sets: 2 },
          ],
        },
      ],
      unreadable: [
        { reason: 'MISSING_SETS', source_cells: [[5, 1]], parsed: { name: '泡沫轴放松' } },
      ],
    },
  ]);
});

it('does not cross into another day when filling values on a horizontal sheet', async () => {
  const cells: Cell[] = [
    [1, 1, '周一'],
    [1, 4, '周二'],
    [2, 1, '动作'],
    [2, 2, '重量'],
    [2, 3, 'RPE'],
    [2, 4, '动作'],
    [2, 5, '重量'],
    [2, 6, 'RPE'],
    [3, 1, '深蹲'],
    [3, 2, '100'],
    [3, 3, '8'],
    [3, 4, '臀桥'],
    [3, 5, '60'],
    [3, 6, '7'],
  ];
  const parse = vi
    .fn()
    .mockResolvedValue(reply([{ ...fields, name: '臀桥', sets: 0, source_cells: [[3, 4]] }]));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      unreadable: [
        {
          reason: 'MISSING_SETS',
          weekday: 1,
          parsed: { weight_values: ['60'], intensity_values: ['7'] },
        },
      ],
    },
  ]);
});

it('uses the separate header when only the previous day has local column titles', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, '动作'],
    [2, 4, 'RIR'],
    [2, 5, '重量'],
    [3, 1, '深蹲'],
    [5, 1, 'DAY2'],
    [6, 1, '臀桥'],
    [6, 4, '60'],
    [6, 5, '7'],
  ];
  const parse = vi
    .fn()
    .mockResolvedValue(reply([{ ...fields, name: '臀桥', sets: 0, source_cells: [[6, 1]] }]));
  expect(await read(parse, { ...coachTable, cells })).toMatchObject([
    {
      unreadable: [
        { parsed: { weight_values: ['60'], intensity_kind: 'rpe', intensity_values: ['7'] } },
      ],
    },
  ]);
});

it('keeps extra titles and explicit headers out of omitted actions', async () => {
  const cells: Cell[] = [
    [1, 1, 'DAY1'],
    [2, 1, '深蹲'],
    [3, 1, '序号'],
    [4, 1, '编号'],
    [5, 1, 'No'],
    [6, 1, '实际RPE'],
    [7, 1, '实际重量'],
    [8, 1, '请勿超重！'],
    [9, 1, '提示：慢放'],
    [10, 1, '专项栏位'],
  ];
  const parse = vi.fn().mockResolvedValue(reply([{ ...fields, source_cells: [[2, 1]] }]));
  expect(await read(parse, { ...three, cells, header_cells: [[10, 1, '专项栏位']] })).toMatchObject(
    [{ unreadable: [] }],
  );
});

it('preserves the source spelling and whitespace of notes when no segment needs removing', async () => {
  const note = '组数未写 · 暂停 2s';
  const cells: Cell[] = [
    [1, 1, '深蹲'],
    [1, 6, '组数未写'],
  ];
  const parse = vi.fn().mockResolvedValue(reply([{ ...fields, note, source_cells: [[1, 1]] }]));
  expect(await read(parse, { ...three, cells })).toMatchObject([
    { days: [{ exercises: [{ note }] }] },
  ]);
});

it('uses the cited name column for translated names', async () => {
  const cells: Cell[] = [
    [2, 1, '槓鈴深蹲'],
    [2, 2, '4×5'],
    [3, 1, '髋部激活'],
  ];
  const parse = vi.fn().mockResolvedValue(
    reply([
      {
        ...fields,
        name: '杠铃深蹲',
        sets: 4,
        source_cells: [
          [2, 1],
          [2, 2],
        ],
      },
    ]),
  );
  expect(await read(parse, { ...three, cells })).toMatchObject([
    {
      unreadable: [
        { reason: 'MISSING_SETS', source_cells: [[3, 1]], parsed: { name: '髋部激活' } },
      ],
    },
  ]);
});

it('bounds repeat expansion across unparsed lists in one reply', async () => {
  const text = '1'.repeat(30) + '*8000';
  const unparsed = [{ field: 'weight', text }];
  const model = vi.fn().mockResolvedValue(
    reply([
      { ...fields, sets: 8000, unparsed, source_cells: [[1, 1]] },
      { ...fields, sets: 8000, unparsed, source_cells: [[2, 1]] },
    ]),
  );
  const [week] = await read(model, {
    ...three,
    cells: [
      [1, 1, '深蹲'],
      [2, 1, '深蹲'],
    ],
  });
  if (!week || 'error' in week) throw new Error('missing exercises');
  const exercises = week.days[0]?.exercises;
  expect(exercises?.map((exercise) => exercise.weight_values.length)).toEqual([8000, 0]);
  expect(exercises?.[1]?.unparsed).toEqual(unparsed);
});

it.each([true, false])(
  'uses same-row evidence for a shared name column, day cited=%s',
  async (cited) => {
    const cells: Cell[] = [
      [1, 2, '周一'],
      [1, 5, '周二'],
      [2, 1, '动作'],
      [2, 2, '次数'],
      [2, 3, '重量'],
      [2, 4, 'RPE'],
      [2, 5, '次数'],
      [2, 6, '重量'],
      [2, 7, 'RPE'],
      [3, 1, '卧推'],
      [3, 2, '8'],
      [3, 3, '100'],
      [3, 4, '8'],
      [3, 5, '12'],
      [3, 6, '60'],
      [3, 7, '7'],
    ];
    const parse = vi.fn().mockResolvedValue(
      reply([
        {
          ...fields,
          name: '卧推',
          sets: 0,
          reps: '12',
          source_cells: cited
            ? [
                [3, 1],
                [3, 5],
              ]
            : [[3, 1]],
        },
      ]),
    );
    expect(await read(parse, { ...three, cells })).toMatchObject([
      {
        unreadable: [
          {
            reason: 'MISSING_SETS',
            parsed: {
              weight_values: cited ? ['60'] : [],
              intensity_kind: cited ? 'rpe' : null,
              intensity_values: cited ? ['7'] : [],
            },
          },
        ],
      },
    ]);
  },
);

it('keeps surviving note segments and separators verbatim', async () => {
  const parse = vi
    .fn()
    .mockResolvedValue(
      reply([{ ...fields, note: '节奏 310 · 暂停 2s；组数未写', source_cells: [[3, 1]] }]),
    );
  expect(await read(parse, { ...three, cells: [[3, 1, '深蹲']] })).toMatchObject([
    {
      days: [{ exercises: [{ note: '节奏 310 · 暂停 2s' }] }],
    },
  ]);
});
