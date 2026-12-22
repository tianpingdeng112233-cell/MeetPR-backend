import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseWeeks } from '../../src/services/plan-import/parse-weeks';
import { loadConfig } from '../../src/config';
import { createDeepSeekPlanImportModel } from '../../src/services/plan-import/deepseek';
import type { WeekInput } from '../../src/services/plan-import/model';

const input = {
  sheets: [{ name: '2026', cells: [[1, 1, '深蹲 4×8 112.5'] as [number, number, string]] }],
};
const outline = { sheet: '2026', header_region: null, weeks: [] };
const outlinedWeek = {
  index: 0,
  label: 'W1',
  start_date: null,
  training_days: 4,
  region: { r1: 1, c1: 1, r2: 16, c2: 8 },
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('DeepSeek plan import adapter', () => {
  it('keeps the legacy week and correction request bodies byte-for-byte identical', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [{ message: { content: '{"index":0,"start_date":null,"days":[]}' } }],
        }),
      ),
    );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const week: WeekInput = {
      index: 0,
      cells: [
        [2, 1, '周一'],
        [3, 1, '深蹲'],
      ],
      header_cells: [[1, 1, '动作']],
    };
    for (const options of [{}, { partial_weekdays: false }]) {
      fetch.mockClear();
      await model.parseWeek({ ...week, ...options });
      await model.parseWeek({ ...week, ...options, correction_cells: [[3, 1]] });
      // SHA-256 of the exact UTF-8 fetch bodies captured at 542abdc.
      expect(
        fetch.mock.calls.map(([, init]) =>
          createHash('sha256')
            .update(init?.body as string)
            .digest('hex'),
        ),
      ).toEqual([
        '73702bf13711f6ebe8fdb9d164524cd41e350d95d317f09f8e76974c0863647b',
        '469c7760150e5ff7e65f188c8edecfdfbd6c133b89304e953b583e94596b1f9e',
      ]);
    }
  });

  it('appends the partial weekday instructions and accepts mixed replies on both calls', async () => {
    const reply = {
      index: 0,
      start_date: null,
      days: [
        { day_index: 1, weekday: 0, label_cell: [1, 1], rest: false, exercises: [] },
        { day_index: 2, weekday: null, label_cell: [2, 1], rest: false, exercises: [] },
      ],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] }),
        ),
      );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const week: WeekInput = {
      index: 0,
      cells: [
        [1, 1, '周一'],
        [2, 1, '周末'],
      ],
      header_cells: [],
      partial_weekdays: true,
    };
    await expect(model.parseWeek(week)).resolves.toEqual(reply);
    await expect(model.parseWeek({ ...week, correction_cells: [[2, 1]] })).resolves.toEqual(reply);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      const { messages } = JSON.parse(init?.body as string);
      const prompt = String(messages[0].content);
      expect(prompt).not.toContain('同一周要么所有 weekday 非 null');
      expect(prompt).toMatch(/每一天.*label_cell.*\[行,列\].*null/);
      expect(prompt).toMatch(/周末.*机动.*待定.*weekday.*null.*不要猜/);
      expect(JSON.parse(messages[1].content)).toEqual({
        index: 0,
        cells: week.cells,
        header_cells: [],
      });
    }
  });

  it.each(['valid', 'invalid-json', 'invalid-schema', 'http-error'])(
    'keeps unparsed cell text out of week debug dumps for %s responses',
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'plan-import-unparsed-test-'));
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('PLAN_IMPORT_DEBUG_DIR', directory);
      const text = 'PRIVATE_UNPARSED_CELL';
      const exercise = { unparsed: [{ field: 'reps', text }], note: text };
      const result = {
        index: 0,
        start_date: null,
        days: [{ weekday: 0, day_index: 1, rest: false, exercises: [exercise] }],
      };
      const content =
        kind === 'invalid-json'
          ? `${text}{`
          : JSON.stringify(kind === 'invalid-schema' ? { ...result, index: text } : result);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json(
              { choices: [{ message: { content } }] },
              { status: kind === 'http-error' ? 503 : 200 },
            ),
          ),
        );
      try {
        const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
        const pending = model.parseWeek({ index: 0, cells: [], header_cells: [] });
        if (kind === 'valid') await expect(pending).resolves.toEqual(result);
        else await expect(pending).rejects.toMatchObject({ message: 'PARSE_FAILED' });
        const files = await readdir(directory);
        expect(files).toHaveLength(kind === 'valid' ? 1 : 2);
        for (const file of files) {
          const dump = await readFile(join(directory, file), 'utf8');
          expect(dump).not.toContain(text);
          expect(JSON.parse(dump)).toEqual({
            stage: 'week',
            raw_response: null,
            validation_error:
              kind === 'valid' ? null : kind === 'http-error' ? 'MODEL_BUSY' : 'BAD_OUTPUT',
          });
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it('normalizes a day-only response with all empty hints together', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ...outline,
                  header_region: {},
                  weeks: [{ ...outlinedWeek, index: 1, label: null, start_date: '' }],
                }),
              },
            },
          ],
        }),
      ),
    );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    await expect(
      model.outline({
        sheets: [
          {
            name: '2026',
            cells: [
              [1, 1, 'Day1 槓鈴深蹲'],
              [5, 1, 'Day2 臥推'],
              [9, 1, 'Day3 硬舉'],
              [13, 1, 'Day4 臥推'],
            ],
          },
        ],
      }),
    ).resolves.toEqual({ ...outline, weeks: [outlinedWeek] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('preserves valid dates, labels and regions while rejecting broken outlines', async () => {
    const valid = {
      ...outline,
      header_region: outlinedWeek.region,
      weeks: [{ ...outlinedWeek, label: '第1周', start_date: '2024-02-29' }],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ choices: [{ message: { content: JSON.stringify(valid) } }] }),
        ),
      );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    await expect(model.outline(input)).resolves.toEqual(valid);
    const broken: unknown[] = [
      { ...valid, sheet: undefined },
      { ...valid, sheet: '' },
      { ...valid, sheet: 'unknown' },
      { ...valid, header_region: { r1: 1 } },
      { ...valid, header_region: [] },
      { ...valid, weeks: [outlinedWeek, outlinedWeek] },
      ...[
        { index: -1 },
        { index: 1.5 },
        { label: 12 },
        { region: {} },
        { region: { r1: 3, c1: 1, r2: 2, c2: 4 } },
        { region: { r1: 1, c1: 3, r2: 2, c2: 1 } },
      ].map((fields) => ({ ...valid, weeks: [{ ...outlinedWeek, ...fields }] })),
    ];
    for (const result of broken) {
      fetch.mockClear().mockImplementation(() =>
        Promise.resolve(
          Response.json({
            choices: [{ message: { content: JSON.stringify(result) } }],
          }),
        ),
      );
      await expect(model.outline(input)).rejects.toMatchObject({ reason: 'BAD_OUTPUT' });
      expect(fetch).toHaveBeenCalledTimes(2);
    }
    fetch.mockClear().mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({ index: 0, start_date: '2024-02-29', days: [] }),
            },
          },
        ],
      }),
    );
    await expect(model.parseWeek({ index: 0, cells: [], header_cells: [] })).resolves.toMatchObject(
      { start_date: '2024-02-29' },
    );
  });
  it.each([
    ['development', true, 2],
    ['test', true, 2],
    ['development', false, 0],
    ['production', true, 0],
  ] as const)(
    'debug dumps in %s with env set=%s produce %i files',
    async (nodeEnv, enabled, count) => {
      const directory = await mkdtemp(join(tmpdir(), 'plan-import-debug-test-'));
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('PLAN_IMPORT_DEBUG_DIR', enabled ? directory : undefined);
      try {
        const responses = [outline, { index: 0, start_date: null, days: [] }].map((result) =>
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }),
        );
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(new Response(responses[0]))
          .mockResolvedValueOnce(new Response(responses[1]));
        const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
        await model.outline(input);
        await model.parseWeek({ index: 0, cells: [], header_cells: [] });
        const files = await readdir(directory);
        expect(files).toHaveLength(count);
        if (count > 0) {
          for (const file of files) expect(file).toMatch(/^\d{4}-\d{2}-\d{2}T.*\.json$/);
          const dumps = await Promise.all(
            files.map(
              async (file) => JSON.parse(await readFile(join(directory, file), 'utf8')) as unknown,
            ),
          );
          expect(dumps).toEqual(
            expect.arrayContaining([
              { stage: 'outline', raw_response: responses[0], validation_error: null },
              { stage: 'week', raw_response: null, validation_error: null },
            ]),
          );
          expect(JSON.stringify(dumps)).not.toContain('test-placeholder');
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it('debug dumps every failed validation attempt with the validation error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'plan-import-debug-test-'));
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PLAN_IMPORT_DEBUG_DIR', directory);
    try {
      const raw = JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ ...outline, sheet: null }) } }],
      });
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(() => Promise.resolve(new Response(raw)));
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(model.outline(input)).rejects.toMatchObject({
        message: 'PARSE_FAILED',
        reason: 'BAD_OUTPUT',
      });
      const files = await readdir(directory);
      expect(files).toHaveLength(2);
      for (const file of files) {
        expect(JSON.parse(await readFile(join(directory, file), 'utf8'))).toEqual({
          stage: 'outline',
          raw_response: raw,
          validation_error: expect.stringContaining('sheet'),
        });
      }
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('accepts the debug directory in development config and rejects it in production', () => {
    const env = {
      NODE_ENV: 'development',
      DATABASE_URL: 'postgres://test:test@localhost/test',
      JWT_ACCESS_SECRET: 'a'.repeat(48),
      JWT_REFRESH_SECRET: 'b'.repeat(48),
      PLAN_IMPORT_DEBUG_DIR: '/tmp/plan-import-debug-test',
    };
    expect(loadConfig(env)).toHaveProperty('PLAN_IMPORT_DEBUG_DIR', env.PLAN_IMPORT_DEBUG_DIR);
    expect(() => loadConfig({ ...env, NODE_ENV: 'production' })).toThrow('PLAN_IMPORT_DEBUG_DIR');
  });
  it.each([
    [1, 2],
    [4, 8],
    [2, 0],
  ])('renumbers unique week indices %j, %j in table order', async (first, second) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ...outline,
                  weeks: [
                    { ...outlinedWeek, index: first, label: null },
                    { ...outlinedWeek, index: second, label: '' },
                  ],
                }),
              },
            },
          ],
        }),
      ),
    );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    await expect(model.outline(input)).resolves.toEqual({
      ...outline,
      weeks: [outlinedWeek, { ...outlinedWeek, index: 1, label: 'W2' }],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([{}, undefined])(
    'defaults an empty or missing header_region %j',
    async (header_region) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
        Promise.resolve(
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ...outline,
                    header_region,
                    weeks: [outlinedWeek],
                  }),
                },
              },
            ],
          }),
        ),
      );
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(model.outline(input)).resolves.toEqual({ ...outline, weeks: [outlinedWeek] });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['', 'next Monday', '2026-02-30', '2026-1-5', '2026-01-05T00:00:00Z'])(
    'normalizes invalid start_date %j in outline and week results',
    async (start_date) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ...outline,
                    weeks: [{ ...outlinedWeek, start_date }],
                  }),
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    index: 0,
                    start_date,
                    days: [],
                  }),
                },
              },
            ],
          }),
        );
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(model.outline(input)).resolves.toEqual({ ...outline, weeks: [outlinedWeek] });
      await expect(model.parseWeek({ index: 0, cells: [], header_cells: [] })).resolves.toEqual({
        index: 0,
        start_date: null,
        days: [],
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([{ label: '' }, { label: null }, { label: '   ' }])(
    'defaults a day-only outline label %j',
    async (fields) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
        Promise.resolve(
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ...outline,
                    weeks: [{ ...outlinedWeek, ...fields }],
                  }),
                },
              },
            ],
          }),
        ),
      );
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(model.outline(input)).resolves.toEqual({ ...outline, weeks: [outlinedWeek] });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it('requests an 8192-token output budget for both outline and week parsing', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: JSON.stringify(outline) } }] }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            { message: { content: JSON.stringify({ index: 0, start_date: null, days: [] }) } },
          ],
        }),
      );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    await model.outline(input);
    await model.parseWeek({ index: 0, cells: [], header_cells: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    const prompts = fetch.mock.calls.map(([, init]) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '');
      return body.messages[0].content as string;
    });
    expect(prompts[0]).toContain('Day1');
    expect(prompts[0]).toContain('一周');
    expect(prompts[1]).toContain('简体中文');
    for (const [, init] of fetch.mock.calls) {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '');
      expect(body.max_tokens).toBe(8192);
    }
  });
  it.each([
    [429, 'stop', '{}', 'MODEL_BUSY'],
    [503, 'stop', '{}', 'MODEL_BUSY'],
    [200, 'length', '{"index":', 'OUTPUT_TOO_LONG'],
    [200, 'stop', 'not JSON', 'BAD_OUTPUT'],
    [200, 'stop', '{"index":0}', 'BAD_OUTPUT'],
    [200, 'stop', '{"region_suspect":true}', 'REGION_SUSPECT'],
  ])(
    'classifies upstream status %s / %s / %s as %s after one retry',
    async (status, finishReason, content, reason) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json(
              { choices: [{ finish_reason: finishReason, message: { content } }] },
              { status },
            ),
          ),
        );
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(
        model.parseWeek({ index: 0, cells: [], header_cells: [] }),
      ).rejects.toMatchObject({ reason });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it('classifies a network failure as MODEL_BUSY without retaining its message', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new Error('private network response'));
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    await expect(model.parseWeek({ index: 0, cells: [], header_cells: [] })).rejects.toMatchObject({
      reason: 'MODEL_BUSY',
      message: 'PARSE_FAILED',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('aborts each attempt at 60 seconds and stops after two attempts', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('private provider payload'));
          });
        }),
    );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const completed = expect(model.outline(input)).rejects.toMatchObject({
      message: 'PARSE_FAILED',
      reason: 'MODEL_BUSY',
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await completed;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['invalid-json', 'invalid-schema', 'http-error', 'wrong-index'])(
    'retries %s once without exposing provider output',
    async (failure) => {
      const content =
        failure === 'invalid-json'
          ? 'private invalid output'
          : JSON.stringify(
              failure === 'wrong-index' ? { index: 1, start_date: null, days: [] } : { index: 0 },
            );
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json(
              { choices: [{ message: { content } }] },
              { status: failure === 'http-error' ? 503 : 200 },
            ),
          ),
        );
      const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
      await expect(model.parseWeek({ index: 0, cells: [], header_cells: [] })).rejects.toThrow(
        'PARSE_FAILED',
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it('supports custom base URL/model and forwards only week cells and headers', async () => {
    const result = {
      index: 0,
      start_date: null,
      days: [{ weekday: 0, day_index: 1, rest: true, exercises: [] }],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] }),
      );
    const model = createDeepSeekPlanImportModel({
      apiKey: 'test-placeholder',
      fetch,
      baseUrl: 'https://example.test/v1/',
      model: 'configured-model',
    });
    const week = {
      index: 0,
      cells: input.sheets[0]?.cells ?? [],
      header_cells: [],
      filename: 'private.xlsx',
    };
    expect(await model.parseWeek(week)).toEqual(result);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://example.test/v1/chat/completions');
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '');
    expect(body.model).toBe('configured-model');
    expect(body.messages[0].content).toContain('intensity_kind');
    expect(body.messages[0].content).toContain('intensity_values');
    expect(body.messages[0].content).toContain('weight_values');
    expect(body.messages[0].content).toContain('source_cells');
    expect(body.messages[0].content).toContain('unparsed');
    expect(body.messages[0].content).not.toMatch(/若有铺满各组[^。]*必须加 inferred/);
    expect(body.messages[0].content).toContain('铺满各组不算推断，不得加 inferred');
    expect(body.messages[0].content).toContain(
      '只有计算或展开后、在这一周 cells 文本里找不到的数字，才必须加 inferred',
    );
    expect(JSON.parse(body.messages[1].content)).toEqual({
      index: 0,
      cells: week.cells,
      header_cells: [],
    });
    expect(init?.body).not.toContain('private.xlsx');
  });
  it('sends JSON mode with temperature zero and a 60s deadline; retries invalid JSON once', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'invalid JSON' } }] }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: JSON.stringify(outline) } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const onUsage = vi.fn();
    expect(await model.outline(input, onUsage)).toEqual(outline);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, options] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(options?.method).toBe('POST');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(typeof options?.body === 'string' ? options.body : '');
    expect(body).toMatchObject({
      model: 'deepseek-chat',
      response_format: { type: 'json_object' },
      temperature: 0,
    });
    expect(body.messages[0].content).toContain('JSON');
    expect(JSON.parse(body.messages[1].content)).toEqual(input);
    expect(onUsage).toHaveBeenLastCalledWith({ prompt_tokens: 20, completion_tokens: 10 });
  });
});

