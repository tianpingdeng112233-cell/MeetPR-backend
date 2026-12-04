import { createHmac } from 'node:crypto';
import type { Kysely, Selectable, Transaction, Updateable } from 'kysely';
import type { CoachEntitlementsTable, Database, VipTier } from '../db/types';
import { localCalendarDate, normalizeDateOnly, utcDate, utcDateOnly } from '../utils/date';

type Dates = Pick<
  Selectable<CoachEntitlementsTable>,
  'vip_until' | 'trial_until' | 'legacy_free_until' | 'vip_tier' | 'vip_student_limit'
>;
export type EntitlementStatus = 'vip' | 'vip_grace' | 'legacy_free' | 'trial' | 'expired';
interface Entitlement {
  status: EntitlementStatus;
  tier: VipTier | null;
  studentLimit: number | null;
  until: string | null;
  graceUntil: string | null;
  daysLeft: number;
  canPlan: boolean;
  canVideo: boolean;
  importRule: 'trial_total' | 'per_student_daily' | 'blocked';
}
export const TRIAL_IMPORT_LIMIT = 10;
const DAY_MS = 86400000;

export function resolveEntitlement(
  row: Dates | undefined,
  today: string,
  _boundStudents: number,
): Entitlement {
  for (const [status, end] of [
    ['vip', row?.vip_until],
    ['legacy_free', row?.legacy_free_until],
    ['trial', row?.trial_until],
  ] as const) {
    if (!end) continue;
    const until = normalizeDateOnly(end);
    const days = (utcDate(until).getTime() - utcDate(today).getTime()) / DAY_MS;
    const graceDays = status === 'vip' ? 3 : 0;
    if (days < -graceDays) continue;
    return {
      status: days < 0 ? 'vip_grace' : status,
      tier: status === 'vip' ? (row?.vip_tier ?? null) : null,
      studentLimit:
        status === 'vip' ? (row?.vip_student_limit ?? null) : status === 'legacy_free' ? 50 : null,
      until,
      graceUntil: graceDays
        ? utcDateOnly(new Date(utcDate(until).getTime() + graceDays * DAY_MS))
        : null,
      daysLeft: days < 0 ? days + graceDays : days,
      canPlan: true,
      canVideo: status !== 'trial',
      importRule: status === 'trial' ? 'trial_total' : 'per_student_daily',
    };
  }
  return {
    status: 'expired',
    tier: null,
    studentLimit: null,
    until: null,
    graceUntil: null,
    daysLeft: 0,
    canPlan: false,
    canVideo: false,
    importRule: 'blocked',
  };
}
export function billingDay(now = new Date()) {
  return localCalendarDate(now, 'Asia/Shanghai');
}

