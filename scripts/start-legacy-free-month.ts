import { sql, type Kysely } from 'kysely';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import type { Database } from '../src/db/types';
import {
  changeEntitlement,
  entitlementRow,
  lockCoach,
  nextCalendarMonth,
} from '../src/services/coach-entitlements';
import { isIsoCalendarDate } from '../src/utils/date';

export function parseLegacyArgs(args: string[]) {
  const launches = args.filter((a) => a.startsWith('--launch='));
  const launch = launches[0]?.slice('--launch='.length);
  if (
    launches.length !== 1 ||
    !launch ||
    !isIsoCalendarDate(launch) ||
    args.some((a) => a !== launches[0] && a !== '--apply')
  )
    throw new Error('Expected --launch=YYYY-MM-DD [--apply]');
  return { launch, apply: args.includes('--apply') };
}
// Include manual grants subsequently cleared by support.
function previousGrants(db: Kysely<Database>) {
  return db
    .selectFrom('coach_entitlement_events')
    .select('coach_user_id')
    .where((eb) =>
      eb.or([
        eb('kind', '=', 'legacy_backfill'),
        sql<boolean>`"before"->>'legacy_free_until' IS NOT NULL`,
        sql<boolean>`"after"->>'legacy_free_until' IS NOT NULL`,
      ]),
    );
}
export async function startLegacyFreeMonth(
  db: Kysely<Database>,
  { launch, apply }: ReturnType<typeof parseLegacyArgs>,
) {
  const until = nextCalendarMonth(launch);
  const coaches = await db
    .selectFrom('users as u')
    .leftJoin('coach_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('coach_entitlements as e', 'e.coach_user_id', 'u.id')
    .select(['u.id', 'p.display_name'])
    .where('u.role', '=', 'coach')
    .where('u.created_at', '<', new Date(launch + 'T00:00:00+08:00'))
    .where('e.legacy_free_until', 'is', null)
    .where('u.id', 'not in', previousGrants(db))
    .orderBy('u.id')
    .execute();
  if (!apply) return coaches;
  const changed = [];
  for (const coach of coaches) {
    const wrote = await db.transaction().execute(async (trx) => {
      if (!(await lockCoach(trx, coach.id))) return false;
      const before = await entitlementRow(trx, coach.id);
      if (before?.legacy_free_until) return false;
      const recorded = await previousGrants(trx)
        .where('coach_user_id', '=', coach.id)
        .executeTakeFirst();
      if (recorded) return false;
      await changeEntitlement(
        trx,
        coach.id,
        before,
        { legacy_free_until: until },
        'legacy_backfill',
        null,
        null,
      );
      return true;
    });
    if (wrote) changed.push(coach);
  }
  return changed;
}
async function main() {
  const options = parseLegacyArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const db = createDb(createPool(process.env.DATABASE_URL, {}, process.env.DATABASE_CA_CERT));
  try {
    const coaches = await startLegacyFreeMonth(db, options);
    console.log(
      JSON.stringify({ mode: options.apply ? 'apply' : 'dry-run', count: coaches.length, coaches }),
    );
  } finally {
    await db.destroy();
  }
}
if (require.main === module)
  void main().catch(() => {
    console.error('Legacy free month failed. Expected --launch=YYYY-MM-DD [--apply].');
    process.exitCode = 1;
  });
