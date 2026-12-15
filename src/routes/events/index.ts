import { randomUUID } from 'node:crypto';
import { Router, type Router as ExpressRouter } from 'express';
import type { Insertable, Kysely } from 'kysely';

import type { Config } from '../../config';
import type { Database, EventsTable } from '../../db/types';
import { insertEvents, insertFeedback } from '../../handlers/events-insert';
import type { Logger } from '../../logger';
import { createEventsRateLimit } from '../../middleware/rateLimit';
import { route, validationEnvelope } from '../http';
import {
  EventsBatchSchema,
  EventSchema,
  FeedbackSchema,
  isPublicEvent,
  knownEventName,
} from './schemas';

interface EventsRouterDeps {
  db: Kysely<Database>;
  logger: Logger;
  config: Config;
}

const MAX_BATCH = 50;

/** Strip client-supplied user_id/role BEFORE validation (SPEC §3.4 strip→strict→
 * server-set): we ignore the client value, we do not 4xx it. */
function stripIdentity(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const { user_id: _userId, role: _role, ...rest } = raw as Record<string, unknown>;
  return rest;
}

function safeVersion(value?: string) {
  return value && /^[0-9][0-9A-Za-z.+_-]{0,31}$/.test(value) ? value : null;
}

export function eventsRouter(deps: EventsRouterDeps): ExpressRouter {
  const router = Router();
  // SPEC §3.7: /events and /events/feedback each mount their OWN limiter instance
  // (separate per-anon_id buckets), so an ingest burst can't exhaust the feedback
  // budget or vice versa. Both are fail-open, so neither ever 429s a user.
  const ingestLimiter = createEventsRateLimit(deps.config, (req) => {
    const events = (req.body as { events?: unknown } | undefined)?.events;
    deps.logger.warn(
      { channel: 'events', received: Array.isArray(events) ? events.length : 0 },
      'events_limited',
    );
  });
  const feedbackLimiter = createEventsRateLimit(deps.config, () => {
    deps.logger.warn({ channel: 'feedback', received: 1 }, 'events_limited');
  });

  // Remote kill-switch + sample rate. optional-auth read; iOS reads once at
  // app_open. enabled=false stops the client from sending, no app update needed.
  // Synchronous (no DB) — a plain handler, not the async route() wrapper.
  router.get('/config', (_req, res) => {
    res.status(200).json({
      enabled: deps.config.ANALYTICS_ENABLED,
      sample_rate: deps.config.ANALYTICS_SAMPLE_RATE,
    });
  });

  router.post(
    '/',
    ingestLimiter,
    route(async (req, res) => {
      const envelope = EventsBatchSchema.safeParse(req.body);
      if (!envelope.success) {
        deps.logger.warn({ channel: 'events', reason: 'envelope' }, 'events_ingest_skip');
        res.status(400).json(validationEnvelope(envelope.error));
        return;
      }
      const { anon_id, app_version, build, platform, events } = envelope.data;

      if (events.length === 0) {
        res.status(400).json({ error: 'EVENTS_EMPTY_BATCH' });
        return;
      }
      if (events.length > MAX_BATCH) {
        res.status(400).json({ error: 'EVENTS_BATCH_TOO_LARGE' });
        return;
      }

      // Server identity — never trusted from the body. Logged-in → derive from
      // the JWT; anon (pre-login funnel) → NULL, not rejected.
      // Only signed v2 operations require a principal. A stale bearer must not
      // turn a recoverable offline batch into a 204 with all actions skipped.
      const requiresPrincipal = events.some((event) => {
        const name = knownEventName(event);
        return name === 'student_action' || name === 'coach_action';
      });
      if (
        !req.user &&
        (req.get('x-meetpr-event-auth') === 'required' ||
          (req.get('authorization') && requiresPrincipal))
      ) {
        deps.logger.warn(
          { channel: 'events', reason: 'authentication', received: events.length },
          'events_ingest_skip',
        );
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const userId = req.user?.id ?? null;
      const role = req.user?.role ?? null;

      const dimensions = {
        platform,
        app_version: safeVersion(app_version),
        build: safeVersion(build),
      };
      const counters = new Map<
        string,
        {
          name: string;
          schema_version: number;
          received: number;
          accepted: number;
          inserted: number;
        }
      >();
      const rows: Insertable<EventsTable>[] = [];
      for (let i = 0; i < events.length; i++) {
        const raw = events[i];
        const parsed = EventSchema.safeParse(stripIdentity(raw));
        const name = parsed.success ? parsed.data.name : knownEventName(raw);
        const version = parsed.success ? parsed.data.schema_version : 0;
        const key = name + ':' + String(version);
        const metric = counters.get(key) ?? {
          name,
          schema_version: version,
          received: 0,
          accepted: 0,
          inserted: 0,
        };
        counters.set(key, metric);
        metric.received++;
        if (
          !parsed.success ||
          (name === 'coach_action' && (platform !== 'web' || role !== 'coach')) ||
          (name === 'student_action' &&
            (platform === 'web' || (role !== 'coached_student' && role !== 'self_train_student')))
        ) {
          deps.logger.warn(
            {
              ...dimensions,
              event_index: i,
              name,
              reason: parsed.success ? 'identity' : parsed.error.issues[0]?.code,
            },
            'events_ingest_skip',
          );
          continue;
        }
        metric.accepted++;
        const e = parsed.data;
        // Legacy web clients could attach a saved token and a shared installation
        // ID to public invite opens. Neither is an identity for a public visitor.
        const isolated = isPublicEvent(e.name);
        rows.push({
          event_id: e.event_id,
          anon_id: isolated ? randomUUID() : anon_id,
          user_id: isolated ? null : userId,
          role: isolated ? null : role,
          session_id: isolated ? randomUUID() : e.session_id,
          seq: e.seq,
          name: e.name,
          props: JSON.stringify(e.props),
          schema_version: e.schema_version,
          app_version: dimensions.app_version,
          build: dimensions.build,
          platform,
          ts_client: new Date(e.ts_client),
        });
      }

      const accepted = rows.length;
      const totals = {
        ...dimensions,
        received: events.length,
        accepted,
        skipped: events.length - accepted,
      };
      let inserted: string[];
      try {
        inserted = accepted ? await insertEvents(deps.db, rows) : [];
      } catch {
        deps.logger.error({ ...totals }, 'events_storage_error');
        res.status(500).json({ error: 'EVENTS_STORAGE_FAILED' });
        return;
      }
      const fresh = new Set(inserted.map((id) => id.toLowerCase()));
      for (const row of rows) {
        if (fresh.delete(row.event_id.toLowerCase())) {
          const metric = counters.get(row.name + ':' + String(row.schema_version));
          if (metric) metric.inserted++;
        }
      }
      deps.logger.info(
        {
          ...totals,
          inserted: inserted.length,
          duplicates: accepted - inserted.length,
          by_event: Array.from(counters.values(), (m) => ({
            ...m,
            skipped: m.received - m.accepted,
            duplicates: m.accepted - m.inserted,
          })),
          has_user: rows.some((row) => row.user_id !== null),
        },
        'events_ingest',
      );
      res.status(204).end();
    }),
  );

  router.post(
    '/feedback',
    feedbackLimiter,
    route(async (req, res) => {
      if (!req.user && req.get('x-meetpr-event-auth') === 'required') {
        deps.logger.warn(
          { channel: 'feedback', reason: 'authentication', received: 1 },
          'events_ingest_skip',
        );
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const parsed = FeedbackSchema.safeParse(stripIdentity(req.body));
      if (!parsed.success) {
        deps.logger.warn({ channel: 'feedback', received: 1, skipped: 1 }, 'events_ingest_skip');
        res.status(400).json(validationEnvelope(parsed.error));
        return;
      }
      const f = parsed.data;
      const userId = req.user?.id ?? null;

      const totals = {
        channel: 'feedback',
        app_version: safeVersion(f.app_version),
        build: safeVersion(f.build),
        received: 1,
        accepted: 1,
        skipped: 0,
      };
      try {
        const inserted = await insertFeedback(deps.db, {
          event_id: f.event_id,
          anon_id: f.anon_id,
          user_id: userId,
          session_id: f.session_id,
          flow: f.flow,
          from_screen: f.from_screen,
          trigger: f.trigger,
          text: f.text,
          app_version: totals.app_version,
          build: totals.build,
          ts_client: new Date(f.ts_client),
        });
        deps.logger.info({ ...totals, inserted, duplicates: 1 - inserted }, 'events_ingest');
      } catch {
        deps.logger.error(totals, 'events_storage_error');
        res.status(500).json({ error: 'EVENTS_STORAGE_FAILED' });
        return;
      }
      res.status(204).end();
    }),
  );

  return router;
}
