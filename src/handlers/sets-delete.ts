import { sql, type Kysely } from 'kysely';

import type { Database } from '../db/types';
import { lockOneRmStudent, reconcileOneRm } from './training-one-rm';
import { uuidEquals } from '../utils/uuid';

export type DeleteSetLogError =
  | 'SET_NOT_FOUND'
  | 'SET_NOT_STUDENT_ADDED'
  | 'SET_HAS_ATTACHMENT'
  | 'SET_HAS_COACH_FEEDBACK';

export async function deleteStudentAddedSetLog(
  db: Kysely<Database>,
  studentId: string,
  setLogId: string,
  videoId?: string,
  oneRmAutoUpdate = false,
): Promise<DeleteSetLogError | null> {
  return db.transaction().execute(async (trx) => {
    if (oneRmAutoUpdate) await lockOneRmStudent(trx, studentId);
    const row = await trx
      .selectFrom('set_logs')
      .selectAll()
      .where('id', '=', setLogId)
      .where('student_id', '=', studentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return 'SET_NOT_FOUND';
    const prescribed =
      row.plan_exercise_id === null
        ? null
        : await trx
            .selectFrom('plan_sets')
            .select((eb) => eb.fn.countAll<string | number>().as('count'))
            .where('plan_exercise_id', '=', row.plan_exercise_id)
            .executeTakeFirstOrThrow();
    const isAddedExercise = row.adhoc && row.plan_day_id !== null;
    const isExtraSet = prescribed !== null && row.set_index >= Number(prescribed.count);
    if (row.assumed || (!isAddedExercise && !isExtraSet)) return 'SET_NOT_STUDENT_ADDED';
    // The source-row lock also serializes coach RPE writes and new chat
    // references; attachment inserts acquire a conflicting FK key-share lock.
    const attachments = await trx
      .selectFrom('attachments')
      .select(['id', 'owner_id', 'status', 'kind', 'oss_key'])
      .where('set_log_id', '=', row.id)
      .limit(2)
      .forUpdate()
      .execute();
    const chat = await trx
      .selectFrom('messages')
      .select('id')
      .where(sql<string>`lower(set_ref ->> 'set_log_id')`, '=', row.id.toLowerCase())
      .limit(1)
      .executeTakeFirst();
    if (chat || (!videoId && attachments.length !== 0)) return 'SET_HAS_ATTACHMENT';
    if (row.coach_rpe !== null) return 'SET_HAS_COACH_FEEDBACK';

    if (videoId) {
      if (!isExtraSet || row.is_warmup) return 'SET_NOT_STUDENT_ADDED';
      const video = attachments[0];
      if (
        attachments.length !== 1 ||
        !video ||
        !uuidEquals(video.id, videoId) ||
        !uuidEquals(video.owner_id, studentId) ||
        video.kind !== 'set_video' ||
        video.status !== 'ready'
      ) {
        return 'SET_HAS_ATTACHMENT';
      }
      const message = await trx
        .selectFrom('messages')
        .select('id')
        .where((eb) => eb.or([eb('video_id', '=', video.id), eb('attachment_id', '=', video.id)]))
        .limit(1)
        .executeTakeFirst();
      const onboarding = await trx
        .selectFrom('onboarding_uploads')
        .select('attachment_id')
        .where('user_id', '=', studentId)
        .where('attachment_id', '=', video.id)
        .limit(1)
        .executeTakeFirst();
      if (message || onboarding) return 'SET_HAS_ATTACHMENT';
      const feedback = await trx
        .selectFrom('feedback')
        .select('id')
        .where('video_id', '=', video.id)
        .limit(1)
        .executeTakeFirst();
      const marker = await trx
        .selectFrom('video_markers')
        .select('id')
        .where((eb) => eb.or([eb('video_id', '=', video.id), eb('attachment_id', '=', video.id)]))
        .limit(1)
        .executeTakeFirst();
      if (feedback || marker) return 'SET_HAS_COACH_FEEDBACK';

      // The attachment row lock excludes concurrent FK inserts. Removing the row
      // makes a waiting insert fail instead of silently detaching a new review.
      await trx
        .insertInto('set_video_object_deletions')
        .values({ oss_key: video.oss_key })
        .execute();
      await trx.deleteFrom('attachments').where('id', '=', video.id).execute();
    }

    // PR/events and settled sessions are historical snapshots, just as when
    // an existing set is written back with completed:false. Do not erase them.
    await trx.deleteFrom('set_logs').where('id', '=', row.id).execute();
    if (oneRmAutoUpdate) await reconcileOneRm(trx, studentId);
    return null;
  });
}
