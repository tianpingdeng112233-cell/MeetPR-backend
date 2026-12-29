import { expect, it, vi } from 'vitest';
import type { Cell, PlanImportModel, WeekInput } from '../../src/services/plan-import/model';
import { parseWeeks } from '../../src/services/plan-import/parse-weeks';

function exercise(row: number, name: string) {
  return {
    name,
    sets: 1,
    reps: '5',
    intensity_kind: null,
    intensity_values: [],
    weight_values: [],
    note: '',
    family_guess: null,
    unparsed: [],
    flags: [],
    source_cells: [[row, 1]],
  };
}

async function read(
  cells: Cell[],
  modelDate: string,
  weekdays: (number | null)[],
  options: Partial<WeekInput> = {},
  labels: [number, number][] = [],
) {
  const model = {
    outline: () => Promise.reject(new Error('unexpected outline')),
    parseWeek: ({ cells: region }: WeekInput) =>
      Promise.resolve({
        index: 0,
        start_date: modelDate,
        days: region
          .filter((c) => ['深蹲', '卧推'].includes(c[2]))
          .map(([row, , name], i) => ({
            day_index: i + 1,
            weekday: weekdays[i] ?? null,
            rest: false,
            label_cell: labels[i] ?? ([row - 1, 1] as [number, number]),
            exercises: [exercise(row, name)],
          })),
      }),
  };
  return parseWeeks(
    model,
    [{ index: 0, cells, header_cells: [], detailed_failures: true, ...options }],
    undefined,
    { today: '2026-12-29' },
  );
}

// Full results recorded against df661ef. Only an eligible year correction may change them.
function day(
  day_index: number,
  row: number,
  label: string,
  name: string,
  weekday: number | null,
  flags = ['inferred'],
) {
  return {
    day_index,
    weekday,
    rest: false,
    label: { cell: [row, 1], text: label },
    exercises: [{ ...exercise(row + 1, name), flags }],
  };
}
function week(start_date: string | null, days: ReturnType<typeof day>[]) {
  return [{ index: 0, start_date, days, unreadable: [] }];
}

it('S1 keeps the HEAD ordinal retry beside a slash load', async () => {
  const cells: Cell[] = [
    [1, 1, 'Day1'],
    [2, 1, '深蹲'],
    [2, 2, '3/5'],
    [3, 1, 'Day2'],
    [4, 1, '卧推'],
  ];
  expect(await read(cells, '2026-03-02', [null], { only_days: [2] })).toEqual(
    week('2026-03-02', [day(2, 3, 'Day2', '卧推', null)]),
  );
});

it.each([
  '周一 2027-01-05',
  '2027-01-05 周一',
  '2026-01-05 周一',
  '2027/1/4',
  '2027.1.4',
  '2027年1月4日',
])('S2/2 keeps the HEAD response for %s', async (text) => {
  const model = text.startsWith('2026') ? '2026-01-05' : '2027-01-04';
  const weekday = text.includes('周一') ? 0 : null;
  expect(
    await read(
      [
        [1, 1, text],
        [2, 1, '深蹲'],
      ],
      model,
      [weekday],
    ),
  ).toEqual(week(model, [day(1, 1, text, '深蹲', weekday, weekday === null ? ['inferred'] : [])]));
});

it('6 keeps the HEAD second day after a numeric continuation row', async () => {
  const cells: Cell[] = [
    [1, 1, '2027-02-01'],
    [2, 1, '深蹲'],
    [2, 2, '1'],
    [2, 3, '5'],
    [2, 4, '5'],
    [3, 2, '1'],
    [3, 3, '5'],
    [3, 4, '2.5'],
    [4, 1, '2027-02-03'],
    [5, 1, '卧推'],
  ];
  expect(
    await read(cells, '2027-02-01', [null], { only_days: [2], start_date: '2027-02-01' }),
  ).toEqual(week('2027-02-01', [day(2, 4, '2027-02-03', '卧推', 2)]));
});

