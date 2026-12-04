import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Config } from '../config';
import { WEB_LOGIN_ROLES, type Database } from '../db/types';
import { billingDay, trialPhoneDigest } from './coach-entitlements';
import { sendOtp } from './sms';
import { normalizeDateOnly } from '../utils/date';

export interface CoachSignupDeps {
  db: Kysely<Database>;
  config: Config;
  sendOtp?: typeof sendOtp | undefined;
}
export type SmsPurpose = 'register' | 'login' | 'reset' | 'bind';
export class CoachSignupError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}

const codeHash = (config: Config, phone: string, purpose: SmsPurpose, code: string) =>
  createHmac('sha256', config.JWT_REFRESH_SECRET)
    .update(`coach-signup:${phone}:${purpose}:${code}`)
    .digest('hex');

async function coachForPurpose(trx: Transaction<Database>, phone: string, purpose: SmsPurpose) {
  const coach = await trx
    .selectFrom('users')
    .select('id')
    .where('phone', '=', phone)
    .where('role', 'in', purpose === 'login' ? WEB_LOGIN_ROLES : ['coach'])
    .orderBy(sql`(role = 'coach')`, 'desc')
    .executeTakeFirst();
  if (coach && (purpose === 'register' || purpose === 'bind'))
    throw new CoachSignupError(409, 'COACH_PHONE_TAKEN');
  if (!coach && (purpose === 'login' || purpose === 'reset'))
    throw new CoachSignupError(404, 'COACH_NOT_FOUND');
  return coach;
}

export async function requestCoachOtp(deps: CoachSignupDeps, phone: string, purpose: SmsPurpose) {
  const key = deps.config.TRIAL_LEDGER_KEY;
  if (!key) throw new Error('Missing trial key');
  const digest = trialPhoneDigest(phone, key);
  return deps.db.transaction().execute(async (trx) => {
    await trx
      .insertInto('coach_signup_otps')
      .values({ phone_digest: digest })
      .onConflict((oc) => oc.column('phone_digest').doNothing())
      .execute();
    const row = await trx
      .selectFrom('coach_signup_otps')
      .selectAll()
      .where('phone_digest', '=', digest)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const coach = await coachForPurpose(trx, phone, purpose);
    const now = new Date();
    const day = billingDay(now);
    const count = row.send_day && normalizeDateOnly(row.send_day) === day ? row.daily_count : 0;
    if (count >= 10 || (row.last_sent_at && now.getTime() - row.last_sent_at.getTime() < 60000)) {
      throw new CoachSignupError(429, 'SMS_RATE_LIMITED');
    }
    let code: string;
    try {
      code = await (deps.sendOtp ?? sendOtp)(phone, deps.config);
      if (!/^\d{6}$/.test(code)) throw new Error('Invalid provider response');
    } catch {
      throw new CoachSignupError(502, 'SMS_SEND_FAILED');
    }
    const sent = new Date();
    const sentDay = billingDay(sent);
    await trx
      .updateTable('coach_signup_otps')
      .set({
        purpose,
        account_id: coach?.id ?? null,
        code_hash: codeHash(deps.config, phone, purpose, code),
        last_sent_at: sent,
        expires_at: new Date(sent.getTime() + 300000),
        attempts: 0,
        send_day: sentDay,
        daily_count: sentDay === day ? count + 1 : 1,
      })
      .where('phone_digest', '=', digest)
      .execute();
    if (purpose !== 'register') return;
    const used = await trx
      .selectFrom('coach_trial_ledger')
      .select('phone_digest')
      .where('phone_digest', '=', digest)
      .executeTakeFirst();
    return { trialAvailable: !used };
  });
}

export async function withCoachOtp<T>(
  deps: CoachSignupDeps,
  phone: string,
  purpose: SmsPurpose,
  code: string,
  action: (trx: Transaction<Database>, accountId: string | null, phoneDigest: string) => Promise<T>,
): Promise<T> {
  const key = deps.config.TRIAL_LEDGER_KEY;
  if (!key) throw new Error('Missing trial key');
  const digest = trialPhoneDigest(phone, key);
  const result = await deps.db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('coach_signup_otps')
      .selectAll()
      .where('phone_digest', '=', digest)
      .forUpdate()
      .executeTakeFirst();
    // Check ownership after acquiring the same lock as concurrent registrations
    // and binds, including when the winning request has already consumed the OTP.
    if (purpose === 'register' || purpose === 'bind') await coachForPurpose(trx, phone, purpose);
    if (
      !row?.code_hash ||
      row.purpose !== purpose ||
      !row.expires_at ||
      row.expires_at.getTime() <= Date.now() ||
      row.attempts >= 5
    )
      return null;
    if (
      !timingSafeEqual(
        Buffer.from(row.code_hash, 'hex'),
        Buffer.from(codeHash(deps.config, phone, purpose, code), 'hex'),
      )
    ) {
      // Commit a failed attempt even though the HTTP request will be rejected.
      await trx
        .updateTable('coach_signup_otps')
        .set({ attempts: row.attempts + 1 })
        .where('phone_digest', '=', digest)
        .execute();
      return null;
    }
    await trx
      .updateTable('coach_signup_otps')
      .set({ code_hash: null, expires_at: null })
      .where('phone_digest', '=', digest)
      .execute();
    return { value: await action(trx, row.account_id, digest) };
  });
  if (!result) throw new CoachSignupError(422, 'INVALID_OTP');
  return result.value;
}
