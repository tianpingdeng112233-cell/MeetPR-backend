import { latestShiftByDay, plannedDate } from '../domain/plan-calendar';
import { localCalendarDate, normalizeDateOnly } from '../utils/date';
import { createHash } from 'node:crypto';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { warmupsForDay, type WarmupOverrides, type WarmupContent } from '../domain/warmups';
import type { Database, WarmupTemplatesTable } from '../db/types';
import { canonicalAttribute } from '../routes/exercises/adoption';
import type { WarmupTemplateInput } from '../routes/plans/schemas';

type Db = Kysely<Database>;
type Template = Selectable<WarmupTemplatesTable>;

export async function exerciseNames(db: Db, coachId: string, templates: WarmupTemplateInput[]) {
  const ids = new Set(
    templates.flatMap((row) =>
      row.content.items.flatMap((item) => (item.kind === 'exercise' ? [item.exercise_id] : [])),
    ),
  );
  const rows = !ids.size
    ? []
    : await db
        .selectFrom('exercises')
        .leftJoin('exercises as canonical', 'canonical.id', 'exercises.canonical_exercise_id')
        .select(['exercises.id', 'exercises.name', canonicalAttribute('name_en').as('name_en')])
        .where('exercises.id', 'in', [...ids])
        .where((eb) =>
          eb.or([
            eb('exercises.created_by_coach_id', 'is', null),
            eb('exercises.created_by_coach_id', '=', coachId),
          ]),
        )
        .execute();
  return new Map(rows.map(({ id, name, name_en }) => [id, { name, name_en }]));
}

export async function templateDetails(db: Db, coachId: string, rows: Template[]) {
  const names = await exerciseNames(db, coachId, rows);
  return rows.map(({ id, name, families, created_at, updated_at, content }) => ({
    id,
    name,
    families,
    created_at,
    updated_at,
    content: {
      items: content.items.map((item) =>
        item.kind === 'heading' ? item : { ...item, ...names.get(item.exercise_id) },
      ),
    },
  }));
}

