import { describe, expect, it } from 'vitest';
import {
  dateContext,
  datedCells,
  writtenDates,
} from '../../src/services/plan-import/date-headings';
import {
  importToday,
  resolveYears,
  type CalendarWeek,
} from '../../src/services/plan-import/resolve-years';

const today = '2026-12-29';
function dates(weeks: CalendarWeek[], clock = today) {
  const corrections = resolveYears(weeks, clock);
  return weeks.map((w, i) => corrections.get(i) ?? w.start_date);
}
function week(text: string, start_date = '2026-01-05'): CalendarWeek {
  return { cells: [[1, 1, text]], start_date };
}

describe('source calendar', () => {
  it.each([
    ['2027/1/4', '2026-01-05'],
    ['2027.1.4', '2026-01-05'],
    ['2027年1月4日', '2026-01-05'],
    ['27/1/4', '2027-01-04'],
    ['27年1月4日', '2027-01-04'],
    ['27.1.4', '2027-01-04'],
    ['33/1/4', '2026-01-05'],
    ['1/4/27', '2026-01-05'],
    ['1-4', '2026-01-05'],
    ['1/31', '2026-01-05'],
    ['1.4', '2026-01-05'],
    ['第1周 1.4', '2027-01-04'],
    ['深蹲 1.4', '2026-01-05'],
    ['深蹲 2027/1/4', '2026-01-05'],
    ['1/4 + 1/5', '2026-01-05'],
    ['1月4日', '2027-01-04'],
    ['W1（1/4 至 1/10）', '2027-01-04'],
  ])('%s resolves to %s', (text, expected) => {
    expect(dates([week(text)])).toEqual([expected]);
  });
  it.each(['3/2', '27/3/2'])(
    '4 matches seven days across February in the model year for %s',
    (text) => {
      expect(dates([week(text, '2026-02-23')])).toEqual(['2027-03-01']);
    },
  );
  it('5 reads a short year first when its month and day match the week', () => {
    expect(dates([week('31/4/27', '2026-04-27')])).toEqual(['2031-04-21']);
    expect(dates([week('27/2/26', '2024-02-26')])).toEqual(['2027-02-22']);
    expect(dates([week('27.1.25', '2026-01-26')])).toEqual(['2027-01-25']);
    expect(dates([week('25/1/27', '2027-01-25')])).toEqual(['2025-01-27']);
  });
  it('3 anchors the start of a December range to its written January end', () => {
    expect(dates([week('12/28–2021/1/3', '2026-12-28'), week('1/4')])).toEqual([
      '2020-12-28',
      '2021-01-04',
    ]);
  });
  it.each(['2/29', '2/30', '27/2/29', '02/26/27', '3/25'])(
    '9 excludes an unresolved %s from the sequence',
    (text) => {
      expect(dates([week(text, '2026-02-23'), week('7/6', '2026-07-06')])).toEqual([
        '2026-02-23',
        '2026-07-06',
      ]);
    },
  );
  it('keeps February 29 only when the chosen year has it', () => {
    const leap = week('2/29', '2024-02-26');
    expect(dates([{ ...leap, hint: '2028-02-28' }])).toEqual(['2028-02-28']);
    expect(dates([{ ...leap, hint: '2027-02-22' }])).toEqual(['2024-02-26']);
  });
  it.each(['1.4', '1/4'])('does not read a prescription or numeric continuation as %s', (text) => {
    for (const sibling of ['深蹲', '5']) {
      expect(
        dates([
          {
            ...week(text),
            cells: [
              [1, 1, sibling],
              [1, 2, text],
            ],
          },
        ]),
      ).toEqual(['2026-01-05']);
    }
    expect(
      dates([
        {
          ...week(text),
          cells: [
            [1, 1, '周二'],
            [1, 2, text],
          ],
        },
      ]),
    ).toEqual([text === '1/4' ? '2027-01-04' : '2026-01-05']);
  });
  it('preserves unmatched and four-digit weeks even in an active workbook', () => {
    expect(
      dates([
        week('2028-01-03', '2028-01-03'),
        week('1/10', '2026-01-12'),
        week('Week 3', '2026-01-19'),
        week('9/2', '2026-01-26'),
      ]),
    ).toEqual(['2028-01-03', '2028-01-10', '2028-01-17', '2026-01-26']);
    expect(dates([{ ...week('Week 2'), hint: '2028-01-10' }])).toEqual(['2026-01-05']);
  });
  it('preserves the model date when the candidate Monday is exactly one week away', () => {
    expect(dates([{ ...week('1/4'), hint: '2026-01-05' }])).toEqual(['2026-01-05']);
  });
  it('covers the unique title year and picks the closer December–January span', () => {
    const header_cells: CalendarWeek['cells'] = [[1, 1, '开始 2030-12-30']];
    expect(
      dates([
        { ...week('12/30', '2026-12-28'), header_cells },
        { ...week('1/6'), header_cells },
      ]),
    ).toEqual(['2029-12-24', '2029-12-31']);
  });
  it('prefers the later sequence when two are equally close', () => {
    expect(dates([week('1/1', '2024-01-01')], '2024-07-05')).toEqual(['2024-12-30']);
  });
  it('uses the supplied clock at Shanghai midnight', () => {
    expect(importToday(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
  });
});

it('accepts weekday annotations on both ends of a range', () => {
  expect(dates([week('1/4（周一）–1/10（周日）')])).toEqual(['2027-01-04']);
});

it('excludes a fixed week with an impossible inferred range end before walking from anchors', () => {
  expect(
    dates([{ ...week('2/28–2/29', '2024-02-26'), hint: '2031-02-24' }, week('3/7', '2026-03-02')]),
  ).toEqual(['2024-02-26', '2027-03-01']);
});

it('checks a separate February 29 heading before using a fixed week', () => {
  expect(
    dates([
      {
        ...week('2/28', '2024-02-26'),
        cells: [
          [1, 1, '2/28'],
          [2, 1, '2/29'],
        ],
        hint: '2031-02-24',
      },
      week('3/7', '2026-03-02'),
    ]),
  ).toEqual(['2024-02-26', '2027-03-01']);
});
it('rejects mixed separators', () => {
  expect(dates([week('27/1.4')])).toEqual(['2026-01-05']);
});

it('excludes a model-inferred week when connecting distant month-days', () => {
  expect(
    dates([week('2026-01-05', '2026-01-05'), week('W2', '2025-05-05'), week('9/7', '2025-09-08')]),
  ).toEqual(['2026-01-05', '2025-05-05', '2025-09-08']);
});

it('does not carry a same-year Monday shift to a model-only week', () => {
  expect(dates([week('1/4–1/25', '2027-01-25'), week('W2', '2027-02-01')])).toEqual([
    '2027-01-04',
    '2027-02-01',
  ]);
});

it('uses the nearest written week and only propagates whole weeks within 183 days', () => {
  expect(
    dates([
      week('W0', '2025-12-29'),
      week('1/4'),
      week('3-5', '2026-01-12'),
      week('W3', '2026-01-19'),
      week('1/25', '2027-01-25'),
    ]),
  ).toEqual(['2026-12-28', '2027-01-04', '2027-01-11', '2026-01-19', '2027-01-25']);
  expect(dates([week('1/4'), week('W2', '2026-01-13'), week('W28', '2026-07-13')])).toEqual([
    '2027-01-04',
    '2026-01-13',
    '2026-07-13',
  ]);
});

it.each([
  ['82.5', '2027-01-18'],
  ['82.5 - 85.5', '2027-01-18'],
  ['2/30', '2026-01-19'],
  ['2月30日', '2026-01-19'],
])('distinguishes a lone %s from a valid date heading', (text, expected) => {
  expect(
    dates([
      {
        start_date: '2026-01-19',
        cells: [
          [1, 1, '1/18'],
          [2, 1, text],
        ],
      },
    ]),
  ).toEqual([expected]);
});

describe('weeks the model left undated', () => {
  function undated(...cells: CalendarWeek['cells']): CalendarWeek {
    return { cells, start_date: null };
  }
  it('reads a labelled heading and leaves truly undated weeks alone', () => {
    expect(dates([undated([1, 1, '第1周'], [1, 2, '1/4']), undated([9, 1, '第2周'])])).toEqual([
      '2027-01-04',
      null,
    ]);
    expect(dates([undated([1, 1, '1月4日'])])).toEqual(['2027-01-04']);
  });
  it('accepts a bare heading only when a neighbouring week agrees', () => {
    const last = undated([20, 1, '1/4'], [21, 1, '深蹲']);
    expect(dates([week('12/28', '2025-12-29'), last])).toEqual(['2026-12-28', '2027-01-04']);
    expect(dates([week('9/7', '2026-09-07'), last])).toEqual(['2026-09-07', null]);
    expect(dates([last])).toEqual([null]);
  });
  it('never adds a date next to a four-digit one', () => {
    expect(dates([undated([1, 1, '第1周'], [1, 2, '2027-01-04'], [2, 1, '1/4'])])).toEqual([null]);
  });
});

it('keeps a Monday to Sunday year sheet in the year that just ended', () => {
  const year = Array.from({ length: 51 }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, 5 + 7 * i));
    return week(
      `${String(day.getUTCMonth() + 1)}/${String(day.getUTCDate())}`,
      day.toISOString().slice(0, 10),
    );
  });
  expect(dates(year)).toEqual(year.map((w) => w.start_date));
});

