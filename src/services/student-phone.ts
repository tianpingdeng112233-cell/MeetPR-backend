import { billingDay } from './coach-entitlements';
import { studentSmsMailer, type SendSmsAlert } from './mail';
import type { Logger } from '../logger';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../db/types';
import { BCRYPT_COST } from '../routes/auth/constants';
import { selfSignupRoles } from '../config';
import {
  CoachSignupError as PhoneError,
  type CoachSignupDeps,
  phoneDigest,
  prepareOtp,
  checkSendLimit,
  sendLockedOtp,
  lockOtp,
  checkOtp,
  consumeOtp,
} from './coach-signup';

export const studentPhonePattern = /^\+861\d{10}$/;
export const studentRoles = ['coached_student', 'self_train_student'] as const;
type Db = Kysely<Database>;
type Trx = Transaction<Database>;

export interface StudentSession {
  userId: string;
  iat: number;
}

export async function requireStudentSession(db: Db, { userId, iat }: StudentSession) {
  // Refresh rotates the JTI but preserves created_at. Allow five seconds of clock skew.
  const latest = new Date((iat + 5) * 1000);
  if (!Number.isFinite(latest.getTime())) throw new PhoneError(401, 'AUTH_INVALID_TOKEN');
  const session = await db
    .selectFrom('sessions')
    .select('id')
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where('created_at', '<=', latest)
    .executeTakeFirst();
  if (!session) throw new PhoneError(401, 'AUTH_INVALID_TOKEN');
}

function nonCoachByPhone(db: Db, phone: string) {
  return db
    .selectFrom('users')
    .select(['id', 'role'])
    .where('role', '!=', 'coach')
    .where('phone', '=', phone)
    .executeTakeFirst();
}
function phoneConflict(error: unknown): never {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === '23505' &&
    (!('constraint' in error) || error.constraint === 'users_phone_role_key')
  ) {
    throw new PhoneError(409, 'STUDENT_PHONE_TAKEN');
  }
  throw error;
}

async function available(trx: Db, phone: string) {
  if (await nonCoachByPhone(trx, phone)) throw new PhoneError(409, 'STUDENT_PHONE_TAKEN');
}

type SmsRequest =
  | { purpose: 'login' | 'register' | 'reset'; phone: string }
  | { purpose: 'bind' | 'change'; phone: string; userId: string }
  | { purpose: 'current'; userId: string };

async function linkAccount(
  trx: Db,
  userId: string,
  purpose: 'bind' | 'change' | 'current',
  lock: boolean,
) {
  const user = await trx
    .selectFrom('users')
    .select(['id', 'phone', 'password_hash', 'password_set'])
    .where('id', '=', userId)
    .where('role', 'in', studentRoles)
    .$if(lock, (q) => q.forUpdate())
    .executeTakeFirst();
  if (!user) throw new PhoneError(401, 'AUTH_INVALID_TOKEN');
  if (purpose === 'bind' && user.phone) throw new PhoneError(409, 'PHONE_ALREADY_BOUND');
  if (purpose !== 'bind' && !user.phone) throw new PhoneError(409, 'PHONE_NOT_BOUND');
  return user;
}

export interface StudentPhoneDeps extends CoachSignupDeps {
  logger: Logger;
  sendSmsAlert?: SendSmsAlert | undefined;
}

async function smsTarget(db: Db, input: SmsRequest) {
  const account =
    'userId' in input ? await linkAccount(db, input.userId, input.purpose, false) : null;
  const phone = input.purpose === 'current' ? account?.phone : input.phone;
  if (!phone) throw new PhoneError(409, 'PHONE_NOT_BOUND');
  if (!studentPhonePattern.test(phone)) throw new PhoneError(422, 'VALIDATION_ERROR');
  if (input.purpose === 'login' || input.purpose === 'reset') {
    const owner = await nonCoachByPhone(db, phone);
    if (!owner || owner.role === 'admin') throw new PhoneError(404, 'STUDENT_NOT_FOUND');
    return { phone, accountId: owner.id };
  }
  if (input.purpose !== 'current') await available(db, phone);
  return { phone, accountId: account?.id ?? null };
}

