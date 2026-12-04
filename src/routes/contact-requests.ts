import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { json, Router, type ErrorRequestHandler, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Logger } from '../logger';
import type { Config } from '../config';
import { sendContactRequestNotification } from '../services/mail';
import type { Database } from '../db/types';
import { route } from './http';

export const contactRequestsPath = '/public/contact-requests';

export const contactRequestsCors = cors({
  origin: (origin, done) => {
    done(null, origin === 'https://meetpr.cn' || origin === 'https://www.meetpr.cn');
  },
  methods: ['POST'],
  allowedHeaders: ['content-type'],
});

// JSON parser errors can contain the entire raw body. Handle them before the
// shared error logger sees the request, including when JSON decoding fails.
function contactRequestsBody() {
  const limit = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited' },
  });
  const invalidJson: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
    if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.too.large') {
      res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    res.status(422).json({ error: 'VALIDATION_FAILED' });
  };
  return [limit, json({ limit: '1mb' }), invalidJson];
}

const form = z.object({
  name: z.string().trim().min(1).max(30),
  reach: z.string().trim().min(1).max(60),
  message: z.string().trim().max(500).optional(),
});

export function contactRequestsRouter({
  db,
  config,
  logger,
}: {
  db: Kysely<Database>;
  config: Config;
  logger: Logger;
}): ExpressRouter {
  const router = Router();
  router.post(
    contactRequestsPath,
    ...contactRequestsBody(),
    route(async (req, res) => {
      const parsed = form.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({ error: 'VALIDATION_FAILED' });
        return;
      }
      const body = parsed.data;
      const contact = await db
        .insertInto('contact_requests')
        .values({
          kind: 'site_contact',
          name: body.name,
          reach: body.reach,
          message: body.message === '' ? null : (body.message ?? null),
        })
        .returning(['id', 'kind', 'name', 'reach', 'message', 'created_at'])
        .executeTakeFirstOrThrow()
        .catch(() => {
          // Database errors can include the submitted values.
          throw new Error('contact_request_insert_failed');
        });
      if (config.CONTACT_NOTIFY_EMAIL) {
        try {
          if (!config.EMAIL_FROM || !config.RESEND_API_KEY)
            throw new Error('Mail transport is not configured');
          await sendContactRequestNotification({
            ...contact,
            to: config.CONTACT_NOTIFY_EMAIL,
            from: config.EMAIL_FROM,
            apiKey: config.RESEND_API_KEY,
          });
        } catch {
          logger.error({ contactRequestId: contact.id }, 'contact_notification_failed');
        }
      }
      res.status(201).json({ ok: true });
    }),
  );
  return router;
}