it('12 keeps HEAD day boundaries for independent date and weekday labels', async () => {
  const cells: Cell[] = [
    [1, 1, '1/20'],
    [2, 1, '深蹲'],
    [3, 1, '周一'],
    [4, 1, '卧推'],
  ];
  expect(await read(cells, '2026-01-19', [1, 0], { only_days: [2] })).toEqual([
    { index: 0, error: 'PARSE_FAILED', reason: 'DAYS_UNCLEAR' },
  ]);
  expect(await read(cells, '2027-01-18', [1, 0])).toEqual(
    week('2027-01-18', [day(1, 1, '1/20', '深蹲', 2), day(2, 3, '周一', '卧推', 0)]),
  );
});

it('12 changes only the date-labelled weekday when correcting the model year', async () => {
  const cells: Cell[] = [
    [1, 1, '1/20'],
    [2, 1, '深蹲'],
    [3, 1, '周一'],
    [4, 1, '卧推'],
  ];
  expect(await read(cells, '2026-01-19', [1, 0])).toEqual(
    week('2027-01-18', [day(1, 1, '1/20', '深蹲', 2), day(2, 3, '周一', '卧推', 0)]),
  );
});

it('keeps weekdays when a range moves the Monday within the same year', async () => {
  const result = await read(
    [
      [1, 1, '1/4–1/25'],
      [2, 1, '1/24'],
      [3, 1, '深蹲'],
    ],
    '2027-01-25',
    [2],
  );
  expect(result).toMatchObject([{ start_date: '2027-01-04', days: [{ weekday: 2 }] }]);
});

it.each(['Day1 1/20', '1/20 第1天', '27/1/20'])(
  'applies weekday conflicts after correcting %s',
  async (text) => {
    const cells: Cell[] = [
      [1, 1, text],
      [2, 1, '深蹲'],
      [3, 1, '周三'],
      [4, 1, '卧推'],
    ];
    expect(await read(cells, '2026-01-19', [1, 2])).toMatchObject([
      { start_date: '2027-01-18', days: [{ weekday: 2 }, { weekday: null, weekday_conflict: 1 }] },
    ]);
  },
);

it('uses the resolved week year for every eligible short-year label', async () => {
  const cells: Cell[] = [
    [1, 1, '27/1/4'],
    [2, 1, '深蹲'],
    [3, 1, '28/1/6'],
    [4, 1, '卧推'],
  ];
  expect(await read(cells, '2026-01-05', [3, 4])).toMatchObject([
    { start_date: '2027-01-04', days: [{ weekday: 0 }, { weekday: 2 }] },
  ]);
});

it('preserves the ordinal day beside a standalone decimal load on a retry', async () => {
  const cells: Cell[] = [
    [1, 1, 'Day1'],
    [2, 1, '深蹲'],
    [3, 1, '1.4'],
    [4, 1, '继续训练'],
    [5, 1, 'Day2'],
    [6, 1, '卧推'],
  ];
  expect(await read(cells, '2026-01-19', [null], { only_days: [2] })).toEqual(
    week('2026-01-19', [day(2, 5, 'Day2', '卧推', null)]),
  );
});

it('limits weekday correction to the stated Day and 第天 decorations', async () => {
  expect(
    await read(
      [
        [1, 1, 'D1 1/20'],
        [2, 1, '深蹲'],
      ],
      '2026-01-19',
      [1],
    ),
  ).toMatchObject([{ start_date: '2027-01-18', days: [{ weekday: 1 }] }]);
});

it('does not borrow a weekday across side-by-side date columns', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '动作'],
    [1, 3, '日期'],
    [1, 4, '动作'],
    [2, 1, '1/18'],
    [2, 2, '腿日'],
    [3, 2, '深蹲'],
    [3, 3, '1/20'],
    [3, 4, '卧推'],
  ];
  const result = await read(cells, '2026-01-19', [0, 1], {}, [
    [2, 2],
    [3, 3],
  ]);
  expect(result).toMatchObject([
    { start_date: '2027-01-18', days: [{ weekday: 0 }, { weekday: 2 }] },
  ]);
  expect(JSON.stringify(result)).not.toContain('weekday_conflict');
});

