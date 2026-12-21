import { describe, expect, it, vi } from 'vitest';

import fixture from '../../specs/089-import-partial-weekdays/fixtures/weekend-week.json';
import type { Cell, PlanImportModel, WeekInput } from '../../src/services/plan-import/model';
import { parseWeeks } from '../../src/services/plan-import/parse-weeks';

const input: WeekInput = {
  index: fixture.index,
  cells: fixture.cells as Cell[],
  header_cells: fixture.header_cells as Cell[],
};
const badOutput = { index: 0, error: 'PARSE_FAILED', reason: 'BAD_OUTPUT' };
const enabled = { ...input, partial_weekdays: true };

async function parse(reply: unknown, week: WeekInput = enabled) {
  const model: PlanImportModel = {
    outline: vi.fn(),
    parseWeek: vi.fn().mockResolvedValue(reply),
  };
  const [result] = await parseWeeks(model, [week], vi.fn());
  return result;
}

async function success(reply: unknown, week: WeekInput = enabled) {
  const result = await parse(reply, week);
  if (!result) throw new Error('Missing week');
  if ('error' in result) throw new Error(`${result.error} / ${result.reason}`);
  expect(result.unreadable).toEqual([]);
  return result.days;
}

describe('partial weekdays', () => {
  it('keeps the legacy BAD_OUTPUT for the original weekend reply without opt-in', async () => {
    for (const options of [{}, { partial_weekdays: false }]) {
      expect(await parse(fixture.model_reply, { ...input, ...options })).toEqual(badOutput);
    }
  });

  it('keeps all 29 exercises in the original weekend reply without labels', async () => {
    const days = await success(fixture.model_reply);
    expect(days.map((day) => day.weekday)).toEqual([0, 1, 3, null]);
    expect(days.map((day) => day.exercises.length)).toEqual([8, 7, 7, 7]);
    for (const day of days) expect(day).not.toHaveProperty('label');
  });

  it('preserves the successful legacy training-day picker for a single Day4 heading', async () => {
    const cells: Cell[] = input.cells.map(([r, c, text]) => [
      r,
      c,
      text === 'DAY4 周末' ? 'DAY4' : text,
    ]);
    // 旧路径成功返回全空星期，网页会走现有的「选训练日」。本卡保留这个成功流程。
    const legacy = await parse(fixture.model_reply, { ...input, cells });
    expect(legacy).toMatchObject({
      days: [{ weekday: null }, { weekday: null }, { weekday: null }, { weekday: null }],
      unreadable: [],
    });
    expect(await parse(fixture.model_reply, { ...enabled, cells })).toEqual(legacy);
  });

  it('matches legacy results for ordinal and fully specified weeks', async () => {
    for (const ordinal of [true, false]) {
      const days = fixture.model_reply.days.map((day, index) => ({
        ...day,
        weekday: ordinal ? null : index,
      }));
      const cells: Cell[] = input.cells.map(([row, col, text]) => [
        row,
        col,
        text.replace(/^DAY(\d) (.+)$/, ordinal ? 'Day$1' : '$2').replace('周末', '周六'),
      ]);
      const reply = { ...fixture.model_reply, days };
      const baseline = await success(reply, { ...input, cells });
      expect(baseline.map((day) => day.weekday)).toEqual(
        ordinal ? [null, null, null, null] : [0, 1, 3, 5],
      );
      expect(await parse(reply, { ...enabled, cells })).toEqual(
        await parse(reply, { ...input, cells }),
      );
    }
  });

  it('rejects eight days, non-increasing indices and rest days with exercises', async () => {
    const { days } = fixture.model_reply;
    const eightDays = [...days, ...days].map((day, i) => ({ ...day, day_index: i + 1 }));
    for (const invalid of [
      eightDays,
      [days[1], days[0]],
      [days[0], days[0]],
      [{ ...days[0], rest: true }],
    ]) {
      expect(await parse({ ...fixture.model_reply, days: invalid })).toEqual(badOutput);
    }
  });

  it('also rejects eight days revealed by regrouping', async () => {
    const cells: Cell[] = [];
    const exercises = ['一', '二', '三', '四', '五', '六', '日', '末'].map((suffix, i) => {
      const col = i + 1;
      cells.push([1, col, `周${suffix}`], [2, col, '深蹲']);
      return {
        ...fixture.model_reply.days[0]?.exercises[0],
        name: '深蹲',
        source_cells: [[2, col]],
      };
    });
    const days = [
      { day_index: 1, weekday: 0, rest: false, exercises: exercises.slice(0, 7) },
      {
        day_index: 2,
        weekday: null,
        rest: false,
        label_cell: [1, 8],
        exercises: exercises.slice(7),
      },
    ];
    expect(await parse({ ...fixture.model_reply, days }, { ...enabled, cells })).toEqual(badOutput);
  });

  it('keeps the first Thursday and marks the duplicate without losing exercises', async () => {
    const reply = {
      ...fixture.model_reply,
      days: fixture.model_reply.days.map((day) => ({ ...day, weekday: day.weekday ?? 3 })),
    };
    const days = await success(reply);
    expect(days.map((day) => day.weekday)).toEqual([0, 1, 3, null]);
    expect(days[2]).not.toHaveProperty('weekday_conflict');
    expect(days[3]).toMatchObject({ day_index: 4, weekday_conflict: 3 });
    expect(days.map((day) => day.exercises.length)).toEqual([8, 7, 7, 7]);
  });

  it('links every duplicate to the first day_index and clears its unreadable weekday', async () => {
    const days = fixture.model_reply.days.map((day, i) => ({
      ...day,
      day_index: 2 * i + 2,
      weekday: i === 1 ? null : 0,
      exercises: i === 2 ? [{ ...day.exercises[0], name: '' }] : day.exercises,
    }));
    expect(await parse({ ...fixture.model_reply, days })).toMatchObject({
      days: [
        { day_index: 2, weekday: 0 },
        { day_index: 4, weekday: null },
        { day_index: 6, weekday: null, weekday_conflict: 2, exercises: [] },
        { day_index: 8, weekday: null, weekday_conflict: 2 },
      ],
      unreadable: [{ day_index: 6, weekday: null, reason: 'MISSING_NAME' }],
    });
  });

  it('returns every original label from the week cells, ignoring model text', async () => {
    const days = fixture.model_reply.days.map((day, i) => ({
      ...day,
      label_cell: [
        [19, 1],
        [33, 1],
        [46, 1],
        [59, 1],
      ][i],
      label: { cell: [59, 1], text: 'invented' },
    }));
    const result = await success({ ...fixture.model_reply, days });
    expect(result).toMatchObject([
      { label: { cell: [19, 1], text: 'DAY1 周一' } },
      { label: { cell: [33, 1], text: 'DAY2 周二' } },
      { label: { cell: [46, 1], text: 'DAY3 周四' } },
      { label: { cell: [59, 1], text: 'DAY4 周末' } },
    ]);
    for (const day of result) expect(day).not.toHaveProperty('label_cell');
  });

  it('ignores missing, malformed, blank and header-only references independently', async () => {
    const week = {
      ...enabled,
      cells: [...input.cells, [59, 2, '   '] as Cell],
      header_cells: [[1, 1, 'header']] as Cell[],
    };
    for (const invalid of [
      null,
      [1, 1],
      [999, 1],
      [59, 2],
      [59, 4],
      [59],
      [59, 1, 2],
      [59, 0],
      [59.5, 1],
      'A59',
      ['59', 1],
    ]) {
      const days = fixture.model_reply.days.map((day, i) => ({
        ...day,
        label_cell: i === 0 ? [19, 1] : invalid,
      }));
      const result = await success({ ...fixture.model_reply, days }, week);
      expect(result[0]).toHaveProperty('label.text', 'DAY1 周一');
      for (const day of result.slice(1)) expect(day).not.toHaveProperty('label');
    }
  });

  it('keeps weekend rows separate from Thursday under standalone headers', async () => {
    const cells: Cell[] = [];
    const days = ['周一', '周二', '周四', '周末'].map((text, i) => {
      const row = 3 * i + 1;
      cells.push([row, 1, text]);
      const exercises = [1, 2].map((offset) => {
        const name = `动作${String(row + offset)}`;
        cells.push([row + offset, 1, name]);
        return {
          ...fixture.model_reply.days[0]?.exercises[0],
          name,
          source_cells: [[row + offset, 1]],
        };
      });
      return {
        day_index: i + 1,
        weekday: [0, 1, 3, null][i],
        label_cell: [row, 1],
        rest: false,
        exercises,
      };
    });
    const result = await success(
      { index: 0, start_date: null, days },
      { ...enabled, cells, header_cells: [] },
    );
    expect(result.map((day) => day.weekday)).toEqual([0, 1, 3, null]);
    expect(result.map((day) => day.exercises.map((e) => e.name))).toEqual([
      ['动作2', '动作3'],
      ['动作5', '动作6'],
      ['动作8', '动作9'],
      ['动作11', '动作12'],
    ]);
  });

  it('does not mistake a referenced weekend label for a second exercise name', async () => {
    const days = fixture.model_reply.days.map((day) => {
      if (day.weekday !== null) return day;
      const exercises = day.exercises.map((exercise) => ({
        ...exercise,
        source_cells: [[59, 1], ...exercise.source_cells],
      }));
      return { ...day, exercises, label_cell: [59, 1] };
    });
    const result = await success({ ...fixture.model_reply, days });
    expect(result[3]?.exercises).toHaveLength(7);
  });

  it('retains cross-row and prescription checks when the label points to an exercise cell', async () => {
    for (const continuation of [true, false]) {
      const cells: Cell[] = [
        [1, 1, '周一'],
        [2, 1, '深蹲'],
        [2, 2, '2×11'],
        [3, 2, continuation ? '5×9' : '2×11'],
      ];
      if (!continuation) cells.push([3, 1, '卧推']);
      const source_cells = cells.slice(1).map(([r, c]) => [r, c]);
      const exercise = {
        ...fixture.model_reply.days[0]?.exercises[0],
        name: '深蹲',
        sets: 2,
        reps: '11',
        note: continuation ? '追加组：5×9' : '',
        source_cells,
      };
      const days = [
        {
          day_index: 1,
          weekday: 0,
          rest: false,
          label_cell: [3, continuation ? 2 : 1],
          exercises: [exercise],
        },
      ];
      expect(await parse({ ...fixture.model_reply, days }, { ...enabled, cells })).toMatchObject({
        days: [{ exercises: [] }],
        unreadable: [{ reason: 'OTHER', source_cells }],
      });
    }
  });

  it('preserves both unmapped blocks when known exercises need horizontal regrouping', async () => {
    const cells: Cell[] = [];
    const exercises = ['周一', '周四', '机动', '待定'].map((text, i) => {
      const col = i * 2 + 1;
      const name = `动作${String(col)}`;
      cells.push([1, col, text], [2, col, name]);
      return { ...fixture.model_reply.days[0]?.exercises[0], name, source_cells: [[2, col]] };
    });
    const days = [
      {
        day_index: 1,
        weekday: 0,
        rest: false,
        label_cell: [1, 1],
        exercises: exercises.slice(0, 2),
      },
      { day_index: 2, weekday: null, rest: false, label_cell: [1, 5], exercises: [exercises[2]] },
      { day_index: 3, weekday: null, rest: false, label_cell: [1, 7], exercises: [exercises[3]] },
    ];
    const result = await success(
      { index: 0, start_date: null, days },
      { ...enabled, cells, header_cells: [] },
    );
    expect(result).toMatchObject([
      { weekday: 0, label: { text: '周一' }, exercises: [{ name: '动作1' }] },
      { weekday: 3, exercises: [{ name: '动作3' }] },
      { weekday: null, label: { text: '机动' }, exercises: [{ name: '动作5' }] },
      { weekday: null, label: { text: '待定' }, exercises: [{ name: '动作7' }] },
    ]);
    days[1]?.exercises.push({ ...exercises[2], name: '', source_cells: [] });
    expect(
      await parse({ index: 0, start_date: null, days }, { ...enabled, cells, header_cells: [] }),
    ).toMatchObject({
      unreadable: [{ day_index: 3, weekday: null, reason: 'MISSING_NAME' }],
    });
  });

  it('keeps an unlabelled day intact even with sources spanning calendar blocks', async () => {
    const cells: Cell[] = [
      [1, 1, '周一'],
      [1, 3, '周四'],
      [2, 1, '深蹲'],
      [2, 3, '卧推'],
      [3, 1, '硬拉'],
      [3, 3, '1×6'],
    ];
    const exercise = fixture.model_reply.days[0]?.exercises[0];
    const days = [
      {
        day_index: 1,
        weekday: 1,
        rest: false,
        exercises: [{ ...exercise, name: '深蹲', source_cells: [[2, 1]] }],
      },
      {
        day_index: 2,
        weekday: 2,
        rest: false,
        exercises: [{ ...exercise, name: '卧推', source_cells: [[2, 3]] }],
      },
      {
        day_index: 3,
        weekday: null,
        rest: false,
        label_cell: [9, 9],
        exercises: [
          {
            ...exercise,
            name: '硬拉',
            source_cells: [
              [3, 1],
              [3, 3],
            ],
          },
        ],
      },
    ];
    const result = await success(
      { index: 0, start_date: null, days },
      { ...enabled, cells, header_cells: [] },
    );
    expect(result.map((day) => day.weekday)).toEqual([0, 3, null]);
    expect(result[2]).toMatchObject({ exercises: [{ name: '硬拉' }] });
    expect(result[2]).not.toHaveProperty('label');
  });

  it('corrects known headers even if an unlabelled day precedes the first header', async () => {
    const cells: Cell[] = [
      [1, 1, '周末'],
      [1, 2, '周一'],
      [1, 3, '周四'],
    ];
    const days = [null, 1, 5].map((weekday, i) => {
      const name = `动作${String(i)}`;
      cells.push([2, i + 1, name]);
      const exercise = {
        ...fixture.model_reply.days[0]?.exercises[0],
        name,
        source_cells: [[2, i + 1]],
      };
      return { day_index: i + 1, weekday, rest: false, exercises: [exercise] };
    });
    const result = await success({ ...fixture.model_reply, days }, { ...enabled, cells });
    expect(result.map((day) => day.weekday)).toEqual([null, 0, 3]);
  });

  it('regroups known days without absorbing an unlabelled day or its diagnostics', async () => {
    const cells: Cell[] = [
      [1, 1, '周一'],
      [1, 2, '周四'],
      [1, 3, '周末'],
    ];
    const exercises = ['深蹲', '卧推', '硬拉'].map((name, i) => {
      cells.push([2, i + 1, name]);
      return { ...fixture.model_reply.days[0]?.exercises[0], name, source_cells: [[2, i + 1]] };
    });
    const days = [
      { day_index: 1, weekday: 0, rest: false, exercises: exercises.slice(0, 2) },
      {
        day_index: 2,
        weekday: null,
        rest: false,
        exercises: [exercises[2], { ...exercises[2], name: '' }],
      },
    ];
    expect(await parse({ ...fixture.model_reply, days }, { ...enabled, cells })).toMatchObject({
      days: [
        { weekday: 0, exercises: [{ name: '深蹲' }] },
        { weekday: 3, exercises: [{ name: '卧推' }] },
        { day_index: 3, weekday: null, exercises: [{ name: '硬拉' }] },
      ],
      unreadable: [{ day_index: 3, weekday: null, reason: 'MISSING_NAME' }],
    });
  });
});