describe('date columns', () => {
  const start = '2026-02-02';
  function sheet(...cells: CalendarWeek['cells']): CalendarWeek {
    return { cells, start_date: start };
  }
  it('ends at the next column heading', () => {
    const weight = sheet(
      [1, 2, '日期'],
      [2, 1, '动作'],
      [2, 2, '重量'],
      [3, 1, '侧平举'],
      [3, 2, '2.5'],
    );
    expect(dates([weight])).toEqual([start]);
  });
  it('does not treat training time as a date', () => {
    const time = sheet([1, 1, '动作'], [1, 2, '时间'], [2, 1, '跑步'], [2, 2, '2.5']);
    expect(dates([time])).toEqual([start]);
  });
  it('finds its heading inside the week region', () => {
    const inside = sheet([1, 1, '日期'], [1, 2, '动作'], [2, 1, '2/1'], [2, 2, '深蹲']);
    expect(dates([inside])).toEqual(['2027-02-01']);
  });
  it('ignores a bracketed weight unit', () => {
    expect(dates([sheet([3, 1, '侧平举'], [4, 2, '2.5（kg）'])])).toEqual([start]);
  });
});

describe('prescriptions that look like dates', () => {
  it.each([
    ['目标RPE', '7.5', '8.5'],
    ['组/次', '3/5', '4/5'],
  ])('leaves an undated sheet with %s alone', (title, first, second) => {
    const header_cells: CalendarWeek['cells'] = [
      [1, 1, '周次'],
      [1, 2, title],
    ];
    const weeks = [first, second].map((load, i) => ({
      header_cells,
      start_date: null,
      cells: [
        [2 + 3 * i, 1, `W${String(i + 1)}`],
        [2 + 3 * i, 2, load],
        [3 + 3 * i, 1, 'Day1'],
        [4 + 3 * i, 1, '深蹲'],
      ] satisfies CalendarWeek['cells'],
    }));
    expect(dates(weeks)).toEqual([null, null]);
  });
  it('keeps an Excel week beside a continued load', () => {
    const loads = {
      start_date: '2026-02-02',
      header_cells: [
        [1, 1, '计划开始'],
        [1, 2, '46055'],
        [2, 1, '动作'],
        [2, 2, '重量'],
      ] satisfies CalendarWeek['cells'],
      cells: [
        [3, 1, '侧平举'],
        [3, 2, '2'],
        [4, 2, '2.5'],
      ] satisfies CalendarWeek['cells'],
    };
    expect(dates([loads])).toEqual(['2026-02-02']);
  });
});

