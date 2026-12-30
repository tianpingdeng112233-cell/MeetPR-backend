import type { Insertable, Kysely, Selectable, Transaction, Updateable } from 'kysely';
import { sql } from 'kysely';

import { onboardingBonds } from '../db/bonds';
import {
  LIFT_FAMILIES,
  type Database,
  type StudentOnboardingProfilesTable,
  type UserRole,
} from '../db/types';
import { localCalendarDate, utcDateOnly } from '../utils/date';
import { lockBodyWeightUser, upsertBodyWeightRecord } from './body-weights';
import { coachInjuryFields, injuryConsentStatus } from './injury-consent';
import { dateOnly, decimal, timestamp } from './serialization';
import { lockOneRmStudent, markOneRmPending, rebaseOneRm } from './training-one-rm';

type DbExecutor = Kysely<Database> | Transaction<Database>;
type OnboardingRow = Selectable<StudentOnboardingProfilesTable>;

/** Product columns writable through PUT /students/me/onboarding. */
export const ONBOARDING_FIELDS = [
  'unit_preference',
  'gender',
  'birth_date',
  'height_cm',
  'weight_kg',
  'training_years',
  'squat_stance',
  'deadlift_style',
  'bench_grip',
  'squat_1rm_kg',
  'bench_1rm_kg',
  'deadlift_1rm_kg',
  'training_days',
  'gym_tier',
  'equipment_overrides',
  'daily_life_intensity',
  'life_stress',
  'recovery_speed',
  'sleep_hours',
  'muscle_groups_to_strengthen',
  'injury_notes',
  'injury_areas',
  'is_competing',
  'competition_event',
  'competition_date',
  'target_weight_class',
  'note_to_coach',
] as const;

export type OnboardingField = (typeof ONBOARDING_FIELDS)[number];

export const ONE_RM_FIELDS = ['squat_1rm_kg', 'bench_1rm_kg', 'deadlift_1rm_kg'] as const;
/** Profile fields the automatic training 1RM (spec 107) is computed from. */
export const ONE_RM_INPUT_FIELDS = [...ONE_RM_FIELDS, 'squat_stance', 'deadlift_style'] as const;

async function lockedOneRmInputs(trx: Transaction<Database>, userId: string) {
  await lockOneRmStudent(trx, userId);
  return trx
    .selectFrom('student_onboarding_profiles')
    .select(ONE_RM_INPUT_FIELDS)
    .where('user_id', '=', userId)
    .forUpdate()
    .executeTakeFirst();
}

/** Required before POST /students/me/onboarding/complete succeeds. */
const REQUIRED_FOR_COMPLETION = [
  'unit_preference',
  'gender',
  'birth_date',
  'height_cm',
  'weight_kg',
  'training_years',
  'squat_stance',
  'deadlift_style',
  'squat_1rm_kg',
  'bench_1rm_kg',
  'deadlift_1rm_kg',
  'is_competing',
] as const satisfies readonly OnboardingField[];

/**
 * Solo students complete with the unit alone (spec 013): the 2-screen light
 * onboarding makes weight and the three 1RMs skippable, so the coached
 * wizard requirements would leave them permanently incomplete.
 */
const REQUIRED_FOR_COMPLETION_SELF_TRAIN = [
  'unit_preference',
] as const satisfies readonly OnboardingField[];

function requiredForCompletion(role: UserRole): readonly OnboardingField[] {
  return role === 'self_train_student'
    ? REQUIRED_FOR_COMPLETION_SELF_TRAIN
    : REQUIRED_FOR_COMPLETION;
}

export type OnboardingPatch = Partial<
  Pick<Updateable<StudentOnboardingProfilesTable>, OnboardingField>
>;

export interface OnboardingProfileResponse {
  user_id: string;
  unit_preference: OnboardingRow['unit_preference'];
  gender: OnboardingRow['gender'];
  birth_date: string | null;
  height_cm: string | null;
  weight_kg: string | null;
  training_years: number | null;
  squat_stance: OnboardingRow['squat_stance'];
  deadlift_style: OnboardingRow['deadlift_style'];
  bench_grip: OnboardingRow['bench_grip'];
  squat_1rm_kg: string | null;
  bench_1rm_kg: string | null;
  deadlift_1rm_kg: string | null;
  training_days: OnboardingRow['training_days'];
  gym_tier: OnboardingRow['gym_tier'];
  equipment_overrides: string[] | null;
  daily_life_intensity: number | null;
  life_stress: number | null;
  recovery_speed: number | null;
  sleep_hours: number | null;
  muscle_groups_to_strengthen: OnboardingRow['muscle_groups_to_strengthen'];
  injury_notes: string | null;
  injury_areas: OnboardingRow['injury_areas'];
  is_competing: boolean | null;
  competition_event: OnboardingRow['competition_event'];
  competition_date: string | null;
  target_weight_class: string | null;
  note_to_coach: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  upload_attachment_ids: string[];
}

