import { randomInt } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../../db/types';
import { VipError } from '../vip/pricing';
import { purchaseHistory } from './ledger';

const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
type DB = Kysely<Database>;
export async function ownCode(db: DB, user: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = await db
      .selectFrom('referral_codes')
      .select('code')
      .where('user_id', '=', user)
      .executeTakeFirst();
    if (current) return current.code;
    const code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
    if (await db.selectFrom('vip_coupons').select('id').where('code', '=', code).executeTakeFirst())
      continue;
    const created = await db
      .insertInto('referral_codes')
      .values({ user_id: user, code })
      .onConflict((oc) => oc.doNothing())
      .returning('code')
      .executeTakeFirst();
    if (created) return created.code;
  }
  throw new VipError('VIP_SERVICE_UNAVAILABLE', 503);
}
export async function findReferrer(db: DB, code: string) {
  if (!/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(code)) return;
  const row = await db
    .selectFrom('referral_codes as r')
    .innerJoin('users as u', 'u.id', 'r.user_id')
    .leftJoin('coach_profiles as c', 'c.user_id', 'r.user_id')
    .leftJoin('student_profiles as s', 's.user_id', 'r.user_id')
    .select(['r.user_id', 'u.role', 'c.display_name as coach', 's.display_name as student'])
    .where('r.code', '=', code)
    .executeTakeFirst();
  if (!row) return;
  const name = (row.role === 'coach' ? row.coach : row.student)?.trim();
  return { id: row.user_id, name: name === '' ? null : (name ?? null) };
}
export async function acceptReferral(
  trx: Transaction<Database>,
  coach: string,
  referrer: string,
  source: 'link' | 'code',
) {
  if (coach === referrer) throw new VipError('REFERRAL_OWN_CODE');
  const history = await purchaseHistory(trx, coach);
  if (history.referrer === referrer) return;
  if (history.referred) throw new VipError('REFERRAL_ALREADY_SET', 409);
  if (history.paid) throw new VipError('REFERRAL_ALREADY_PAID', 409);
  await trx
    .insertInto('referrals')
    .values({ coach_user_id: coach, referrer_user_id: referrer, source })
    .execute();
}
