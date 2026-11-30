import type { Kysely } from 'kysely';
import cron from 'node-cron';

import type { Database } from '../db/types';
import type { Logger } from '../logger';
import type { OssService } from '../services/oss';

export async function drainSetVideoObjectDeletions(
  db: Kysely<Database>,
  storage: OssService,
  logger: Logger,
  now = new Date(),
): Promise<void> {
  const due = await db
    .selectFrom('set_video_object_deletions')
    .select('oss_key')
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .limit(32)
    .execute();
  for (const { oss_key } of due) {
    // Keep the intent during the network call. A crashed worker's claim expires;
    // OSS and S3 deletes of a missing key also succeed after a lost response.
    const claimed = await db
      .updateTable('set_video_object_deletions')
      .where('oss_key', '=', oss_key)
      .where('next_attempt_at', '<=', now)
      .set({ next_attempt_at: new Date(now.getTime() + 5 * 60_000) })
      .returning('oss_key')
      .executeTakeFirst();
    if (!claimed) continue;
    try {
      await storage.deleteObject(oss_key);
      await db.deleteFrom('set_video_object_deletions').where('oss_key', '=', oss_key).execute();
    } catch (err) {
      logger.warn({ err }, 'set_video_object_delete_retry');
    }
  }
}

export function startSetVideoDeletionScheduler(
  db: Kysely<Database>,
  storage: OssService,
  logger: Logger,
) {
  return cron.schedule(
    '* * * * *',
    async () => {
      try {
        await drainSetVideoObjectDeletions(db, storage, logger);
      } catch (err) {
        logger.error({ err }, 'set_video_deletion_sweep_failed');
      }
    },
    { noOverlap: true },
  );
}
