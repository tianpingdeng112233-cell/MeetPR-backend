import type { PreferredLocale } from '../i18n/locale';
import type { Kysely } from 'kysely';

import type { OssService } from '../services/oss';
import type { Database } from '../db/types';
import { type FeedbackWithVideoResponse, toFeedbackWithVideo } from './feedback-serialization';
import { loadFailureLookup } from './set-failure';

async function feedbackWithVideoRows(db: Kysely<Database>, studentId: string, coachId?: string) {
  let query = db
    .selectFrom('feedback as f')
    .leftJoin('attachments as a', 'a.id', 'f.video_id')
    .leftJoin('set_logs as sl', 'sl.id', 'a.set_log_id')
    .where((eb) => eb.or([eb('sl.is_warmup', '=', false), eb('sl.id', 'is', null)]))
    .leftJoin('exercises as e', 'e.id', 'sl.exercise_id')
    .selectAll('f')
    .select([
      'a.id as video_attachment_id',
      'a.oss_key as video_oss_key',
      'e.name as video_exercise_name',
      'e.created_by_coach_id as video_exercise_owner',
      'e.name_en as video_exercise_name_en',
      'sl.plan_exercise_id as video_plan_exercise_id',
      'sl.set_index as video_set_index',
      'sl.weight_kg as video_weight_kg',
      'sl.reps as video_reps',
      'sl.rpe as video_rpe',
      'sl.logged_at as video_logged_at',
    ])
    .where('f.student_id', '=', studentId);
  if (coachId !== undefined) query = query.where('f.coach_id', '=', coachId);
  const rows = await query.orderBy('f.posted_at', 'desc').execute();
  const toFailure = await loadFailureLookup(
    db,
    rows.map((row) => row.video_plan_exercise_id),
  );
  return rows.map((row) => ({
    ...row,
    video_to_failure: toFailure(row.video_plan_exercise_id, row.video_set_index),
  }));
}

export async function fetchOwnFeedback(
  db: Kysely<Database>,
  studentId: string,
  locale?: PreferredLocale,
  oss?: OssService,
  caps?: string | string[],
): Promise<FeedbackWithVideoResponse[]> {
  const rows = await feedbackWithVideoRows(db, studentId);

  return Promise.all(rows.map((row) => toFeedbackWithVideo(row, locale, oss, caps)));
}

export async function fetchCoachFeedback(
  db: Kysely<Database>,
  coachId: string,
  studentId: string,
  locale?: PreferredLocale,
  oss?: OssService,
  caps?: string | string[],
  locked = false,
): Promise<FeedbackWithVideoResponse[]> {
  const rows = await feedbackWithVideoRows(db, studentId, coachId);

  return Promise.all(rows.map((row) => toFeedbackWithVideo(row, locale, oss, caps, locked)));
}