it.each(['同上', '—'])('keeps reading a date column past %s', (text) => {
  const header_cells: CalendarWeek['cells'] = [[1, 1, '日期']];
  expect(
    dates([
      {
        header_cells,
        start_date: '2026-12-28',
        cells: [
          [2, 1, '12/28'],
          [2, 2, '深蹲'],
          [3, 1, text],
          [3, 2, '硬拉'],
        ],
      },
      {
        header_cells,
        start_date: '2026-01-05',
        cells: [
          [4, 1, '1/4'],
          [4, 2, '卧推'],
        ],
      },
    ]),
  ).toEqual(['2026-12-28', '2027-01-04']);
});

describe('one undated week among dated ones', () => {
  function sequence(...weeks: [string, string | null][]) {
    return dates(weeks.map(([text, start_date]) => ({ cells: [[1, 1, text]], start_date })));
  }
  it.each<[string, [string, string | null][], (string | null)[]]>([
    [
      'forward',
      [
        ['12/21', '2026-12-21'],
        ['12/28', null],
        ['1/4', '2027-01-04'],
      ],
      ['2026-12-21', '2026-12-28', '2027-01-04'],
    ],
    [
      'reverse',
      [
        ['1/11', '2027-01-11'],
        ['1/4', null],
        ['12/28', '2026-12-28'],
      ],
      ['2027-01-11', '2027-01-04', '2026-12-28'],
    ],
    [
      'after a full year',
      [
        ['2026-12-28', '2026-12-28'],
        ['1/4', null],
      ],
      ['2026-12-28', '2027-01-04'],
    ],
    [
      'with its own short year',
      [
        ['12/29', '2025-12-29'],
        ['26.1.5', null],
      ],
      ['2025-12-29', '2026-01-05'],
    ],
    [
      'on an impossible leap day',
      [
        ['2/22', '2026-02-23'],
        ['2/29', null],
      ],
      ['2027-02-22', null],
    ],
  ])('%s', (_, weeks, expected) => {
    expect(sequence(...weeks)).toEqual(expected);
  });
  it('counts toward the year in the sheet name', () => {
    const named = (text: string, start_date: string | null): CalendarWeek => ({
      cells: [[1, 1, text]],
      start_date,
      sheet: '2027 冬训',
    });
    expect(dates([named('12/28', '2026-12-28'), named('1/4', null)])).toEqual([
      '2026-12-28',
      '2027-01-04',
    ]);
  });
});

