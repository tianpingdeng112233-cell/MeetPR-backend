import type { OssService } from '../services/oss';
import { deleteImage } from '../services/referral/payout';
import bcrypt from 'bcrypt';
import { Router, type Router as ExpressRouter } from 'express';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { z } from 'zod';

import type { Config } from '../config';
import type { Database } from '../db/types';
import { requireRole } from '../middleware/auth';
import { appleCredentials, revokeAppleRefreshToken } from '../services/apple';
import { storePasswordAndRevokeSessions } from '../services/password';
import { BCRYPT_COST } from './auth/constants';
import { ChangePasswordBodySchema } from './auth/schemas';
import { route, validationEnvelope } from './http';
import { isSupportedTimeZone } from '../utils/timezone';

export interface MeRouterDeps {
  oss?: OssService | undefined;
  config: Pick<
    Config,
    | 'COACH_SELF_SIGNUP_ENABLED'
    | 'STUDENT_PHONE_AUTH_ENABLED'
    | 'APPLE_CLIENT_ID'
    | 'SIWA_KEY_ID'
    | 'SIWA_TEAM_ID'
    | 'SIWA_PRIVATE_KEY'
  >;
  db: Kysely<Database>;
  logger: Logger;
  fetch?: typeof fetch;
}

// Each app release numbers its own update notes, so a new release needs no change here (spec 106).
const IntroKeySchema = z.union([
  z.enum(['student_week_dates', 'student_history_picker', 'student_date_calendar']),
  z.string().regex(/^student_update_[1-9]\d{0,3}$/),
]);
const TimezoneBodySchema = z.object({ timezone: z.unknown() }).strict();
const CoachIntroKeySchema = IntroKeySchema.or(z.string().regex(/^coach_web_[a-z0-9_]{1,40}$/));
const COACH_WEB_PREFIX = 'coach_web_';
const COACH_WEB_INTRO_LIMIT = 200;