export async function liveTemplates(db: Db, coachId: string) {
  const rows = await db
    .selectFrom('warmup_templates')
    .selectAll()
    .where('coach_id', '=', coachId)
    .where('deleted_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return templateDetails(db, coachId, rows);
}

export function supportsWarmup(caps: string | undefined) {
  return caps?.split(',').some((cap) => cap.trim() === 'warmup') ?? false;
}

interface Day {
  id: string;
  is_rest: boolean;
  is_placeholder: boolean;
}

// History includes imported/system rows and student-added exercises attached
// directly to a day. Neither a completion nor an old log can be backfilled.
async function history(db: Db, ids: string[]) {
  const completed = await db
    .selectFrom('plan_day_completions')
    .select('plan_day_id')
    .where('plan_day_id', 'in', ids)
    .execute();
  const planned = await db
    .selectFrom('set_logs as l')
    .innerJoin('plan_exercises as e', 'e.id', 'l.plan_exercise_id')
    .select('e.plan_day_id')
    .distinct()
    .where('e.plan_day_id', 'in', ids)
    .execute();
  const added = await db
    .selectFrom('set_logs')
    .select('plan_day_id')
    .distinct()
    .where('plan_day_id', 'in', ids)
    .execute();
  return new Set([...completed, ...planned, ...added].map((row) => row.plan_day_id));
}

async function exerciseFamilies(db: Db, ids: string[]) {
  const families = new Map<string, (string | null)[]>();
  if (!ids.length) return families;
  const exercises = await db
    .selectFrom('plan_exercises as e')
    .innerJoin('exercises', 'exercises.id', 'e.exercise_id')
    .leftJoin('exercises as canonical', 'canonical.id', 'exercises.canonical_exercise_id')
    .select(['e.plan_day_id', canonicalAttribute('main_lift_family').as('family')])
    .where('e.plan_day_id', 'in', ids)
    .execute();
  for (const row of exercises) {
    const values = families.get(row.plan_day_id) ?? [];
    values.push(row.family);
    families.set(row.plan_day_id, values);
  }
  return families;
}

async function dayStates(db: Db, days: Day[]) {
  const ids = days.map((day) => day.id);
  if (!ids.length) return [];
  const started = await history(db, ids);
  const rows = await db
    .selectFrom('plan_day_warmups')
    .selectAll()
    .where('plan_day_id', 'in', ids)
    .execute();
  const byDay = new Map(rows.map((row) => [row.plan_day_id, row]));
  return days.map((day) => {
    const row = byDay.get(day.id);
    return {
      day,
      overrides: row?.overrides ?? null,
      frozen: row?.frozen ?? null,
      doneAt: row?.done_at ?? null,
      locked: row?.frozen != null || started.has(day.id),
    };
  });
}

async function resolveDays(db: Db, coachId: string | null, days: Day[], includeLive: boolean) {
  const states = await dayStates(db, days);
  const liveIds = states.filter((s) => !s.locked).map((s) => s.day.id);
  const templates =
    includeLive && coachId && liveIds.length ? await liveTemplates(db, coachId) : [];
  const families = await exerciseFamilies(db, templates.length ? liveIds : []);
  const available = templates.map(({ id, families, name, content }) => ({
    id,
    families,
    content: { name, items: content.items },
  }));
  return states.map((state) => {
    const { day, overrides, frozen } = state;
    const contents =
      frozen ??
      warmupsForDay(
        available,
        { ...day, exercise_families: families.get(day.id) ?? [] },
        overrides,
      ).map(({ content }) => content);
    return { ...state, contents };
  });
}

function warmupReference(
  dictionary: Record<string, WarmupContent>,
  contents: WarmupContent[],
  doneAt: Date | null,
  hashes = new Map<WarmupContent, string>(),
) {
  if (!contents.length) return null;
  const keys = contents.map((content) => {
    const known = hashes.get(content);
    if (known) return known;
    // Use fixed field order across live objects and PostgreSQL JSONB round trips.
    const json = JSON.stringify(content, [
      'name',
      'items',
      'kind',
      'text',
      'exercise_id',
      'name_en',
      'volume',
      'note',
    ]);
    const key = createHash('sha256').update(json).digest('hex').slice(0, 24);
    hashes.set(content, key);
    dictionary[key] = content;
    return key;
  });
  return { keys, done_at: doneAt?.toISOString() ?? null };
}

export async function planWarmups(
  db: Db,
  coachId: string | null,
  days: Day[],
  studentView: boolean,
) {
  const warmup_contents: Record<string, WarmupContent> = {};
  const hashes = new Map<WarmupContent, string>();
  const states = await resolveDays(db, coachId, days, studentView);
  const byDay = new Map(
    states.map((state) => [
      state.day.id,
      {
        warmup: warmupReference(warmup_contents, state.contents, state.doneAt, hashes),
        ...(!studentView && { warmup_frozen: state.locked, warmup_overrides: state.overrides }),
      },
    ]),
  );
  return { warmup_contents, byDay };
}

// All writers hold the plan and then the day lock. Resolve before writing
// logs (including fills), persist only after the triggering write succeeds.
export async function pendingWarmup(db: Transaction<Database>, coachId: string | null, day: Day) {
  const [state] = await resolveDays(db, coachId, [day], true);
  return state && !state.locked && state.contents.length ? state.contents : undefined;
}

export async function freezeWarmup(
  db: Transaction<Database>,
  dayId: string,
  contents: WarmupContent[],
) {
  const snapshot = { frozen: JSON.stringify(contents), frozen_at: new Date() };
  await db
    .insertInto('plan_day_warmups')
    .values({ plan_day_id: dayId, ...snapshot })
    .onConflict((oc) =>
      oc.column('plan_day_id').doUpdateSet(snapshot).where('plan_day_warmups.frozen', 'is', null),
    )
    .execute();
}

export async function completeWarmup(db: Transaction<Database>, coachId: string | null, day: Day) {
  const [state] = await resolveDays(db, coachId, [day], true);
  if (!state?.contents.length) return null;
  if (!state.frozen) await freezeWarmup(db, day.id, state.contents);
  const row = await db
    .updateTable('plan_day_warmups')
    .set({ done_at: sql<Date>`coalesce(done_at, now())` })
    .where('plan_day_id', '=', day.id)
    .returning(['frozen', 'done_at'])
    .executeTakeFirstOrThrow();
  const warmup_contents: Record<string, WarmupContent> = {};
  return {
    warmup: warmupReference(warmup_contents, row.frozen ?? [], row.done_at),
    warmup_contents,
  };
}

// Missing or deleted references remain valid so that restore can revive them.
export async function validWarmupReferences(
  db: Db,
  coachId: string,
  changes: { warmup_overrides?: WarmupOverrides | null | undefined }[],
) {
  const ids = new Set(
    changes.flatMap(({ warmup_overrides: value }) =>
      value ? [...value.added, ...value.removed, ...(value.order ?? [])] : [],
    ),
  );
  if (!ids.size) return true;
  const foreign = await db
    .selectFrom('warmup_templates')
    .select('id')
    .where('id', 'in', [...ids])
    .where('coach_id', '!=', coachId)
    .executeTakeFirst();
  return !foreign;
}

export async function applyWarmupOverrides(
  db: Transaction<Database>,
  changes: Map<string, WarmupOverrides | null>,
) {
  if (!changes.size) return;
  const days = await db
    .selectFrom('plan_days')
    .select(['id', 'is_rest', 'is_placeholder'])
    .where('id', 'in', [...changes.keys()])
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const { day, locked } of await dayStates(db, days)) {
    if (locked) continue;
    const value = changes.get(day.id);
    if (!value) {
      await db
        .deleteFrom('plan_day_warmups')
        .where('plan_day_id', '=', day.id)
        .where('frozen', 'is', null)
        .execute();
      continue;
    }
    const overrides = JSON.stringify(value);
    await db
      .insertInto('plan_day_warmups')
      .values({ plan_day_id: day.id, overrides })
      .onConflict((oc) =>
        oc
          .column('plan_day_id')
          .doUpdateSet({ overrides })
          .where('plan_day_warmups.frozen', 'is', null),
      )
      .execute();
  }
}