describe('a sheet whose full date already agrees with the model', () => {
  it.each<[string, string, CalendarWeek['cells']]>([
    [
      'sets by reps',
      '2026-03-02',
      [
        [1, 1, '计划开始'],
        [1, 2, '46083'],
        [2, 1, '周次'],
        [2, 2, '组/次'],
        [3, 1, 'W1'],
        [3, 2, '3/5'],
      ],
    ],
    [
      'a kg column',
      '2026-02-02',
      [
        [1, 1, '训练计划'],
        [1, 2, '日期'],
        [1, 3, '46055'],
        [2, 1, '动作'],
        [2, 2, 'kg'],
        [3, 1, '侧平举'],
        [3, 2, '2.5'],
      ],
    ],
    [
      'an RPE range',
      '2026-08-10',
      [
        [1, 1, '计划开始'],
        [1, 2, '2026-08-10'],
        [2, 1, '周次'],
        [2, 2, '目标RPE'],
        [3, 1, 'W1'],
        [3, 2, '7.5–8.5'],
      ],
    ],
    [
      'a load per side',
      '2026-02-02',
      [
        [1, 1, '计划开始'],
        [1, 2, '46055'],
        [2, 1, '动作'],
        [3, 1, '侧平举'],
        [4, 2, '2.5（每侧）'],
      ],
    ],
  ])('keeps %s', (_, start_date, cells) => {
    expect(
      dates([
        {
          start_date,
          cells,
          fullDates: writtenDates(cells),
          context: dateContext(cells, today, cells),
        },
      ]),
    ).toEqual([start_date]);
    expect(datedCells(cells, [], start_date)).toEqual(cells);
  });
  it('does not let a far-off full date vouch for a guessed year', () => {
    const cells: CalendarWeek['cells'] = [[1, 1, 'WEEK 2 (1/11-1/17)']];
    expect(
      dates([
        { start_date: '2026-01-12', cells, fullDates: [{ date: '2027-01-04', race: false }] },
      ]),
    ).toEqual(['2027-01-11']);
  });
});