function toOnboardingProfile(
  row: OnboardingRow,
  uploadAttachmentIds: string[],
): OnboardingProfileResponse {
  return {
    user_id: row.user_id,
    unit_preference: row.unit_preference,
    gender: row.gender,
    birth_date: dateOnly(row.birth_date),
    height_cm: decimal(row.height_cm, 1),
    weight_kg: decimal(row.weight_kg, 2),
    training_years: row.training_years,
    squat_stance: row.squat_stance,
    deadlift_style: row.deadlift_style,
    bench_grip: row.bench_grip,
    squat_1rm_kg: decimal(row.squat_1rm_kg, 2),
    bench_1rm_kg: decimal(row.bench_1rm_kg, 2),
    deadlift_1rm_kg: decimal(row.deadlift_1rm_kg, 2),
    training_days: row.training_days,
    gym_tier: row.gym_tier,
    equipment_overrides: row.equipment_overrides,
    daily_life_intensity: row.daily_life_intensity,
    life_stress: row.life_stress,
    recovery_speed: row.recovery_speed,
    sleep_hours: row.sleep_hours,
    muscle_groups_to_strengthen: row.muscle_groups_to_strengthen,
    injury_notes: row.injury_notes,
    injury_areas: row.injury_areas,
    is_competing: row.is_competing,
    competition_event: row.competition_event,
    competition_date: dateOnly(row.competition_date),
    target_weight_class: row.target_weight_class,
    note_to_coach: row.note_to_coach,
    completed_at: row.completed_at === null ? null : timestamp(row.completed_at),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
    upload_attachment_ids: uploadAttachmentIds,
  };
}

async function fetchUploadIds(db: DbExecutor, userId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('onboarding_uploads')
    .select(['attachment_id'])
    .where('user_id', '=', userId)
    .orderBy('created_at', 'asc')
    .execute();
  return rows.map((row) => row.attachment_id);
}

export type UpsertOnboardingResult =
  | { type: 'updated'; profile: OnboardingProfileResponse }
  | { type: 'one-rm-locked' };

/**
 * Step-by-step re-entrant upsert. Only the submitted fields are written.
 * Once completed_at is set, the three 1RM fields are locked for coached
 * students (403 ONE_RM_LOCKED) — coach endpoint is the only writer
 * (spec 005 E). Self-train students are exempt (spec 013).
 */