it.each(['none', '39/47', '6/7'])(
  '1028d F5 splits an oversized ordinal outline with weight %s',
  async (weight) => {
    const cells: [number, number, string][] = Array.from(
      { length: 11 },
      (_, i): [number, number, string][] => [
        [i * 2 + 1, 1, `Day${String(i + 1)}`],
        [i * 2 + 2, 1, '合成动作甲'],
        [i * 2 + 2, 2, '2×11'],
      ],
    ).flat();
    if (weight !== 'none') cells[2] = [2, 2, weight];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                sheet: 'Cycle',
                header_region: null,
                weeks: [
                  {
                    index: 0,
                    label: 'Cycle',
                    start_date: null,
                    training_days: 11,
                    region: { r1: 1, c1: 1, r2: 22, c2: 2 },
                  },
                ],
              }),
            },
          },
        ],
      }),
    );
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const result = await model.outline({ sheets: [{ name: 'Cycle', cells }] });
    expect(
      result.weeks.map((w) => ({ index: w.index, days: w.training_days, region: w.region })),
    ).toEqual([
      { index: 0, days: 7, region: { r1: 1, c1: 1, r2: 14, c2: 2 } },
      { index: 1, days: 4, region: { r1: 15, c1: 1, r2: 22, c2: 2 } },
    ]);
  },
);