it('lets the last six days reach the year in the sheet name', () => {
  const named = (text: string, start_date: string): CalendarWeek => ({
    cells: [[1, 1, text]],
    start_date,
    sheet: '2027 冬训',
  });
  expect(dates([named('W1 12/28–1/3', '2026-12-28'), named('W2', '2027-01-04')])).toEqual([
    '2026-12-28',
    '2027-01-04',
  ]);
});

it('checks the neighbours on both sides of an undated week', () => {
  expect(
    dates([
      week('12/7', '2026-12-07'),
      { cells: [[1, 1, '12/28']], start_date: null },
      week('1/4', '2027-01-04'),
    ]),
  ).toEqual(['2026-12-07', '2026-12-28', '2027-01-04']);
});

it('lets a race date vouch for the weeks before it, written or not', () => {
  const weeks = [
    week('W1 12/7–12/13', '2026-12-07'),
    week('W2', '2026-12-14'),
    week('W3', '2026-12-21'),
    week('W4', '2026-12-28'),
  ].map((w) => ({ ...w, fullDates: [{ date: '2027-01-03', race: true }] }));
  expect(dates(weeks)).toEqual(weeks.map((w) => w.start_date));
});

it('does not take a continued set for the next week', () => {
  const header_cells: CalendarWeek['cells'] = [
    [1, 1, '动作'],
    [1, 2, '组/次'],
  ];
  const next: CalendarWeek['cells'] = [
    [5, 1, 'W2'],
    [6, 1, '深蹲'],
    [6, 2, '1/3'],
    [7, 2, '3/5'],
  ];
  expect(
    dates([
      { header_cells, start_date: '2026-03-02', cells: [[2, 1, '2026-03-02']] },
      { header_cells, start_date: null, cells: next },
    ]),
  ).toEqual(['2026-03-02', null]);
});

it('reads a start date written after a colon and tells a race date apart', () => {
  const written = (text: string) => writtenDates([[1, 1, text]]);
  expect(written('开始日期：2026-03-09')).toEqual([{ date: '2026-03-09', race: false }]);
  expect(written('比赛：2026年3月9日')).toEqual([{ date: '2026-03-09', race: true }]);
  expect(written('2026-13-09')).toEqual([]);
});

it('ends a date column at a weekly progress heading', () => {
  const cells: CalendarWeek['cells'] = [
    [1, 1, '日期'],
    [2, 1, '周次'],
    [2, 2, '动作'],
    [3, 1, '1/5'],
    [3, 2, '深蹲'],
  ];
  expect(dates([{ start_date: null, cells }])).toEqual([null]);
});

describe('several plans in one workbook', () => {
  const spring = ['2026-04-06', '2026-04-13'].map((d) => ({
    ...week(d, d),
    sheet: '春训',
    block: 0,
    fullDates: [{ date: d, race: false }],
  }));
  const winter = (guess: string[]) =>
    ['W1 1/4', 'W2 1/11'].map((text, i) => ({
      ...week(text, guess[i] ?? ''),
      sheet: '2027 冬训',
      block: 1,
    }));
  it.each([[['2027-01-04', '2027-01-11']], [['2026-01-05', '2026-01-12']]])(
    'keeps the winter sheet in its titled year when the model says %j',
    (guess) => {
      expect(dates([...spring, ...winter(guess)])).toEqual([
        '2026-04-06',
        '2026-04-13',
        '2027-01-04',
        '2027-01-11',
      ]);
    },
  );
});

it.each([12, 16, 20])('keeps all %i weeks before a race', (count) => {
  const race = Date.UTC(2027, 2, 7);
  const weeks = Array.from({ length: count }, (_, i) => {
    const start = new Date(race - 6 * 86_400_000 - (count - 1 - i) * 7 * 86_400_000);
    const text = `W${String(i + 1)}${i ? '' : ` ${String(start.getUTCMonth() + 1)}/${String(start.getUTCDate())}`}`;
    return {
      ...week(text, start.toISOString().slice(0, 10)),
      header_cells: [[1, 2, '2027-03-07']] satisfies CalendarWeek['cells'],
      fullDates: [{ date: '2027-03-07', race: true }],
    };
  });
  expect(dates(weeks)).toEqual(weeks.map((w) => w.start_date));
});