it('gives the model full dates for the days of a known week only', async () => {
  const parseWeek = vi.fn<PlanImportModel['parseWeek']>(() => Promise.reject(new Error('stop')));
  const cells: Cell[] = [
    [2, 1, '1/4'],
    [2, 2, '深蹲'],
    [2, 3, '3/5'],
    [3, 1, 'Day2 1 / 6'],
    [3, 2, '卧推'],
    [4, 1, '2/6'],
  ];
  const model = { outline: () => Promise.reject(new Error('unexpected')), parseWeek };
  const read = (options: Partial<WeekInput>) =>
    parseWeeks(model, [{ index: 0, cells, header_cells: [[1, 1, '日期']], ...options }]);
  await read({ start_date: '2027-01-04' });
  expect(parseWeek.mock.calls[0]?.[0].cells.map((c) => c[2])).toEqual([
    '2027-01-04',
    '深蹲',
    '3/5',
    'Day2 2027-01-06',
    '卧推',
    '2/6',
  ]);
  parseWeek.mockClear();
  await read({});
  expect(parseWeek.mock.calls[0]?.[0].cells).toEqual(cells);
});

it('keeps weekdays when one of two date columns also names the session', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '动作'],
    [1, 3, '日期'],
    [1, 4, '动作'],
    [2, 1, '1/4'],
    [2, 2, '深蹲'],
    [2, 3, '1/6 上肢'],
    [2, 4, '卧推'],
  ];
  const result = await read(cells, '2027-01-04', [0, 2], {}, [
    [2, 1],
    [2, 3],
  ]);
  expect(result).toMatchObject([{ days: [{ weekday: 0 }, { weekday: 2 }] }]);
});

it.each(['周日', '週日', '周 日', '日'])(
  'restores a written %s when only the weekday was wrong',
  async (text) => {
    const cells: Cell[] = [
      [1, 1, '1/18'],
      [2, 1, '深蹲'],
      [3, 1, text],
      [4, 1, '卧推'],
    ];
    const result = await read(cells, '2027-01-18', [6, 6]);
    expect(result).toMatchObject([{ days: [{ weekday: 0 }, { weekday: 6 }] }]);
    expect(JSON.stringify(result)).not.toContain('weekday_conflict');
  },
);

it.each([{}, { detailed_failures: false }])(
  'lets a written weekday column win over the date column %j',
  async (options) => {
    const cells: Cell[] = [
      [1, 1, '日期'],
      [1, 2, '星期'],
      [1, 3, '动作'],
      [2, 1, '1/6'],
      [2, 2, '周一'],
      [2, 3, '深蹲'],
    ];
    expect(await read(cells, '2027-01-04', [0], options, [[2, 2]])).toMatchObject([
      { days: [{ weekday: 0 }] },
    ]);
  },
);

it('does not lend a date to the session below it', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '动作'],
    [2, 1, '1/4'],
    [2, 2, '深蹲'],
    [3, 1, '1/6 上肢'],
    [3, 2, '卧推'],
  ];
  const labels: [number, number][] = [
    [2, 1],
    [3, 1],
  ];
  expect(await read(cells, '2027-01-04', [0, 2], {}, labels)).toMatchObject([
    { days: [{ weekday: 0 }, { weekday: 2 }] },
  ]);
});

it('does not lend a date across a new column heading', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [2, 1, '1/4'],
    [3, 1, '动作'],
    [4, 1, '深蹲'],
  ];
  expect(await read(cells, '2027-01-04', [2])).toMatchObject([{ days: [{ weekday: 2 }] }]);
});

it('keeps a weekday written with the session name', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '星期'],
    [1, 3, '动作'],
    [2, 1, '1/6'],
    [2, 2, '周一（腿日）'],
    [2, 3, '深蹲'],
  ];
  const options = { detailed_failures: false };
  expect(await read(cells, '2027-01-04', [0], options)).toMatchObject([{ days: [{ weekday: 0 }] }]);
});

