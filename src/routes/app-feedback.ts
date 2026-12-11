import { raw, Router, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import type { Kysely } from 'kysely';
import type { Config } from '../config';
import type { Database } from '../db/types';
import type { Logger } from '../logger';
import { requireRole } from '../middleware/auth';
import { sendAppFeedbackNotification } from '../services/mail';
import { route } from './http';

const fields = z
  .object({
    category: z.enum(['usage', 'suggestion', 'complaint']),
    message: z
      .string()
      .trim()
      .min(1)
      .refine((value) => Array.from(value).length <= 500),
    appVersion: z.string().trim().min(1),
    build: z.string().trim().min(1),
    platform: z.enum(['ios', 'android']),
  })
  .strict();

class FeedbackError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}

async function parseFeedback(req: Request) {
  const invalid = () => new FeedbackError(422, 'VALIDATION_FAILED');
  if (!req.is('multipart/form-data') || !Buffer.isBuffer(req.body)) throw invalid();
  const data = await new Response(req.body, {
    headers: { 'Content-Type': req.get('Content-Type') ?? '' },
  })
    // The Express raw parser has already bounded this buffer to 7 MiB.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- decode the bounded buffer with Node’s multipart parser
    .formData()
    .catch(() => {
      throw invalid();
    });
  const screenshots = data.getAll('screenshots');
  if (screenshots.length > 3 || !screenshots.every((file) => typeof file !== 'string'))
    throw invalid();
  if (screenshots.some((file) => file.size > 2 * 1024 * 1024))
    throw new FeedbackError(413, 'PAYLOAD_TOO_LARGE');
  if (screenshots.some((file) => file.type !== 'image/jpeg' && file.type !== 'image/png'))
    throw invalid();
  data.delete('screenshots');
  const parsed = fields.safeParse(Object.fromEntries(data));
  // The strict schema requires five distinct fields. Reject duplicated names as well.
  if (!parsed.success || [...data.keys()].length !== Object.keys(fields.shape).length)
    throw invalid();
  return { ...parsed.data, screenshots };
}

async function storeFeedback(
  db: Kysely<Database>,
  userId: string,
  form: Awaited<ReturnType<typeof parseFeedback>>,
) {
  return db.transaction().execute(async (trx) => {
    // Serialize this user's quota check and insert across concurrent requests and replicas.
    const account = await trx
      .selectFrom('users')
      .select('email')
      .where('id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!account) throw new FeedbackError(401, 'AUTH_INVALID_TOKEN');
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const usage = await trx
      .selectFrom('contact_requests')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('user_id', '=', userId)
      .where('kind', '=', 'app_feedback')
      .where('created_at', '>', cutoff)
      .executeTakeFirstOrThrow();
    if (Number(usage.n) >= 5) throw new FeedbackError(429, 'RATE_LIMITED');
    const profile = await trx
      .selectFrom('student_profiles')
      .select('display_name')
      .where('user_id', '=', userId)
      .executeTakeFirst();
    const nickname = profile?.display_name ?? null;
    const email =
      account.email ??
      (
        await trx
          .selectFrom('user_identities')
          .select('email_at_provider')
          .where('user_id', '=', userId)
          .where('email_at_provider', 'is not', null)
          .orderBy('created_at', 'asc')
          .orderBy('provider', 'asc')
          .executeTakeFirst()
      )?.email_at_provider ??
      null;
    const contact = await trx
      .insertInto('contact_requests')
      .values({
        kind: 'app_feedback',
        user_id: userId,
        category: form.category,
        message: form.message,
        name: Array.from(nickname ?? '学员')
          .slice(0, 30)
          .join(''),
        reach: email && Array.from(email).length <= 60 ? email : userId,
        app_version: form.appVersion,
        build: form.build,
        platform: form.platform,
        screenshot_count: form.screenshots.length,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();
    return { contact, email, nickname };
  });
}

export function appFeedbackRouter({
  db,
  config,
  logger,
}: {
  db: Kysely<Database>;
  config: Config;
  logger: Logger;
}): Router {
  const router = Router();
  const errors: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
    if (err instanceof FeedbackError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err && typeof err === 'object' && 'type' in err) {
      if (err.type === 'entity.too.large') res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
      else res.status(422).json({ error: 'VALIDATION_FAILED' });
      return;
    }
    // Database and parser errors may contain the original form or screenshot bytes.
    logger.error('app_feedback_storage_failed');
    res.status(500).json({ error: 'internal_error' });
  };
  router.post(
    '/feedback',
    requireRole('coached_student', 'self_train_student'),
    raw({ type: 'multipart/form-data', limit: '7mb', inflate: false }),
    route(async (req, res) => {
      if (!req.user) throw new FeedbackError(401, 'AUTH_INVALID_TOKEN');
      const userId = req.user.id;
      const form = await parseFeedback(req);
      const { contact, email, nickname } = await storeFeedback(db, userId, form);
      if (!config.FEEDBACK_NOTIFY_EMAIL) {
        logger.warn({ contactRequestId: contact.id }, 'app_feedback_notification_unconfigured');
      } else {
        try {
          if (!config.EMAIL_FROM || !config.RESEND_API_KEY)
            throw new Error('Mail transport is not configured');
          const coaches = await db
            .selectFrom('bind_requests')
            .leftJoin('coach_profiles', 'coach_profiles.user_id', 'bind_requests.coach_id')
            .select('coach_profiles.display_name')
            .where('bind_requests.student_id', '=', userId)
            .where('bind_requests.status', '=', 'accepted')
            .orderBy('bind_requests.coach_id')
            .execute();
          await sendAppFeedbackNotification({
            ...form,
            userId,
            email,
            nickname,
            coachNames: coaches.map((c) => c.display_name ?? '未设置昵称'),
            createdAt: contact.created_at,
            apiKey: config.RESEND_API_KEY,
            from: config.EMAIL_FROM,
            to: config.FEEDBACK_NOTIFY_EMAIL,
          });
        } catch {
          logger.error({ contactRequestId: contact.id }, 'app_feedback_notification_failed');
        }
      }
      res.status(201).json({ ok: true });
    }),
    errors,
  );
  return router;
}