// Use the same shift precedence and positional dates as the plan tree, in
// bulk across the roster. A plan's nominal end can precede a shifted day.
export async function warmupUsage(db: Db, coachId: string, templateId: string) {
  const template = await db
    .selectFrom('warmup_templates')
    .select(['id', 'families', 'deleted_at'])
    .where('id', '=', templateId)
    .where('coach_id', '=', coachId)
    .executeTakeFirst();
  if (!template) return;
  if (template.deleted_at) return 0;
  const coach = await db
    .selectFrom('users')
    .select('timezone')
    .where('id', '=', coachId)
    .executeTakeFirstOrThrow();
  const today = localCalendarDate(new Date(), coach.timezone);
  const query = db
    .selectFrom('plans as p')
    .innerJoin('plan_days as d', 'd.plan_id', 'p.id')
    .where('p.coach_id', '=', coachId)
    .where('p.status', '=', 'published');
  const days = await query
    .selectAll('d')
    .select('p.start_date')
    .where('d.is_rest', '=', false)
    .where('d.is_placeholder', '=', false)
    .execute();
  const shifts = await query
    .innerJoin('plan_day_shifts as s', 's.plan_day_id', 'd.id')
    .selectAll('s')
    .execute();
  const latest = latestShiftByDay(shifts.map((row) => ({ ...row, seq: Number(row.seq) })));
  const upcoming = days.filter((day) => {
    const shift = latest.get(day.id);
    return (
      (shift
        ? normalizeDateOnly(shift.shifted_to_date)
        : plannedDate(day.start_date, day.week_number, day.day_of_week)) >= today
    );
  });
  let count = 0;
  for (let start = 0; start < upcoming.length; start += 500) {
    const states = await dayStates(db, upcoming.slice(start, start + 500));
    const eligible = states.filter((state) => !state.locked);
    const families = await exerciseFamilies(
      db,
      eligible.map((state) => state.day.id),
    );
    for (const { day, overrides } of eligible)
      count += warmupsForDay(
        [template],
        { ...day, exercise_families: families.get(day.id) ?? [] },
        overrides,
      ).length;
  }
  return count;
}