it('1028e split prompt requires consecutive identical prescriptions', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              index: 0,
              start_date: null,
              days: [],
            }),
          },
        },
      ],
    }),
  );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  await model.parseWeek({ index: 0, cells: [], header_cells: [] });
  const body = JSON.parse(fetch.mock.calls[0]?.[1]?.body as string) as {
    messages: { role: string; content: string }[];
  };
  expect(body.messages[0]?.content).toContain('按连续相同处方拆成多个同名动作');
  expect(body.messages[0]?.content).toContain('sets 为该段组数');
});

it('1028e corrective hint contains coordinates only, never prior output or cell text', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
    Promise.resolve(
      Response.json({
        choices: [
          { message: { content: JSON.stringify({ index: 0, start_date: null, days: [] }) } },
        ],
      }),
    ),
  );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const week = {
    index: 0,
    cells: [[2, 1, 'SYNTHETIC_PRIVATE_CELL']] as [number, number, string][],
    header_cells: [],
  };
  await model.parseWeek(week);
  await model.parseWeek({
    ...week,
    correction_cells: [
      [2, 1],
      [3, 2],
    ],
  });
  const bodies = fetch.mock.calls.map(
    ([, init]) =>
      JSON.parse(init?.body as string) as { messages: { role: string; content: string }[] },
  );
  const original = bodies[0]?.messages[0]?.content ?? '';
  const corrected = bodies[1]?.messages[0]?.content ?? '';
  expect(corrected.slice(original.length)).toBe(
    '\n上一次输出把这些格子合并成了一个动作：[[2,1],[3,2]]；名字为空只有组次的行、以及各组处方不同的行，都要作为同名的另一个动作返回。',
  );
  expect(corrected).not.toContain('SYNTHETIC_PRIVATE_CELL');
  expect(bodies[1]?.messages[1]).toEqual(bodies[0]?.messages[1]);
});

