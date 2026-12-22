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
