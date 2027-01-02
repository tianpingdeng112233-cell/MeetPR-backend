import { REMOVED_CONTENT_TEXT } from '../domain/removed-content';
import { serializeSetLogWeight } from './set-log-serialization';
import { catalogName } from '../i18n/copy';
import type { PreferredLocale } from '../i18n/locale';
import type { Selectable } from 'kysely';

import type { FeedbackTable } from '../db/types';
import type { OssService } from '../services/oss';
import { videoPreview, type VideoPreview } from './set-video-access';
import { timestamp } from './serialization';

type FeedbackRow = Selectable<FeedbackTable>;

function dateOnly(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : value;
}

export interface FeedbackResponse {
  id: string;
  coach_id: string;
  student_id: string;
  day_date: string | null;
  plan_exercise_id: string | null;
  video_id: string | null;
  text: string;
  removed?: true;
  posted_at: string;
  read_at: string | null;
}

export interface FeedbackVideoResponse extends VideoPreview {
  id: string;
  exercise_name: string | null;
  exercise_name_en: string | null;
  set_index: number | null;
  weight_kg: string | null;
  reps: number | null;
  to_failure: boolean;
  /** Set RPE on the 0.5 scale as a decimal string ("8.5"); null when unrated. */
  rpe: string | null;
  logged_at: string | null;
}

export interface FeedbackWithVideoResponse extends FeedbackResponse {
  video: FeedbackVideoResponse | null;
}

export interface FeedbackVideoMetadataRow {
  video_attachment_id: string | null;
  video_oss_key: string | null;
  video_exercise_name: string | null;
  video_exercise_owner: string | null;
  video_exercise_name_en: string | null;
  video_set_index: number | null;
  video_weight_kg: string | null;
  video_reps: number | null;
  video_to_failure: boolean;
  video_rpe: string | null;
  video_logged_at: Date | null;
}

export function toFeedback(row: FeedbackRow): FeedbackResponse {
  return {
    id: row.id,
    coach_id: row.coach_id,
    student_id: row.student_id,
    day_date: dateOnly(row.day_date),
    plan_exercise_id: row.plan_exercise_id,
    video_id: row.video_id,
    text: row.removed_at ? REMOVED_CONTENT_TEXT : row.text,
    ...(row.removed_at ? { removed: true as const } : {}),
    posted_at: timestamp(row.posted_at),
    read_at: row.read_at ? timestamp(row.read_at) : null,
  };
}

export async function toFeedbackWithVideo(
  row: FeedbackRow & FeedbackVideoMetadataRow,
  locale?: PreferredLocale,
  oss?: OssService,
  caps?: string | string[],
  locked = false,
): Promise<FeedbackWithVideoResponse> {
  return {
    ...toFeedback(row),
    video:
      row.video_attachment_id === null
        ? null
        : {
            id: row.video_attachment_id,
            ...(await videoPreview(row.video_oss_key, oss, undefined, locked)),
            exercise_name:
              row.video_exercise_name === null
                ? null
                : catalogName(row.video_exercise_name, row.video_exercise_owner, locale),
            exercise_name_en: row.video_exercise_name_en,
            set_index: row.video_set_index,
            weight_kg:
              row.video_set_index === null
                ? null
                : serializeSetLogWeight({ weight_kg: row.video_weight_kg }, caps).weight_kg,
            reps: row.video_reps,
            to_failure: row.video_to_failure,
            rpe: row.video_rpe === null ? null : Number(row.video_rpe).toFixed(1),
            logged_at: row.video_logged_at === null ? null : timestamp(row.video_logged_at),
          },
  };
}