it('1028e makes only one provider attempt for a failed corrective call', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(() =>
      Promise.resolve(Response.json({ error: 'synthetic busy' }, { status: 503 })),
    );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  await expect(
    model.parseWeek({ index: 0, cells: [], header_cells: [], correction_cells: [[2, 1]] }),
  ).rejects.toMatchObject({ reason: 'MODEL_BUSY' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('1028f adapter recovers duplicate weekdays before rejecting the model response', async () => {
  const cells: [number, number, string][] = [
    [1, 1, 'Mon'],
    [1, 4, 'Thu'],
    [2, 1, '合成动作甲'],
    [2, 4, '合成动作乙'],
  ];
  const days = ['合成动作甲', '合成动作乙'].map((name, index) => ({
    weekday: 0,
    day_index: index + 1,
    rest: false,
    exercises: [
      {
        name,
        source_cells: [[2, index * 3 + 1]],
        sets: 2,
        reps: '11',
        intensity_kind: null,
        intensity_values: [],
        weight_values: [],
        note: '',
        family_guess: null,
        flags: [],
        unparsed: [],
      },
    ],
  }));
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
    Promise.resolve(
      Response.json({
        choices: [{ message: { content: JSON.stringify({ index: 0, start_date: null, days }) } }],
      }),
    ),
  );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const result = await model.parseWeek({ index: 0, cells, header_cells: [] });
  expect(result.days.map((day) => day.weekday)).toEqual([0, 3]);
  expect(result.days.flatMap((day) => day.exercises)).toEqual(days.flatMap((day) => day.exercises));
  expect(fetch).toHaveBeenCalledTimes(1);
  const partial = await model.parseWeek({
    index: 0,
    cells,
    header_cells: [],
    partial_weekdays: true,
  });
  expect(partial).toEqual(result);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('1029 asks only for the supplied sheet weeks and delegates block grouping to the server', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      Response.json({ choices: [{ message: { content: JSON.stringify(outline) } }] }),
    );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  await model.outline(input);
  const init = fetch.mock.calls[0]?.[1];
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
    messages: { role: string; content: string }[];
  };
  const prompt = body.messages[0]?.content ?? '';
  expect(prompt).toContain('只包含一个页');
  expect(prompt).toContain('block 合并由服务端');
  expect(prompt).not.toContain('选日期最新');
  expect(prompt).toContain('记录页');
  expect(JSON.parse(body.messages[1]?.content ?? '')).toEqual(input);
});

it.each([401, 402, 403])(
  'does not retry rejected credentials or billing (%i) in either stage',
  async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() => Promise.resolve(new Response('provider refused', { status })));
    const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
    const reason = { reason: 'MODEL_BUSY', providerStatus: status };
    await expect(model.outline(input)).rejects.toMatchObject(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(model.parseWeek({ index: 0, cells: [], header_cells: [] })).rejects.toMatchObject(
      reason,
    );
    const [detailed] = await parseWeeks(model, [
      { index: 0, cells: [], header_cells: [], detailed_failures: true },
    ]);
    expect(detailed).toEqual({ index: 0, error: 'PARSE_FAILED', reason: 'SERVICE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const response of await Promise.all(
      fetch.mock.results.map((call) => call.value as Promise<Response>),
    ))
      expect(response.bodyUsed).toBe(true);
  },
);