async function reserveDailyQuota(db: Db, cap: number) {
  const day = billingDay();
  // Initialize the day independently. Only the conditional UPDATE spends a slot.
  await db
    .insertInto('student_sms_daily')
    .values({ day })
    .onConflict((oc) => oc.column('day').doNothing())
    .execute();
  const quota = await db
    .updateTable('student_sms_daily')
    .set((eb) => ({ sent: eb('sent', '+', 1) }))
    .where('day', '=', day)
    .where('sent', '<', cap)
    .returning('sent')
    .executeTakeFirst();
  if (!quota) throw new PhoneError(429, 'SMS_RATE_LIMITED');
  return { day, sent: quota.sent };
}

async function notifyDailyQuota(deps: StudentPhoneDeps, day: string, sent: number, cap: number) {
  const to = deps.config.REPORT_NOTIFY_EMAIL;
  if (!to) return;
  // A failed send may free the same slot again. Claim each alert exactly once.
  for (const [marker, threshold] of [
    ['alerted_at', Math.ceil(cap * 0.8)],
    ['cap_alerted_at', cap],
  ] as const) {
    if (sent < threshold) continue;
    try {
      const claimed = await deps.db
        .updateTable('student_sms_daily')
        .set({ [marker]: new Date() })
        .where('day', '=', day)
        .where(marker, 'is', null)
        .where('sent', '>=', threshold)
        .returning('sent')
        .executeTakeFirst();
      if (claimed) await (deps.sendSmsAlert ?? studentSmsMailer(deps.config))(to, threshold);
    } catch {
      deps.logger.warn({ sent }, 'student_sms_alert_failed');
    }
  }
}

function requireStudentSignup(deps: CoachSignupDeps) {
  if (!selfSignupRoles(deps.config).has('coached_student'))
    throw new PhoneError(403, 'AUTH_REGISTRATION_DISABLED');
}

export async function requestStudentOtp(deps: StudentPhoneDeps, input: SmsRequest) {
  if (input.purpose === 'register') requireStudentSignup(deps);
  const { db } = deps;
  const cap = deps.config.STUDENT_SMS_DAILY_CAP ?? 500;
  const { phone } = await smsTarget(db, input);
  const digest = phoneDigest(deps.config, phone);
  const previous = await db
    .selectFrom('coach_signup_otps')
    .select(['send_day', 'daily_count', 'last_sent_at'])
    .where('phone_digest', '=', digest)
    .executeTakeFirst();
  if (previous) checkSendLimit(previous);

  // No pool checkout inside the OTP transaction, even with max=1. Recheck
  // eligibility under the number lock after the independent reservation.
  const { day, sent } = await reserveDailyQuota(db, cap);
  const delivery = { accepted: false };
  try {
    await db.transaction().execute(async (trx) => {
      const row = await prepareOtp(trx, digest);
      const target = await smsTarget(trx, input);
      if (target.phone !== phone) throw new PhoneError(409, 'PHONE_NOT_BOUND');
      await sendLockedOtp(
        trx,
        deps,
        row,
        phone,
        `student_${input.purpose}`,
        target.accountId,
        () => {
          delivery.accepted = true;
        },
      );
    });
  } finally {
    // A provider success still costs a slot if persisting the OTP later fails.
    if (!delivery.accepted) {
      await db
        .updateTable('student_sms_daily')
        .set((eb) => ({ sent: eb('sent', '-', 1) }))
        .where('day', '=', day)
        .execute();
    } else {
      await notifyDailyQuota(deps, day, sent, cap);
    }
  }
}

type LinkRequest = { phone: string; code: string } & (
  | { purpose: 'bind' }
  | { purpose: 'change'; password?: string | undefined; currentCode?: string | undefined }
);
export async function linkPhone(
  deps: CoachSignupDeps,
  session: StudentSession,
  input: LinkRequest,
) {
  const { userId } = session;
  const { phone, code, purpose } = input;
  const digest = phoneDigest(deps.config, phone);
  const otpError = await deps.db.transaction().execute(async (trx) => {
    const user = await linkAccount(trx, userId, purpose, true);
    // Password rotation takes the same user lock before revoking sessions.
    await requireStudentSession(trx, session);
    const row = await lockOtp(trx, digest);
    await available(trx, phone);
    if (
      row?.account_id !== userId ||
      !(await checkOtp(trx, deps.config, row, phone, `student_${purpose}`, code))
    )
      return 'INVALID_OTP';
    if (input.purpose === 'change') {
      if (user.password_set) {
        if (!input.password || !(await bcrypt.compare(input.password, user.password_hash)))
          throw new PhoneError(403, 'PASSWORD_MISMATCH');
      } else {
        if (!user.phone || !input.currentCode) return 'INVALID_OTP';
        const currentDigest = phoneDigest(deps.config, user.phone);
        const current = await lockOtp(trx, currentDigest);
        if (
          current?.account_id !== userId ||
          !(await checkOtp(
            trx,
            deps.config,
            current,
            user.phone,
            'student_current',
            input.currentCode,
          ))
        )
          return 'INVALID_CURRENT_OTP';
        await consumeOtp(trx, currentDigest);
      }
    }
    const updated = await trx
      .updateTable('users')
      .set({ phone, phone_verified_at: new Date(), updated_at: new Date() })
      .where('id', '=', userId)
      .where('phone', user.phone === null ? 'is' : '=', user.phone)
      .returning('id')
      .executeTakeFirst()
      .catch(phoneConflict);
    if (!updated)
      throw new PhoneError(409, purpose === 'bind' ? 'PHONE_ALREADY_BOUND' : 'PHONE_NOT_BOUND');
    await consumeOtp(trx, digest);
    return null;
  });
  // Commit the failed attempt against the right number before reporting it.
  if (otpError) throw new PhoneError(422, otpError);
}