export function meRouter(deps: MeRouterDeps): ExpressRouter {
  const router = Router();

  router.get(
    '/intros',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const rows = await deps.db
        .selectFrom('user_intro_views')
        .select('intro_key')
        .where('user_id', '=', req.user.id)
        .orderBy('intro_key')
        .execute();
      const seen = rows.map((row) => row.intro_key);
      if (req.user.role !== 'coach') {
        res.json({ seen });
        return;
      }
      const coach = await deps.db
        .selectFrom('users')
        .select('created_at')
        .where('id', '=', req.user.id)
        .executeTakeFirst();
      if (!coach) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      res.json({ seen, registered_at: coach.created_at.toISOString() });
    }),
  );

  router.put(
    '/intros/:key',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const params = z
        .object({ key: req.user.role === 'coach' ? CoachIntroKeySchema : IntroKeySchema })
        .safeParse(req.params);
      if (!params.success) {
        res.status(400).json(validationEnvelope(params.error));
        return;
      }
      const userId = req.user.id;
      const { key } = params.data;
      if (!key.startsWith(COACH_WEB_PREFIX)) {
        await deps.db
          .insertInto('user_intro_views')
          .values({ user_id: userId, intro_key: key })
          .onConflict((oc) => oc.columns(['user_id', 'intro_key']).doNothing())
          .execute();
        res.status(204).end();
        return;
      }

      const status = await deps.db.transaction().execute(async (trx) => {
        // Serialize writes per coach before counting, even when there are no views yet.
        const coach = await trx
          .selectFrom('users')
          .select('id')
          .where('id', '=', userId)
          .forUpdate()
          .executeTakeFirst();
        if (!coach) return 401;

        const inserted = await sql<{ intro_key: string }>`
          INSERT INTO user_intro_views (user_id, intro_key)
          SELECT ${userId}::uuid, ${key}::text
          FROM (
            SELECT count(*) AS used FROM user_intro_views
            WHERE user_id = ${userId}
              AND substring(intro_key, 1, ${COACH_WEB_PREFIX.length}) = ${COACH_WEB_PREFIX}
          ) quota
          WHERE quota.used < ${COACH_WEB_INTRO_LIMIT}
          ON CONFLICT (user_id, intro_key) DO NOTHING
          RETURNING intro_key
        `.execute(trx);
        if (inserted.rows.length) return 204;

        // A retry is successful even if the coach has reached the limit.
        const existing = await trx
          .selectFrom('user_intro_views')
          .select('intro_key')
          .where('user_id', '=', userId)
          .where('intro_key', '=', key)
          .executeTakeFirst();
        return existing ? 204 : 409;
      });
      if (status === 401) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (status === 409) {
        res.status(409).json({ error: 'INTRO_LIMIT' });
        return;
      }
      res.status(204).end();
    }),
  );

  router.patch(
    '/timezone',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      const body = TimezoneBodySchema.safeParse(req.body);
      if (!body.success) {
        const onlyTimezoneIssue = body.error.issues.every(
          (issue) => issue.path.length === 1 && issue.path[0] === 'timezone',
        );
        res
          .status(400)
          .json(onlyTimezoneIssue ? { error: 'INVALID_TIMEZONE' } : validationEnvelope(body.error));
        return;
      }
      if (!isSupportedTimeZone(body.data.timezone)) {
        res.status(400).json({ error: 'INVALID_TIMEZONE' });
        return;
      }
      const timezone = body.data.timezone;

      const userId = req.user.id;
      const previousTimezone = await deps.db.transaction().execute(async (trx) => {
        const user = await trx
          .selectFrom('users')
          .select('timezone')
          .where('id', '=', userId)
          .forUpdate()
          .executeTakeFirst();
        if (!user) return null;
        if (user.timezone !== timezone) {
          await trx
            .updateTable('users')
            .set({ timezone, updated_at: sql<Date>`now()` })
            .where('id', '=', userId)
            .execute();
        }
        return user.timezone;
      });
      if (previousTimezone === null) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }
      if (previousTimezone !== timezone) {
        deps.logger.info({ userId, previousTimezone, timezone }, 'user_timezone_changed');
      }
      res.status(204).end();
    }),
  );

  router.get(
    '/',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const showPassword =
        deps.config.STUDENT_PHONE_AUTH_ENABLED === true &&
        (req.user.role === 'coached_student' || req.user.role === 'self_train_student');
      const user = await deps.db
        .selectFrom('users')
        .select(['id', 'phone', 'email', 'role', 'created_at'])
        .$if(showPassword, (q) => q.select('password_set'))
        .where('id', '=', req.user.id)
        .executeTakeFirst();
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const showTourStatus = deps.config.COACH_SELF_SIGNUP_ENABLED && user.role === 'coach';
      const profile = showTourStatus
        ? await deps.db
            .selectFrom('coach_profiles')
            .select('tour_completed_at')
            .where('user_id', '=', user.id)
            .executeTakeFirst()
        : undefined;
      res.status(200).json({
        user: {
          ...(showPassword && { hasPassword: user.password_set }),
          ...(showTourStatus && { tourPending: profile?.tour_completed_at === null }),
          id: user.id,
          phone: user.phone,
          email: user.email,
          role: user.role,
          createdAt: user.created_at.toISOString(),
        },
      });
    }),
  );

  // Account deletion (spec 011 §1, Apple 5.1.1(v)). Students only.
  // Coach offboarding requires a separate policy for shared records.
  router.delete(
    '/',
    requireRole('coached_student', 'self_train_student'),
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const appleIdentity = await deps.db
        .selectFrom('user_identities')
        .select('apple_refresh_token')
        .where('user_id', '=', req.user.id)
        .where('provider', '=', 'apple')
        .executeTakeFirst();
      if (appleIdentity?.apple_refresh_token) {
        const credentials = appleCredentials(deps.config);
        if (credentials === null) {
          deps.logger.warn({ userId: req.user.id }, 'apple_token_revoke_not_configured');
        } else {
          try {
            await revokeAppleRefreshToken(
              credentials,
              appleIdentity.apple_refresh_token,
              deps.fetch,
            );
          } catch (error: unknown) {
            deps.logger.error({ err: error, userId: req.user.id }, 'apple_token_revoke_failed');
          }
        }
      }

      // Student-owned rows cascade. Analytics and actor references detach
      // where the record survives (0106). A repeat delete still returns 204.
      const user = req.user.id;
      const image = await deps.db.transaction().execute(async (trx) => {
        let key: string | undefined;
        if (deps.oss) {
          await trx
            .selectFrom('users')
            .select('id')
            .where('id', '=', user)
            .forUpdate()
            .executeTakeFirst();
          key = (
            await trx
              .selectFrom('referral_payouts')
              .select('object_key')
              .where('user_id', '=', user)
              .executeTakeFirst()
          )?.object_key;
        }
        await trx.deleteFrom('users').where('id', '=', user).execute();
        return key;
      });
      if (deps.oss && image) await deleteImage(deps.oss, deps.logger, image);
      deps.logger.info({ userId: req.user.id, role: req.user.role }, 'account_deleted');
      res.status(204).end();
    }),
  );

  // Password change (spec 011 §2): verify the old, store the new, revoke
  // every refresh token so other devices fall back to the login screen.
  router.put(
    '/password',
    route(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const body = ChangePasswordBodySchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json(validationEnvelope(body.error));
        return;
      }

      const user = await deps.db
        .selectFrom('users')
        .select(['id', 'password_hash'])
        .where('id', '=', req.user.id)
        .executeTakeFirst();
      if (!user) {
        res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
        return;
      }

      const matches = await bcrypt.compare(body.data.old_password, user.password_hash);
      if (!matches) {
        res.status(403).json({ error: 'PASSWORD_MISMATCH' });
        return;
      }

      // Rotate the password and revoke every device session atomically.
      const passwordHash = await bcrypt.hash(body.data.new_password, BCRYPT_COST);
      const userId = req.user.id;
      await deps.db.transaction().execute(async (trx) => {
        await storePasswordAndRevokeSessions(trx, userId, passwordHash);
      });
      deps.logger.info({ userId }, 'password_changed');
      res.status(204).end();
    }),
  );

  return router;
}