it('waits two seconds before a single detailed 429 retry at the fetch boundary', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 429 })));
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const pending = parseWeeks(model, [
    {
      index: 0,
      detailed_failures: true,
      cells: [
        [1, 1, '周一'],
        [2, 1, '深蹲'],
      ],
      header_cells: [],
    },
  ]);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual([
    { index: 0, error: 'PARSE_FAILED', reason: 'SERVICE_UNAVAILABLE' },
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('splits on the first timeout, adds the one-day instruction and counts daily timeouts as service failures', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('timeout'));
        });
      }),
  );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const cells: WeekInput['cells'] = [
    [1, 1, '周一'],
    [2, 1, '深蹲'],
    [3, 1, '周二'],
    [4, 1, '卧推'],
  ];
  const pending = parseWeeks(model, [
    { index: 0, header_cells: [], cells, detailed_failures: true },
  ]);
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [, init] of fetch.mock.calls.slice(1)) {
    const { messages } = JSON.parse(init?.body as string);
    expect(messages[0].content).toContain('label_cell');
    expect(messages[0].content).toContain('这次只给了一天，days 只返回一个');
    expect(JSON.parse(messages[1].content).cells).toHaveLength(2);
  }
  await vi.advanceTimersByTimeAsync(60000);
  expect(await pending).toEqual([
    { index: 0, error: 'PARSE_FAILED', reason: 'SERVICE_UNAVAILABLE' },
  ]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('recovers a detailed week on the next fetch after 429', async () => {
  vi.useFakeTimers();
  const content = JSON.stringify({
    index: 0,
    start_date: null,
    days: [
      {
        day_index: 1,
        weekday: 1,
        label_cell: [1, 1],
        rest: false,
        exercises: [
          {
            name: '卧推',
            sets: 1,
            reps: '5',
            intensity_kind: null,
            intensity_values: [],
            weight_values: [],
            note: '',
            family_guess: null,
            flags: [],
          },
        ],
      },
    ],
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const pending = parseWeeks(model, [
    {
      index: 0,
      cells: [
        [1, 1, '周二'],
        [2, 1, '卧推 1×5'],
      ],
      header_cells: [],
      detailed_failures: true,
    },
  ]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await pending).toMatchObject([
    { days: [{ weekday: 1, label: { text: '周二' }, exercises: [{ name: '卧推' }] }] },
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('appends detailed exercise instructions only to detailed weeks and days', async () => {
  const response = {
    index: 0,
    start_date: null,
    days: [{ day_index: 1, weekday: null, rest: false, exercises: [] }],
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(() =>
      Promise.resolve(
        Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] }),
      ),
    );
  const model = createDeepSeekPlanImportModel({ apiKey: 'test-placeholder', fetch });
  const input: WeekInput = { index: 0, cells: [[1, 1, 'DAY1']], header_cells: [] };
  await model.parseWeek(input);
  await model.parseWeek({ ...input, partial_weekdays: true });
  await model.parseWeek({ ...input, detailed_failures: true });
  await model.parseWeek({ ...input, detailed_failures: true, single_day: true });
  await model.parseWeek({ ...input, detailed_failures: true, correction_cells: [[1, 1]] });
  await model.parseWeek({ ...input, single_day: true });
  const [legacy, partial, detailed, day, correction, legacyDay] = fetch.mock.calls.map(
    ([, init]) => {
      const { messages } = JSON.parse(init?.body as string);
      return messages[0].content as string;
    },
  );
  const instructions = `以下几条优先于上文：
只写了名字、没写组数也没写次数的训练内容行（如「髋部激活」「泡沫轴放松」），也要作为动作返回：sets=0，reps 为空串，不能丢掉。分组标题（如「热身」「主项」「辅助」单独一格）、表头和整句说明仍然不返回。
组数没写、但写了次数、重量或强度时，sets=0，reps、weight_values、intensity_values 照填表里写的值，此时数组长度不受 sets 限制。
重量或强度的个数和组数对不上时，按表里写的几个值照填，不补、不删、不清空，也不放进 unparsed。
note 只放表里的原文，不写你的解释或判断（如「组数未写」「次数未写明」「无法逐组对应」）。`;
  if (!partial || !detailed) throw new Error('missing week prompt');
  expect(legacy).not.toContain('以下几条优先于上文');
  expect(partial).not.toContain('以下几条优先于上文');
  expect(detailed).toBe(partial + '\n' + instructions);
  expect(day).toBe(detailed + '\n这次只给了一天，days 只返回一个。');
  expect(legacyDay).toBe(partial + '\n这次只给了一天，days 只返回一个。');
  expect(correction).toContain(detailed + '\n上一次输出');
});
