import type { ErrorRequestHandler, Request } from 'express';
import type { Transaction } from 'kysely';
import type { Database } from '../../db/types';

export function supportsTargets(req: Request): boolean {
  return req.get('X-MeetPR-Targets') === '2';
}

class TargetsRequireUpdate extends Error {}

export const targetsErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (!(error instanceof TargetsRequireUpdate)) {
    next(error);
    return;
  }
  res.status(409).json({ error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
};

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
  if (supportsTargets(req)) return;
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
  if (hasNewTargets(content)) throw new TargetsRequireUpdate();
}
