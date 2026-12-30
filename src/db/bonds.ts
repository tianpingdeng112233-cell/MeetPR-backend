import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';

import { uuidEquals } from '../utils/uuid';
import type { Database } from './types';

type DbExecutor = Kysely<Database> | Transaction<Database>;

export interface CanonicalAcceptedBond {
  id: string;
  coach_id: string;
  student_id: string;
}

export function canonicalPairMatches(
  pair: Pick<CanonicalAcceptedBond, 'coach_id' | 'student_id'>,
  canonical: { coach_id: string; student_id: string } | undefined,
): boolean {
  return (
    canonical !== undefined &&
    uuidEquals(pair.coach_id, canonical.coach_id) &&
    uuidEquals(pair.student_id, canonical.student_id)
  );
}

/**
 * Deterministically resolves the student's active accepted bond while legacy
 * data may still contain more than one accepted coach (chat spec 024 D6).
 */
export async function resolveCanonicalAcceptedBond(
  db: DbExecutor,
  studentId: string,
  lock?: 'for share',
): Promise<CanonicalAcceptedBond | undefined> {
  return (await resolveCanonicalAcceptedBonds(db, [studentId], lock))[0];
}

/**
 * Batch form of the canonical accepted-bond resolver. Candidate ordering is
 * the exact spec 024 ordering used by the original single-student query.
 */
export async function resolveCanonicalAcceptedBonds(
  db: DbExecutor,
  studentIds: string[],
  lock?: 'for share',
): Promise<CanonicalAcceptedBond[]> {
  if (studentIds.length === 0) return [];

  const candidates = await db
    .selectFrom('bind_requests')
    .select(['id', 'coach_id', 'student_id'])
    .where('student_id', 'in', studentIds)
    .where('status', '=', 'accepted')
    .orderBy('student_id')
    .orderBy(sql`responded_at DESC NULLS LAST`)
    .orderBy('submitted_at', 'desc')
    .orderBy('id', 'desc')
    .$if(!!lock, (q) => q.forShare())
    .execute();

  const seenStudents = new Set<string>();
  return candidates.filter((candidate) => {
    if (seenStudents.has(candidate.student_id)) return false;
    seenStudents.add(candidate.student_id);
    return true;
  });
}

/** True when (coach, student) share an accepted bind_requests bond. */
export async function hasAcceptedBond(
  db: DbExecutor,
  coachId: string,
  studentId: string,
  lock?: 'for share',
): Promise<boolean> {
  const query = db
    .selectFrom('bind_requests')
    .select(sql<number>`1`.as('exists'))
    .where('coach_id', '=', coachId)
    .where('student_id', '=', studentId)
    .where('status', '=', 'accepted')
    .limit(1);
  const row = await (lock ? query.forShare() : query).executeTakeFirst();

  return row !== undefined;
}

/**
 * Accepted bonds and live applications allow profile reads (spec 005 D16).
 * Ended bonds only grant historical access, excluding injuries (spec 126).
 */
export function onboardingBonds(
  db: DbExecutor,
  coachId: string,
  studentId: string,
  scope: 'profile' | 'injury',
) {
  return db
    .selectFrom('bind_requests')
    .select(sql<number>`1`.as('exists'))
    .where('coach_id', '=', coachId)
    .where('student_id', '=', studentId)
    .where((eb) =>
      eb.or([
        scope === 'profile'
          ? eb('status', 'in', ['accepted', 'ended'])
          : eb('status', '=', 'accepted'),
        eb.and([eb('status', '=', 'pending'), eb('expired_at', '>', sql<Date>`now()`)]),
      ]),
    )
    .limit(1);
}

/** A historical coaching relationship grants reads, never writes. */
export async function hasCoachReadAccess(
  db: DbExecutor,
  coachId: string,
  studentId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('bind_requests')
    .select('id')
    .where('coach_id', '=', coachId)
    .where('student_id', '=', studentId)
    .where('status', 'in', ['accepted', 'ended'])
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}