it('reads a race date under its column heading', () => {
  const cells: CalendarWeek['cells'] = [
    [1, 1, '项目'],
    [1, 2, '比赛日期'],
    [2, 1, '力量举'],
    [2, 2, '2027-01-31'],
  ];
  expect(writtenDates(cells)).toEqual([{ date: '2027-01-31', race: true }]);
});

it('keeps a sheet titled with two years apart from an older plan', () => {
  const spring = {
    ...week('2026-04-06', '2026-04-06'),
    sheet: '春训',
    block: 0,
    fullDates: [{ date: '2026-04-06', race: false }],
  };
  const winter = [
    ['W1 12/28–1/3', '2026-12-28'],
    ['W2 1/4–1/10', '2027-01-04'],
  ].map(([text = '', start]) => ({ ...week(text, start), sheet: '2026-2027 冬训', block: 1 }));
  expect(dates([spring, ...winter])).toEqual(['2026-04-06', '2026-12-28', '2027-01-04']);
});

it.each(['下數', '次', '次數'])('does not read reps under %s as a date', (title) => {
  const reps: CalendarWeek['cells'] = [
    [5, 1, '深蹲'],
    [5, 2, '周一'],
    [5, 3, '8/8'],
    [6, 2, '周三'],
    [6, 3, '8/6'],
  ];
  expect(
    dates([
      week('2026-08-03', '2026-08-03'),
      { start_date: null, cells: [[1, 3, title], ...reps] },
    ]),
  ).toEqual(['2026-08-03', null]);
});

it.each(['W', 'Week ', 'Day'])('reads %s11/12 as progress, not a date', (prefix) => {
  const weeks = Array.from({ length: 12 }, (_, i) => ({
    start_date: null,
    cells: [
      [3 * i + 1, 1, `${prefix}${String(i + 1)}${prefix === 'W' ? '/' : ' / '}12`],
      [3 * i + 2, 1, '深蹲'],
    ] satisfies CalendarWeek['cells'],
  }));
  expect(dates(weeks)).toEqual(weeks.map(() => null));
  expect(dates([week(`${prefix}11 1/4`)])).toEqual(['2027-01-04']);
});

it.each(['比賽日期', 'Race Date', '比赛日'])('knows %s', (title) => {
  expect(
    writtenDates([
      [1, 1, title],
      [1, 2, '2027-01-31'],
    ]),
  ).toEqual([{ date: '2027-01-31', race: true }]);
});

