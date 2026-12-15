import { json, type ErrorRequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types';
import type { Config } from '../../config';
import type { Logger } from '../../logger';
import { route } from '../http';

export const sitePath = '/events/site';
const hit = z.strictObject({
  name: z.enum(['visit', 'trial']),
  build: z.string().regex(/^cn-[0-9]{3,8}$/),
});
const invalid: ErrorRequestHandler = (_err, _req, res, _next) => {
  res.status(400).end();
};
// No JWT resolution and no per-visitor identifier. One request increments a
// counter. The site sends a best-effort POST once, without queued retries.
export function siteCounts({
  db,
  config,
  logger,
}: {
  db: Kysely<Database>;
  config: Config;
  logger: Logger;
}) {
  return [
    rateLimit({
      windowMs: config.EVENTS_RATE_LIMIT_WINDOW_MS,
      limit: config.EVENTS_RATE_LIMIT_MAX,
      standardHeaders: false,
      legacyHeaders: false,
      handler: (_req, res) => {
        logger.warn({ received: 1, channel: 'site' }, 'events_limited');
        res.status(204).end();
      },
    }),
    json({ limit: '256b' }),
    invalid,
    route(async (req, res) => {
      const origin = req.get('origin');
      if (origin !== 'https://meetpr.cn' && origin !== 'https://www.meetpr.cn') {
        res.status(403).end();
        return;
      }
      const parsed = hit.safeParse(req.body);
      if (!parsed.success) {
        logger.warn({ channel: 'site', received: 1, skipped: 1 }, 'events_ingest_skip');
        res.status(400).end();
        return;
      }
      if (!config.ANALYTICS_ENABLED) {
        res.status(204).end();
        return;
      }
      const { build, name } = parsed.data;
      try {
        await sql`INSERT INTO site_daily_counts (day, build, name)
 VALUES (${new Date().toISOString().slice(0, 10)},${build},${name})
 ON CONFLICT(day,build,name) DO UPDATE SET total=site_daily_counts.total+1`.execute(db);
        logger.info(
          {
            channel: 'site',
            build,
            name,
            received: 1,
            accepted: 1,
            inserted: 1,
            duplicates: 0,
            skipped: 0,
          },
          'events_ingest',
        );
        res.status(204).end();
      } catch {
        logger.error(
          { channel: 'site', name, build, received: 1, accepted: 1, skipped: 0 },
          'events_storage_error',
        );
        res.status(500).end();
      }
    }),
  ];
}