export async function upsertOnboardingProfile(
  db: Kysely<Database>,
  userId: string,
  patch: OnboardingPatch,
  uploadAttachmentIds: string[] | undefined,
  role: UserRole,
  oneRmAutoUpdate = false,
): Promise<UpsertOnboardingResult> {
  return db.transaction().execute(async (trx): Promise<UpsertOnboardingResult> => {
    // Take the same per-user lock as body-weight PUT/DELETE before any profile
    // row lock, including when the first profile/record has not been created yet.
    const bodyWeightUser =
      patch.weight_kg != null ? await lockBodyWeightUser(trx, userId) : undefined;

    // Spec 107: a value or stance the athlete changes here feeds the automatic
    // training 1RM. Student lock first, like its other writers.
    const feedsOneRm =
      oneRmAutoUpdate && ONE_RM_INPUT_FIELDS.some((field) => field in patch)
        ? { before: await lockedOneRmInputs(trx, userId) }
        : null;

    // The post-completion 1RM lock protects the coached contract (the coach
    // owns the baseline). Solo students have no coach — the lock's only
    // legitimate writer doesn't exist — so they stay exempt (spec 013).
    const touchesOneRm = ONE_RM_FIELDS.some((field) => field in patch);
    if (touchesOneRm && role !== 'self_train_student') {
      // Row lock so a concurrent /complete can't slip completed_at in
      // between this check and the upsert (Codex review P2; no-op in pg-mem,
      // enforced on real PG).
      const existing = await trx
        .selectFrom('student_onboarding_profiles')
        .select(['completed_at'])
        .where('user_id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (existing && existing.completed_at !== null) {
        return { type: 'one-rm-locked' };
      }
    }

    if (bodyWeightUser && patch.weight_kg != null) {
      const existing = await trx
        .selectFrom('student_onboarding_profiles')
        .select('weight_kg')
        .where('user_id', '=', userId)
        .executeTakeFirst();
      const record = await trx
        .selectFrom('body_weight_records')
        .select('recorded_on')
        .where('user_id', '=', userId)
        .limit(1)
        .executeTakeFirst();
      if (decimal(existing?.weight_kg ?? null, 2) !== decimal(patch.weight_kg, 2) || !record) {
        const now = new Date();
        let recordedOn: string;
        try {
          recordedOn = localCalendarDate(now, bodyWeightUser.timezone);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          // Legacy timezone strings must not break an existing profile save.
          recordedOn = utcDateOnly(now);
        }
        await upsertBodyWeightRecord(trx, userId, recordedOn, patch.weight_kg);
      }
    }

    const fields: OnboardingPatch =
      patch.is_competing === false ? { ...patch, competition_event: 'three_lift' } : patch;
    const insertValues: Insertable<StudentOnboardingProfilesTable> = {
      user_id: userId,
      ...fields,
    };
    const row = await trx
      .insertInto('student_onboarding_profiles')
      .values(insertValues)
      .onConflict((oc) =>
        oc.column('user_id').doUpdateSet({ ...fields, updated_at: sql<Date>`now()` }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    if (feedsOneRm) {
      const { before } = feedsOneRm;
      // The typed-in value becomes the baseline in this same transaction, so
      // nothing logged afterwards is mistaken for history.
      const changed = LIFT_FAMILIES.filter(
        (lift) =>
          decimal(before?.[`${lift}_1rm_kg`] ?? null, 2) !== decimal(row[`${lift}_1rm_kg`], 2),
      );
      if (changed.length) await rebaseOneRm(trx, userId, changed);
      // Another stance or style makes other sets count: recompute after commit.
      if (before?.squat_stance !== row.squat_stance || before.deadlift_style !== row.deadlift_style)
        await markOneRmPending(trx, userId);
    }

    if (uploadAttachmentIds !== undefined) {
      // Full-replace semantics for Step-6 uploads (spec 005 D17).
      await trx.deleteFrom('onboarding_uploads').where('user_id', '=', userId).execute();
      if (uploadAttachmentIds.length > 0) {
        await trx
          .insertInto('onboarding_uploads')
          .values(
            uploadAttachmentIds.map((attachmentId) => ({
              user_id: userId,
              attachment_id: attachmentId,
            })),
          )
          .execute();
      }
    }

    return {
      type: 'updated',
      profile: toOnboardingProfile(row, await fetchUploadIds(trx, userId)),
    };
  });
}

export type CompleteOnboardingResult =
  | { type: 'completed'; profile: OnboardingProfileResponse }
  | { type: 'incomplete'; missingFields: string[] };

/**
 * Server-side required-field gate for onboarding. Idempotent:
 * re-completing keeps the original completed_at.
 */
export async function completeOnboardingProfile(
  db: Kysely<Database>,
  userId: string,
  role: UserRole,
): Promise<CompleteOnboardingResult> {
  return db.transaction().execute(async (trx): Promise<CompleteOnboardingResult> => {
    // Locked read: serializes against the 1RM-touching upsert's FOR UPDATE so
    // a student edit can't land mid-completion (Codex second-pass).
    const row = await trx
      .selectFrom('student_onboarding_profiles')
      .selectAll()
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();

    const required = requiredForCompletion(role);
    if (!row) {
      return {
        type: 'incomplete',
        missingFields: [...required],
      };
    }

    const missing: string[] = required.filter((field) => row[field] === null);
    // competition_date is conditionally required (is_competing = true).
    if (row.is_competing === true && row.competition_date === null) {
      missing.push('competition_date');
    }
    if (missing.length > 0) {
      return { type: 'incomplete', missingFields: missing };
    }

    if (row.completed_at !== null) {
      return {
        type: 'completed',
        profile: toOnboardingProfile(row, await fetchUploadIds(trx, userId)),
      };
    }

    const updated = await trx
      .updateTable('student_onboarding_profiles')
      .set({ completed_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
      .where('user_id', '=', userId)
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      type: 'completed',
      profile: toOnboardingProfile(updated, await fetchUploadIds(trx, userId)),
    };
  });
}

export async function fetchOnboardingProfile(
  db: Kysely<Database>,
  userId: string,
  viewer: { coachId: string | null; injuryConsentEnforced: boolean },
) {
  // Read the bond and consent in one snapshot. A later application must
  // never expose injury data withdrawn after this profile was read.
  const row = await db
    .selectFrom('student_onboarding_profiles')
    .selectAll()
    .select((eb) =>
      (viewer.coachId !== null && viewer.injuryConsentEnforced
        ? eb.exists(onboardingBonds(db, viewer.coachId, userId, 'injury'))
        : eb.lit(false)
      ).as('has_live_bond'),
    )
    .where('user_id', '=', userId)
    .executeTakeFirst();

  if (!row) return null;
  const profile = toOnboardingProfile(row, await fetchUploadIds(db, userId));
  if (viewer.coachId !== null) {
    return { ...profile, ...coachInjuryFields(row, viewer.injuryConsentEnforced) };
  }
  return {
    ...profile,
    injury_consent: {
      status: injuryConsentStatus(row),
      granted_at: row.injury_consent_at ? timestamp(row.injury_consent_at) : null,
      notice_version: row.injury_consent_version,
    },
  };
}
