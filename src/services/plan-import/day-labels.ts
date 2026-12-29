const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const weekdayWord =
  /(?:(?:周|星期)[一二三四五六日天]|(?<![a-z])(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?![a-z]))\.?/i;
const WEEKDAY = new RegExp(`^${weekdayWord.source}$`, 'i');
const PARTIAL_DATE = /^(\d{1,2})(?:\/|月)(\d{1,2})日?$/;

export function isoDate(text: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text
    ? date
    : undefined;
}

export function monday(date: Date): string {
  return new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export function dayHeader(text: string, anchor?: string) {
  const date = isoDate(text);
  if (date) return { weekday: (date.getUTCDay() + 6) % 7, monday: monday(date) };
  if (WEEKDAY.test(text)) {
    const chinese = '一二三四五六日'.indexOf(
      text
        .replace(/\.$/, '')
        .replace(/^(周|星期)/, '')
        .replace('天', '日'),
    );
    return {
      weekday: chinese >= 0 ? chinese : DAY_NAMES.indexOf(text.slice(0, 3).toLowerCase()),
      monday: null,
    };
  }
  const partial = PARTIAL_DATE.exec(text);
  if (partial) {
    const monthDay = `${String(Number(partial[1])).padStart(2, '0')}-${String(Number(partial[2])).padStart(2, '0')}`;
    if (!isoDate(`2000-${monthDay}`)) return undefined;
    // A yearless header is only grounded against an explicit date in the same source week.
    if (anchor) {
      const year = Number(anchor.slice(0, 4));
      for (const candidateYear of [year - 1, year, year + 1]) {
        const candidate = isoDate(`${String(candidateYear)}-${monthDay}`);
        if (candidate && monday(candidate) === anchor)
          return { weekday: (candidate.getUTCDay() + 6) % 7, monday: anchor };
      }
    }
    return { weekday: null, monday: null };
  }
  return undefined;
}

// Consume complete tokens only. A note like "周二减7.5" is not a boundary.
const token =
  /^(?:day\s*\d+|d\s*\d+|第\s*\d+\s*天|(?:周|星期)[一二三四五六日天末]|机动|待定|\d{4}-\d{2}-\d{2}|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\.?/i;

const describedOrdinal = /^(?:day\s*\d+|第\s*\d+\s*天)[\s\p{P}]+([^\s\p{P}].{0,11})$/iu;

export function dayLabel(text: string) {
  let weekday: number | null = null;
  let monday: string | null = null;
  let kind: 'ordinal' | 'weekday' | 'date' | 'standalone' | undefined;
  let rest = text.trim();
  if (!rest) return;
  while (rest) {
    const match = token.exec(rest)?.[0];
    if (!match) {
      const description = describedOrdinal.exec(text.trim())?.[1];
      if (!description) return;
      // A separated weekday in "DAY1：周一 腿日" is explicit. "周二减7.5" is a note.
      const prefix = token.exec(description)?.[0].replace(/\.$/, '');
      const written =
        prefix && /^(?:$|[\s\p{P}])/u.test(description.slice(prefix.length))
          ? dayHeader(prefix)
          : undefined;
      return written
        ? { ...written, kind: 'standalone' as const }
        : { weekday: null, monday: null, kind: 'ordinal' as const };
    }
    const header = dayHeader(match);
    if (/^\d/.test(match) && !header) return;
    if (kind || /^(?:机动|待定)/.test(match)) kind = 'standalone';
    else if (header?.monday) kind = 'date';
    else if (/^(?:d|第)/i.test(match)) kind = 'ordinal';
    else kind = 'weekday';
    weekday = header?.weekday ?? weekday;
    monday = header?.monday ?? monday;
    rest = rest.slice(match.length).trimStart();
  }
  return { weekday, monday, kind };
}

export const WEEK_LABEL = /^(?:week\s*\d+|w\s*\d+|第\s*\d+\s*周)$/i;