describe('sheets of one workbook', () => {
  function block(index: number, sheet: string, guesses: [string, string][], full = false) {
    const fullDates = full ? guesses.map(([, date]) => ({ date, race: false })) : [];
    return guesses.map(([text, start]) => ({
      ...week(text, start),
      block: index,
      sheet,
      fullDates,
    }));
  }
  const spring = block(
    0,
    '春训',
    [
      ['2026-04-06', '2026-04-06'],
      ['2026-04-13', '2026-04-13'],
    ],
    true,
  );
  it.each([[['2026-12-28', '2027-01-04']], [['2025-12-29', '2026-01-05']]])(
    'keeps an untitled winter plan away from the spring one when the model says %j',
    (guess) => {
      const [first = '', second = ''] = guess;
      const winter = block(1, '冬训', [
        ['W1 12/28–1/3', first],
        ['W2 1/4–1/10', second],
      ]);
      const expected = ['2026-12-28', '2027-01-04'];
      expect(dates([...spring, ...winter])).toEqual([
        ...spring.map((w) => w.start_date),
        ...expected,
      ]);
      const reversed = [...winter, ...spring].map((w) => ({ ...w, block: 1 - w.block }));
      expect(dates(reversed)).toEqual([...expected, ...spring.map((w) => w.start_date)]);
    },
  );
  it('does not mistake last winter for this one', () => {
    const last = block(
      0,
      '基础期',
      [
        ['2025-12-29', '2025-12-29'],
        ['2026-01-05', '2026-01-05'],
        ['2026-02-16', '2026-02-16'],
      ],
      true,
    );
    const winter = block(1, '冬训', [
      ['W1 12/28(周一)–1/3(周日)', '2026-12-28'],
      ['W2 1/4(周一)–1/10(周日)', '2027-01-04'],
    ]);
    expect(dates([...last, ...winter])).toEqual([...last, ...winter].map((w) => w.start_date));
    const reversed = [...winter, ...last].map((w) => ({ ...w, block: 1 - w.block }));
    expect(dates(reversed)).toEqual(reversed.map((w) => w.start_date));
  });
  it('still tells the winters apart when one week was not read', () => {
    const last = block(
      0,
      '基础期',
      [
        ['2025-12-29', '2025-12-29'],
        ['2026-01-19', '2026-01-19'],
      ],
      true,
    );
    const winter = block(1, '冬训', [
      ['W1 12/28(周一)–1/3(周日)', '2026-12-28'],
      ['W2 1/4(周一)–1/10(周日)', '2027-01-04'],
      ['W3 1/11(周一)–1/17(周日)', ''],
    ]).map((w) => ({ ...w, start_date: w.start_date === '' ? null : w.start_date }));
    expect(dates([...last, ...winter])).toEqual([
      '2025-12-29',
      '2026-01-19',
      '2026-12-28',
      '2027-01-04',
      '2027-01-11',
    ]);
  });
  it('dates an untitled month alike in every order of the sheets', () => {
    const named = {
      new: ['2027年1月', ['1/4(周一)', '2027-01-04'], ['1/25(周一)', '2027-01-25']],
      old: ['2026年1月', ['1/5(周一)', '2026-01-05'], ['1/26(周一)', '2026-01-26']],
      feb: ['2月', ['2/2(周一)', '2026-02-02'], ['2/23(周一)', '2026-02-23']],
      mar: ['3月', ['3/2(周一)', '2026-03-02'], ['3/30(周一)', '2026-03-30']],
    } as const;
    const orders = (names: (keyof typeof named)[]): (keyof typeof named)[][] =>
      names.length
        ? names.flatMap((n) => orders(names.filter((m) => m !== n)).map((rest) => [n, ...rest]))
        : [[]];
    for (const order of orders(['new', 'old', 'feb', 'mar'])) {
      const sheets = order.flatMap((name, index) => {
        const [title, first, second] = named[name];
        return block(index, title, [[...first], [...second]]);
      });
      expect([order, dates(sheets)]).toEqual([order, sheets.map((w) => w.start_date)]);
    }
  });
  it('goes by most weeks of a sheet when the model guessed one wrong', () => {
    const last = block(
      0,
      '基础期',
      [
        ['2025-12-29', '2025-12-29'],
        ['2026-01-19', '2026-01-19'],
      ],
      true,
    );
    const winter = block(1, '冬训', [
      ['W1 12/28(周一)–1/3(周日)', '2026-12-28'],
      ['W2 1/4(周一)–1/10(周日)', '2027-01-04'],
      ['W3 1/11(周一)–1/17(周日)', '2027-01-11'],
      ['W4 1/18(周一)–1/24(周日)', '2026-01-19'],
    ]);
    const expected = ['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18'];
    expect(dates([...last, ...winter])).toEqual(['2025-12-29', '2026-01-19', ...expected]);
  });
  it('counts the weeks after a single written date', () => {
    const starts = Array.from({ length: 8 }, (_, i) =>
      new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10),
    );
    const base = block(
      0,
      '基础期',
      starts.map((d, i): [string, string] => [`第${String(i + 1)}周${i ? '' : ' 1/5'}`, d]),
    );
    const build = block(1, '强化期', [['2026-03-02', '2026-03-02']], true);
    for (const sheets of [
      [...base, ...build],
      [...build, ...base],
    ])
      expect(dates(sheets)).toEqual(sheets.map((w) => w.start_date));
  });
  it('does not lend the year of a sheet nobody could date', () => {
    const old = block(0, '2026 春训', [['第1周', '']]).map((w) => ({ ...w, start_date: null }));
    const winter = block(1, '冬训', [
      ['1/4(周一)–1/10(周日)', '2027-01-04'],
      ['1/11(周一)–1/17(周日)', '2027-01-11'],
    ]);
    expect(dates([...old, ...winter])).toEqual([null, '2027-01-04', '2027-01-11']);
  });
  it.each([
    ['26.4.6', '26.4.13'],
    ['4/6–26/4/12', '4/13–26/4/19'],
  ])('counts a short year as a dated plan: %s', (one, two) => {
    const old = block(0, '春训', [
      [one, '2026-04-06'],
      [two, '2026-04-13'],
    ]);
    const winter = block(1, '冬训', [
      ['W1 12/28–1/3', '2026-12-28'],
      ['W2 1/4–1/10', '2027-01-04'],
    ]);
    expect(dates([...old, ...winter])).toEqual([...old, ...winter].map((w) => w.start_date));
  });
  it('carries a title year through monthly sheets', () => {
    const months = [
      ...block(0, '1月', [
        ['第1周 1/5', '2026-01-05'],
        ['第4周 1/26', '2026-01-26'],
      ]).map((w) => ({
        ...w,
        header_cells: [[1, 1, '2026年第一季度训练计划']] satisfies CalendarWeek['cells'],
      })),
      ...block(1, '2月', [
        ['第5周 2/2', '2026-02-02'],
        ['第8周 2/23', '2026-02-23'],
      ]),
      ...block(2, '3月', [
        ['第9周 3/2', '2026-03-02'],
        ['第13周 3/30', '2026-03-30'],
      ]),
    ];
    expect(dates(months)).toEqual(months.map((w) => w.start_date));
    for (const order of [
      [2, 1, 0],
      [0, 2, 1],
    ]) {
      const sheets = order.flatMap((b, block) =>
        months.filter((w) => w.block === b).map((w) => ({ ...w, block })),
      );
      expect(dates(sheets)).toEqual(sheets.map((w) => w.start_date));
    }
  });
  it('runs undated autumn and winter sheets across New Year', () => {
    const seasons = [
      ...block(0, '秋训', [
        ['9/7', '2026-09-07'],
        ['9/14', '2026-09-14'],
      ]),
      ...block(1, '冬训', [
        ['1/4', '2026-01-05'],
        ['1/11', '2026-01-12'],
      ]),
    ];
    expect(dates(seasons)).toEqual(['2026-09-07', '2026-09-14', '2027-01-04', '2027-01-11']);
  });
});

