import type { Kysely } from 'kysely';
import type { Database } from './types';

export function annotationSources(db: Kysely<Database>, studentId: string) {
  return db
    .selectFrom('messages as m')
    .innerJoin('conversations as c', 'c.id', 'm.conversation_id')
    .where('c.student_id', '=', studentId)
    .whereRef('m.sender_id', '=', 'c.coach_id')
    .where('m.attachment_id', 'is not', null)
    .where('m.removed_at', 'is', null);
}

export function visibleVideoMarkers(db: Kysely<Database>, studentId: string) {
  return (
    db
      .selectFrom('video_markers')
      // Markers belong to a coach/video pair. Hide that coach's existing notes
      // at the removal cutoff while retaining subsequent notes and the original video.
      .leftJoin('feedback as removed', (join) =>
        join
          .onRef('removed.video_id', '=', 'video_markers.video_id')
          .onRef('removed.coach_id', '=', 'video_markers.coach_id')
          .onRef('removed.removed_at', '>=', 'video_markers.created_at'),
      )
      .where('removed.id', 'is', null)
      .leftJoin(
        annotationSources(db, studentId)
          .select(['m.attachment_id', 'c.coach_id'])
          .distinct()
          .as('source'),
        (j) =>
          j
            .onRef('source.attachment_id', '=', 'video_markers.attachment_id')
            .onRef('source.coach_id', '=', 'video_markers.coach_id'),
      )
      .leftJoin('attachments as annotation', (join) =>
        join
          .onRef('annotation.id', '=', 'source.attachment_id')
          .on('annotation.status', '=', 'ready'),
      )
      .orderBy('video_markers.time_ms', 'asc')
      .orderBy('video_markers.created_at', 'asc')
      .orderBy('video_markers.id', 'asc')
  );
}
