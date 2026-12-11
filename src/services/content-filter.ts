import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import type { Logger } from '../logger';
import type { Database } from '../db/types';
import { readSnapshotRows, snapshotCache } from './snapshot-cache';

const fold = (value: string) => value.normalize('NFKC').toLowerCase();

export function createContentFilter(db: Kysely<Database>, logger: Logger, pool?: Pool) {
  const words = snapshotCache(
    async (signal) => {
      const rows = await readSnapshotRows(
        db.selectFrom('coach_review_words').select('word'),
        pool,
        signal,
      );
      return rows.map((row) => fold(row.word)).filter((word) => word.trim().length > 0);
    },
    60000,
    (cause) => {
      logger.error({ err: cause }, 'content_filter_words_unavailable');
      return [];
    },
  );
  return async (text: string) => {
    const folded = fold(text);
    return (await words()).some((word) => folded.includes(word));
  };
}

export type ContentFilter = ReturnType<typeof createContentFilter>;
