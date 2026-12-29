import type { Kysely, Selectable, Transaction } from 'kysely';
import type { Database, SelfTrainProfilesTable } from '../../db/types';

export type Profile = Selectable<SelfTrainProfilesTable>;
export class SelfTrainError extends Error {
  constructor(
    readonly status: number,
    code: string,
    readonly current?: unknown,
  ) {
    super(code);
  }
}

export function write<T>(
  db: Kysely<Database>,
  user: string,
  mutate: (trx: Transaction<Database>, profile: Profile) => Promise<T>,
  operation: 'content' | 'mode' = 'content',
) {
  return db.transaction().execute(async (trx) => {
    // Account deletion takes users before cascading to the profile and workouts.
    // Mode must serialize with automatic 1RM eligibility, even before a profile exists.
    const ownerQuery = trx.selectFrom('users').select('id').where('id', '=', user);
    const owner = await (
      operation === 'mode' ? ownerQuery.forNoKeyUpdate() : ownerQuery.forKeyShare()
    ).executeTakeFirst();
    if (!owner) throw new SelfTrainError(404, 'SELF_NOT_FOUND');
    await trx
      .insertInto('self_train_profiles')
      .values({ user_id: user })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .execute();
    const profile = await trx
      .selectFrom('self_train_profiles')
      .selectAll()
      .where('user_id', '=', user)
      .forUpdate()
      .executeTakeFirstOrThrow();
    return mutate(trx, profile);
  });
}

export function checkOwner(row: { user_id: string } | undefined, user: string) {
  if (row && row.user_id !== user) throw new SelfTrainError(404, 'SELF_NOT_FOUND');
}