it('reads the year of an Excel start date', () => {
  const header_cells: CalendarWeek['cells'] = [
    [1, 1, '计划开始'],
    [1, 2, '46027'],
  ];
  const weeks = ['W1 1/5', 'W2 1/12'].map((text) => ({
    cells: [[3, 1, text]] satisfies CalendarWeek['cells'],
    start_date: null,
    header_cells,
  }));
  expect(dates(weeks)).toEqual(['2026-01-05', '2026-01-12']);
});

it.each(['周一', 'Day1', 'D1', '第1天'])('leaves progress under 周次 alone beside %s', (label) => {
  const header_cells: CalendarWeek['cells'] = [
    [1, 1, '周次'],
    [1, 2, '训练日'],
  ];
  const weeks = Array.from({ length: 12 }, (_, i) => ({
    header_cells,
    start_date: null,
    cells: [
      [2 + 2 * i, 1, `${String(i + 1)}/12`],
      [2 + 2 * i, 2, label],
      [3 + 2 * i, 3, '深蹲'],
    ] satisfies CalendarWeek['cells'],
  }));
  expect(dates(weeks)).toEqual(weeks.map(() => null));
});

it('leaves 「周次 1/12」 in one cell alone', () => {
  const weeks = Array.from({ length: 12 }, (_, i) => ({
    start_date: null,
    cells: [
      [3 * i + 1, 1, `周次 ${String(i + 1)}/12`],
      [3 * i + 2, 1, '周一'],
      [3 * i + 3, 1, '深蹲'],
    ] satisfies CalendarWeek['cells'],
  }));
  expect(dates(weeks)).toEqual(weeks.map(() => null));
});
