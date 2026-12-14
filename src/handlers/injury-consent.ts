import { sql, type Kysely, type SqlBool, type Transaction } from 'kysely';

import type { Database, InjuryArea, InjuryConsentPlatform } from '../db/types';

interface InjuryFields {
  injury_consent_at: Date | null;
  injury_areas: InjuryArea[] | null;
  injury_notes: string | null;
}

export function injuryConsentStatus(row: InjuryFields) {
  if (row.injury_consent_at) return 'granted';
  return row.injury_notes || row.injury_areas?.length ? 'pending' : 'none';
}

export function coachInjuryFields(
  row: InjuryFields & { has_live_bond: SqlBool },
  enforced: boolean,
) {
  if (enforced && (!row.has_live_bond || injuryConsentStatus(row) !== 'granted'))
    return { injury_areas: [], injury_notes: null };
  return { injury_areas: row.injury_areas, injury_notes: row.injury_notes };
}

// Serialize with weight writers (FOR UPDATE) while allowing the onboarding_uploads FK's KEY SHARE.
async function lockConsentUser(trx: Transaction<Database>, userId: string) {
  await trx
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
}

export async function grantInjuryConsent(
  db: Kysely<Database>,
  userId: string,
  grant: { notice_version: string; platform: InjuryConsentPlatform },
) {
  await db.transaction().execute(async (trx) => {
    await lockConsentUser(trx, userId);
    // A student may grant before the first wizard save.
    await trx
      .insertInto('student_onboarding_profiles')
      .values({ user_id: userId })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .execute();

    // Only the request that transitions the row to granted may append an event.
    const changed = await trx
      .updateTable('student_onboarding_profiles')
      .set({
        injury_consent_at: sql<Date>`now()`,
        injury_consent_version: grant.notice_version,
        injury_consent_platform: grant.platform,
        updated_at: sql<Date>`now()`,
      })
      .where('user_id', '=', userId)
      .where('injury_consent_at', 'is', null)
      .returning('user_id')
      .executeTakeFirst();
    if (!changed) return;

    await trx
      .insertInto('injury_consent_events')
      .values({ user_id: userId, action: 'grant', ...grant })
      .execute();
  });
}

export async function clearInjuryConsent(
  db: Kysely<Database>,
  userId: string,
  reason: 'withdraw' | 'reject',
) {
  await db.transaction().execute(async (trx) => {
    await lockConsentUser(trx, userId);
    const row = await trx
      .selectFrom('student_onboarding_profiles')
      .select([
        'injury_areas',
        'injury_notes',
        'injury_consent_at',
        'injury_consent_version',
        'injury_consent_platform',
      ])
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || injuryConsentStatus(row) === 'none') return;

    await trx
      .updateTable('student_onboarding_profiles')
      .set({
        injury_areas: [],
        injury_notes: null,
        injury_consent_at: null,
        injury_consent_version: null,
        injury_consent_platform: null,
        updated_at: sql<Date>`now()`,
      })
      .where('user_id', '=', userId)
      .execute();
    await trx
      .insertInto('injury_consent_events')
      .values({
        user_id: userId,
        action: reason,
        notice_version: row.injury_consent_version,
        platform: row.injury_consent_platform,
      })
      .execute();
  });
}
