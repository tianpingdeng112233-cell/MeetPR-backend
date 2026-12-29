import type { ErrorRequestHandler, Request } from 'express';
import type { Transaction } from 'kysely';
import type { Database } from '../../db/types';

export function targetsVersion(req: Request): number {
  const value = req.get('X-MeetPR-Targets') ?? '';
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 1;
}

export function supportsTargets(req: Request): boolean {
  return targetsVersion(req) >= 2;
}

export function supportsReferences(req: Request): boolean {
  return targetsVersion(req) >= 3;
}

export class TargetsRequireUpdate extends Error {}

export const targetsErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (!(error instanceof TargetsRequireUpdate)) {
    next(error);
    return;
  }
  res.status(409).json({ error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
};

// Check both ends, including a target with no sets of its own. A row key
// copied into another plan must never protect rows in this one.
export async function assertEditableReferences(
  trx: Transaction<Database>,
  req: Request,
  planId: string,
  exerciseIds: string[],
): Promise<void> {
  if (supportsReferences(req) || !exerciseIds.length) return;
  const rows = await trx
    .selectFrom('plan_exercises')
    .select('row_key')
    .where('id', 'in', exerciseIds)
    .execute();
  if (!rows.length) return;
  const protectedSet = await trx
    .selectFrom('plan_sets as ps')
    .innerJoin('plan_exercises as pe', 'pe.id', 'ps.plan_exercise_id')
    .innerJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
    .select('ps.id')
    .where('pd.plan_id', '=', planId)
    .where((eb) =>
      eb.or([
        eb(
          'ps.ref_row_key',
          'in',
          rows.map((row) => row.row_key),
        ),
        eb.and([
          eb('ps.plan_exercise_id', 'in', exerciseIds),
          eb.or([eb('ps.ref_row_key', 'is not', null), eb('ps.pct_lift', 'is not', null)]),
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (protectedSet) throw new TargetsRequireUpdate();
}

// The caller holds each exercise lock. Old editors rebuild a day from the
// first pair of bounds and cannot preserve a second target on range or BW.
export async function assertEditableTargets(
  trx: Transaction<Database>,
  req: Request,
  exerciseIds: string[],
): Promise<void> {
  if (supportsTargets(req) || exerciseIds.length === 0) return;
  const rows = await trx
    .selectFrom('plan_sets')
    .select([
      'plan_exercise_id',
      'load_mode',
      'weight_low',
      'weight_high',
      'target_pct',
      'target_rpe',
      'rir_target',
      'rpe_low',
      'rpe_high',
    ])
    .where('plan_exercise_id', 'in', exerciseIds)
    .execute();
  const bounds = new Map<string, string>();
  for (const set of rows) {
    if (
      (set.load_mode === 'bodyweight' || set.load_mode === 'weight_range') &&
      [set.target_rpe, set.target_pct, set.rir_target, set.rpe_low, set.rpe_high].some(
        (value) => value !== null,
      )
    ) {
      throw new TargetsRequireUpdate();
    }
    if (set.load_mode !== 'weight_range' && set.load_mode !== 'rpe_range') continue;
    const key = set.plan_exercise_id + '/' + set.load_mode;
    const pair = [set.weight_low, set.weight_high, set.rpe_low, set.rpe_high].join('/');
    const previous = bounds.get(key);
    if (previous !== undefined && previous !== pair) throw new TargetsRequireUpdate();
    bounds.set(key, pair);
  }
}

export function hasReferences(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  // Every editor row has a rowKey. Only a segment's reference selects a set.
  const reference = row.reference;
  return (
    row.ref_row_key != null ||
    row.ref_set_number != null ||
    row.pct_lift != null ||
    (reference !== null &&
      typeof reference === 'object' &&
      'rowKey' in reference &&
      typeof reference.rowKey === 'string' &&
      'setNumber' in reference &&
      typeof reference.setNumber === 'number') ||
    row.pctLift != null ||
    Object.values(row).some(hasReferences)
  );
}

function hasNewTargets(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (
    row.weightRange ||
    Array.isArray(row.mixedEfforts) ||
    (row.mode === 'rpe_range' && Array.isArray(row.perSet)) ||
    (row.mode === 'bodyweight' && row.intensity)
  )
    return true;
  if (
    (row.load_mode === 'bodyweight' || row.load_mode === 'weight_range') &&
    [row.target_rpe, row.target_pct, row.rir_target, row.rpe_low, row.rpe_high].some(
      (field) => field != null,
    )
  )
    return true;
  return Object.values(row).some(hasNewTargets);
}

// Serialize replacements even if no draft existed when this request began.
export async function lockEditableRevision(
  trx: Transaction<Database>,
  req: Request,
  planId: string,
): Promise<void> {
  await trx
    .selectFrom('plans')
    .select('id')
    .where('id', '=', planId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  await checkLockedRevision(trx, req, planId, 'edit');
}

// The caller already holds FOR UPDATE on the plan.
export async function checkLockedRevision(
  trx: Transaction<Database>,
  req: Request,
  planId: string,
  operation: 'edit' | 'delete',
): Promise<void> {
  if (supportsReferences(req)) return;
  const revision = await trx
    .selectFrom('plan_pending_revisions')
    .select('content')
    .where('plan_id', '=', planId)
    .executeTakeFirst();
  if (!revision) return;
  const content =
    typeof revision.content === 'string'
      ? (JSON.parse(revision.content) as unknown)
      : revision.content;
  if (
    hasReferences(content) ||
    (operation === 'edit' && !supportsTargets(req) && hasNewTargets(content))
  )
    throw new TargetsRequireUpdate();
}
