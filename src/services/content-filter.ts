import { requestIdOf } from '../middleware/requestId';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import type { Logger } from '../logger';
import type { Request } from 'express';
import type { ContentFilterEventsTable, Database } from '../db/types';
import { readSnapshotRows, snapshotCache } from './snapshot-cache';

const fold = (value: string) => value.normalize('NFKC').toLowerCase();

export function createContentFilter(
  db: Kysely<Database>,
  logger: Logger,
  pool?: Pool,
  auditDb = db,
) {
  const words = snapshotCache(
    async (signal) => {
      const rows = await readSnapshotRows(
        db.selectFrom('coach_review_words').select(['id', 'word']),
        pool,
        signal,
      );
      const entries = rows
        .map(({ id, word }) => ({ id, word: fold(word) }))
        .filter(({ word }) => word.trim().length > 0);
      return { entries, unavailable: false };
    },
    60000,
    (cause, previous) => {
      logger.error({ err: cause }, 'content_filter_words_unavailable');
      return { entries: previous?.entries ?? [], unavailable: true };
    },
  );
  return async (text: string, location: ContentFilterEventsTable['location'], req: Request) => {
    const folded = fold(text);
    const { entries, unavailable } = await words();
    const hit = entries.find(({ word }) => folded.includes(word));
    if (!unavailable && !hit) return false;
    void auditDb
      .insertInto('content_filter_events')
      .values({
        user_id: (req.user ?? req.auditActor)?.id ?? null,
        location,
        event_type: hit ? 'hit' : 'filter_unavailable',
        word_id: hit?.id ?? null,
        request_id: requestIdOf(req),
      })
      .execute()
      .catch(() => {
        logger.error({ reqId: req.id, location }, 'content_filter_event_failed');
      });
    return Boolean(hit);
  };
}

export type ContentFilter = ReturnType<typeof createContentFilter>;