it('keeps loads that follow a date label or a heading in an earlier week', async () => {
  for (const title of ['46048', '']) {
    const header_cells: Cell[] = [
      [1, 1, '训练计划'],
      [1, 2, '日期'],
      ...(title ? [[1, 3, title] satisfies Cell] : []),
    ];
    const first: Cell[] = [
      [2, 1, 'W1'],
      [3, 1, '动作'],
      [3, 2, '重量'],
      [4, 1, '侧平举'],
      [4, 2, '2'],
    ];
    const second: Cell[] = [
      [5, 1, 'W2'],
      [6, 1, '侧平举'],
      [6, 2, '2.5'],
    ];
    const seen: Cell[][] = [];
    const model = {
      outline: () => Promise.reject(new Error('unexpected')),
      parseWeek: ({ index, cells }: WeekInput) => {
        seen.push(cells);
        const start_date = title ? ['2026-01-26', '2026-02-02'][index] : null;
        return Promise.resolve({ index, start_date: start_date ?? null, days: [] });
      },
    };
    const result = await parseWeeks(
      model,
      [first, second].map((cells, index) => ({
        index,
        cells,
        header_cells,
        ...(title ? { start_date: index ? '2026-02-02' : '2026-01-26' } : {}),
      })),
    );
    expect(seen).toEqual([first, second]);
    expect(result).toMatchObject([
      { start_date: title ? '2026-01-26' : null },
      { start_date: title ? '2026-02-02' : null },
    ]);
  }
});

it.each([
  '周三',
  '週三',
  '周 三',
  '三',
  'Day1 周三（腿日）',
  '（三）',
  '礼拜三',
  '禮拜三',
  'Weds',
  'WED (Lower)',
])('never replaces the weekday %s written beside the exercise', async (text) => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '训练日'],
    [1, 3, '动作'],
    [2, 1, '1/4'],
    [2, 2, '第1周'],
    [3, 2, text],
    [3, 1, '深蹲'],
  ];
  const options = { detailed_failures: false, start_date: '2027-01-04' };
  expect(await read(cells, '2027-01-04', [2], options, [[3, 2]])).toMatchObject([
    { days: [{ weekday: 2 }] },
  ]);
});

it.each(['周末', '机动', '待定'])(
  'leaves a flexible %s day open under a weekly date',
  async (text) => {
    const cells: Cell[] = [
      [1, 1, '日期'],
      [1, 2, '训练日'],
      [2, 1, '1/4'],
      [2, 2, '第1周'],
      [3, 2, 'DAY1 周三'],
      [4, 1, '深蹲'],
      [5, 2, `DAY2 ${text}`],
      [6, 1, '卧推'],
    ];
    const labels: [number, number][] = [
      [3, 2],
      [5, 2],
    ];
    const result = await read(cells, '2027-01-04', [2, null], { start_date: '2027-01-04' }, labels);
    expect(result).toMatchObject([{ days: [{ weekday: 2 }, { weekday: null }] }]);
    expect(JSON.stringify(result)).not.toContain('weekday_conflict');
  },
);

it('does not read a 2020 tempo as the year of the plan', async () => {
  const cells: Cell[] = [
    [2, 1, '1/4'],
    [3, 1, '深蹲'],
    [3, 2, '2020'],
  ];
  const options = { header_cells: [[1, 2, '节奏']] satisfies Cell[] };
  expect(await read(cells, '2027-01-04', [0], options)).toMatchObject([
    { start_date: '2027-01-04', days: [{ weekday: 0 }] },
  ]);
});

it('keeps a traditional weekday label above the dated exercise row', async () => {
  const cells: Cell[] = [
    [1, 1, '日期'],
    [1, 2, '星期'],
    [2, 2, '週二'],
    [3, 1, '1/4'],
    [3, 2, '深蹲'],
    [4, 2, '週四'],
    [5, 2, '卧推'],
  ];
  const labels: [number, number][] = [
    [2, 2],
    [4, 2],
  ];
  expect(await read(cells, '2027-01-04', [1, 3], {}, labels)).toMatchObject([
    { days: [{ weekday: 1 }, { weekday: 3 }] },
  ]);
});

it('keeps a weekday bracketed beside its date', async () => {
  const cells: Cell[] = [
    [1, 1, '1/4（三）'],
    [2, 1, '深蹲'],
    [3, 1, '1/6（五）'],
    [4, 1, '卧推'],
  ];
  const options = { header_cells: [[0, 1, '日期']] satisfies Cell[], start_date: '2027-01-04' };
  expect(await read(cells, '2027-01-04', [2, 4], options)).toMatchObject([
    { days: [{ weekday: 2 }, { weekday: 4 }] },
  ]);
});