interface Student {
  id: string;
  phone: string | null;
  role: Database['users']['role'];
  created_at: Date;
}

export async function verifyStudent<T>(
  deps: CoachSignupDeps,
  phone: string,
  code: string,
  purpose: 'student_login' | 'student_reset',
  action: (trx: Trx, user: Student) => Promise<T>,
) {
  const digest = phoneDigest(deps.config, phone);
  const result = await deps.db.transaction().execute(async (trx) => {
    const user = await trx
      .selectFrom('users')
      .select(['id', 'phone', 'role', 'created_at', 'suspended_at'])
      .where('role', 'in', studentRoles)
      .where('phone', '=', phone)
      .forUpdate()
      .executeTakeFirst();
    if (!user) throw new PhoneError(404, 'STUDENT_NOT_FOUND');
    const row = await lockOtp(trx, digest);
    if (
      row?.account_id !== user.id ||
      !(await checkOtp(trx, deps.config, row, phone, purpose, code))
    )
      return null;
    if (purpose === 'student_login' && user.suspended_at)
      throw new PhoneError(403, 'ACCOUNT_SUSPENDED');
    await consumeOtp(trx, digest);
    await trx
      .updateTable('users')
      .set({ phone_verified_at: new Date() })
      .where('id', '=', user.id)
      .execute();
    return action(trx, user);
  });
  if (!result) throw new PhoneError(422, 'INVALID_OTP');
  return result;
}

export async function registerStudent<T>(
  deps: CoachSignupDeps,
  phone: string,
  code: string,
  timezone: string,
  issue: (trx: Trx, user: Student) => Promise<T>,
) {
  requireStudentSignup(deps);
  const digest = phoneDigest(deps.config, phone);
  const result = await deps.db.transaction().execute(async (trx) => {
    const row = await lockOtp(trx, digest);
    await available(trx, phone);
    if (!(await checkOtp(trx, deps.config, row, phone, 'student_register', code))) return null;
    const user = await trx
      .insertInto('users')
      .values({
        phone,
        role: 'coached_student',
        timezone,
        password_hash: await bcrypt.hash(randomBytes(32).toString('hex'), BCRYPT_COST),
        password_set: false,
        phone_verified_at: new Date(),
      })
      .returning(['id', 'phone', 'role', 'created_at'])
      .executeTakeFirstOrThrow()
      .catch(phoneConflict);
    await consumeOtp(trx, digest);
    return issue(trx, user);
  });
  if (!result) throw new PhoneError(422, 'INVALID_OTP');
  return result;
}

export async function setFirstPassword(
  deps: CoachSignupDeps,
  session: StudentSession,
  password: string,
) {
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  await deps.db.transaction().execute(async (trx) => {
    await trx
      .selectFrom('users')
      .select('id')
      .where('id', '=', session.userId)
      .forUpdate()
      .executeTakeFirst();
    await requireStudentSession(trx, session);
    const user = await trx
      .updateTable('users')
      .set({ password_hash: hash, password_set: true, updated_at: new Date() })
      .where('id', '=', session.userId)
      .where('role', 'in', studentRoles)
      .where('password_set', '=', false)
      .returning('id')
      .executeTakeFirst();
    if (!user) throw new PhoneError(409, 'PASSWORD_ALREADY_SET');
  });
}
