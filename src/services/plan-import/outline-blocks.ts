import { dateContext, writtenDates } from './date-headings';
import { importToday, resolveYears } from './resolve-years';
import { groupBlockSheets } from './block-sheets';
import {
  OutlineSchema,
  type BlocksOutline,
  type Cell,
  type Outline,
  type OutlineBlock,
  type PlanImportModel,
  type Sheet,
  type UsageObserver,
} from './model';
import { filterOutlineWeeks } from './filter-outline';
import { runModelCall } from './retry';

export async function outlineBlocks(
  model: PlanImportModel,
  sheets: Sheet[],
  sourceSheets: Sheet[],
  onUsage: UsageObserver,
  today = importToday(),
): Promise<BlocksOutline> {
  const outlines: Outline[] = [];
  let next = 0;
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(4, sheets.length) }, async () => {
      while (next < sheets.length) {
        const position = next++;
        const sheet = sheets[position];
        if (!sheet) return;
        const result = await runModelCall(async () => {
          const output = OutlineSchema.parse(await model.outline({ sheets: [sheet] }, onUsage));
          if (output.sheet !== sheet.name) throw new Error('MODEL_UNKNOWN_SHEET');
          return output;
        });
        outlines[position] = filterOutlineWeeks(
          result,
          sourceSheets.find((source) => source.name === sheet.name)?.cells ?? [],
        );
      }
    }),
  );
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;

  const blocks: OutlineBlock[] = groupBlockSheets(sourceSheets)
    .flatMap((group) => {
      const plans = group.flatMap((sheet) => {
        const outline = outlines.find((outline) => outline.sheet === sheet.name);
        return outline?.weeks.length ? [outline] : [];
      });
      const first = plans[0];
      const last = plans.at(-1);
      if (!first || !last) return [];
      return [
        {
          id: '',
          label: plans.length === 1 ? first.sheet : `${first.sheet}–${last.sheet}`,
          sheets: plans.map((outline) => outline.sheet),
          weeks: plans
            .flatMap((outline) =>
              outline.weeks.map((week) => ({
                ...week,
                region: { ...week.region, sheet: outline.sheet },
              })),
            )
            .map((week, index) => ({ ...week, index })),
          header_region_by_sheet: Object.fromEntries(
            plans.map((outline) => [outline.sheet, outline.header_region]),
          ),
        },
      ];
    })
    .map((block, index) => ({ ...block, id: `block-${String(index + 1)}` }));
  const sources = new Map(sourceSheets.map((sheet) => [sheet.name, sheet.cells]));
  const inside = ([row, col]: Cell, r: Outline['header_region']) =>
    r && row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2;
  const pageContext = new Map(
    outlines.map((outline) => {
      const firstRow = outline.weeks.reduce((min, w) => Math.min(min, w.region.r1), Infinity);
      const cells = sources.get(outline.sheet) ?? [];
      return [
        outline.sheet,
        {
          header_cells: cells.filter((c) => c[0] < firstRow || inside(c, outline.header_region)),
          context: dateContext(cells, today, cells),
          fullDates: writtenDates(cells),
        },
      ];
    }),
  );
  const weeks = blocks.flatMap((block) => block.weeks);
  const calendar = blocks.flatMap((block, index) => {
    // One sheet per week often dates only the first. Its title speaks for the whole block.
    const pages = block.sheets.flatMap((sheet) => pageContext.get(sheet) ?? []);
    const header_cells = pages.flatMap((page) => page.header_cells);
    const fullDates = pages.flatMap((page) => page.fullDates);
    return block.weeks.map(({ region, start_date }) => ({
      block: index,
      sheet: block.sheets.join(' '),
      header_cells,
      fullDates,
      start_date,
      context: pageContext.get(region.sheet)?.context,
      cells: (sources.get(region.sheet) ?? []).filter((c) => inside(c, region)),
    }));
  });
  for (const [i, start] of resolveYears(calendar, today)) {
    const week = weeks[i];
    if (week) week.start_date = start;
  }
  // A later block wins ties, including the all-undated case.
  const latest = (block: OutlineBlock) =>
    block.weeks.reduce(
      (date, week) => (week.start_date && week.start_date > date ? week.start_date : date),
      '',
    );
  const selected = blocks.reduce<OutlineBlock | undefined>(
    (chosen, block) => (!chosen || latest(block) >= latest(chosen) ? block : chosen),
    undefined,
  );
  const sheet = selected?.sheets[0] ?? sheets[0]?.name ?? '';
  return {
    sheet,
    weeks: selected?.weeks ?? [],
    header_region: selected?.header_region_by_sheet[sheet] ?? null,
    blocks,
    skipped_sheets: sourceSheets
      .filter((source) => !blocks.some((block) => block.sheets.includes(source.name)))
      .map((source) => source.name),
  };
}