export async function entitlementRow(db: Kysely<Database>, id: string) {
  const row = await db
    .selectFrom('coach_entitlements')
    .selectAll()
    .where('coach_user_id', '=', id)
    .executeTakeFirst();
  if (!row) return undefined;
  for (const field of [
    'trial_started_on',
    'trial_until',
    'vip_until',
    'legacy_free_until',
  ] as const) {
    if (row[field] !== null) row[field] = normalizeDateOnly(row[field]);
  }
  return row;
}
export async function currentEntitlement(db: Kysely<Database>, id: string, now = new Date()) {
  return resolveEntitlement(await entitlementRow(db, id), billingDay(now), 0);
}
export async function boundStudents(db: Kysely<Database>, id: string) {
  const row = await db
    .selectFrom('bind_requests')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('coach_id', '=', id)
    .where('status', '=', 'accepted')
    .executeTakeFirstOrThrow();
  return Number(row.count);
}
export async function importCount(db: Kysely<Database>, coachId: string) {
  const row = await db
    .selectFrom('plan_import_runs')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('coach_id', '=', coachId)
    .executeTakeFirstOrThrow();
  return Number(row.count);
}
export async function lockCoach(trx: Transaction<Database>, id: string) {
  return trx
    .selectFrom('users')
    .select(['id', 'phone'])
    .where('id', '=', id)
    .where('role', '=', 'coach')
    .forUpdate()
    .executeTakeFirst();
}
// Call with the coach user row locked (or just inserted) in this transaction.
export async function changeEntitlement(
  trx: Transaction<Database>,
  coachId: string,
  before: Awaited<ReturnType<typeof entitlementRow>>,
  patch: Pick<
    Updateable<CoachEntitlementsTable>,
    | 'vip_tier'
    | 'vip_student_limit'
    | 'vip_until'
    | 'trial_until'
    | 'trial_started_on'
    | 'legacy_free_until'
  >,
  kind: Database['coach_entitlement_events']['kind'],
  actor: string | null,
  note: string | null,
) {
  if (before)
    await trx
      .updateTable('coach_entitlements')
      .set({ ...patch, updated_at: new Date() })
      .where('coach_user_id', '=', coachId)
      .execute();
  else
    await trx
      .insertInto('coach_entitlements')
      .values({ coach_user_id: coachId, ...patch })
      .execute();
  const after = await entitlementRow(trx, coachId);
  await trx
    .insertInto('coach_entitlement_events')
    .values({
      coach_user_id: coachId,
      kind,
      actor_user_id: actor,
      note,
      before: before ? JSON.stringify(before) : null,
      after: JSON.stringify(after),
    })
    .execute();
  return after;
}
export class EntitlementRequired extends Error {
  constructor(
    readonly reason: 'expired' | 'video_requires_vip' | 'student_limit' | 'trial_import_limit',
    readonly status: EntitlementStatus,
    readonly details: { limit?: number; bound?: number; used?: number } = {},
  ) {
    super('ENTITLEMENT_REQUIRED');
  }
  get body() {
    return { error: this.message, reason: this.reason, status: this.status, ...this.details };
  }
}
export async function requirePlan(
  db: Kysely<Database>,
  enforced: boolean | undefined,
  actor: { id: string; role: string },
) {
  if (!enforced || actor.role !== 'coach') return;
  const state = await currentEntitlement(db, actor.id);
  if (!state.canPlan) throw new EntitlementRequired('expired', state.status);
}
export async function videoRestriction(
  db: Kysely<Database>,
  enforced: boolean | undefined,
  actor: { id: string; role: string },
) {
  if (!enforced || actor.role !== 'coach') return null;
  const state = await currentEntitlement(db, actor.id);
  return state.canVideo ? null : new EntitlementRequired('video_requires_vip', state.status);
}
export async function requireVideo(
  db: Kysely<Database>,
  enforced: boolean | undefined,
  actor: { id: string; role: string },
) {
  const error = await videoRestriction(db, enforced, actor);
  if (error) throw error;
}
export function nextCalendarMonth(day: string): string {
  const date = utcDate(day);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0));
  date.setUTCMonth(date.getUTCMonth() + 1, Math.min(date.getUTCDate(), last.getUTCDate()));
  return utcDateOnly(date);
}
export function trialPhoneDigest(phone: string, key: string) {
  return createHmac('sha256', key).update(phone).digest('hex');
}

export async function recordPhoneTrial(trx: Transaction<Database>, digest: string, day: string) {
  const used = await trx
    .selectFrom('coach_trial_ledger')
    .select('phone_digest')
    .where('phone_digest', '=', digest)
    .executeTakeFirst();
  if (used) return false;
  const claimed = await trx
    .insertInto('coach_trial_ledger')
    .values({ phone_digest: digest, first_trial_on: day })
    .onConflict((oc) => oc.column('phone_digest').doNothing())
    .returning('phone_digest')
    .executeTakeFirst();
  return !!claimed;
}
export async function startCoachTrial(
  trx: Transaction<Database>,
  coachId: string,
  actor: string | null = null,
  ledgerKey?: string,
) {
  const coach = await lockCoach(trx, coachId);
  if (!coach) throw new Error('COACH_NOT_FOUND');
  const before = await entitlementRow(trx, coachId);
  if (before?.trial_started_on) return;
  const today = billingDay();
  if (
    coach.phone &&
    ledgerKey &&
    !(await recordPhoneTrial(trx, trialPhoneDigest(coach.phone, ledgerKey), today))
  ) {
    if (!before)
      await trx.insertInto('coach_entitlements').values({ coach_user_id: coachId }).execute();
    return;
  }
  await changeEntitlement(
    trx,
    coachId,
    before,
    { trial_started_on: today, trial_until: nextCalendarMonth(today) },
    'trial_started',
    actor,
    null,
  );
}
