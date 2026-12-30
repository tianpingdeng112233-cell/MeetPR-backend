import type { ContentFilter } from '../../services/content-filter';
import type { Logger } from '../../logger';
import type { Transaction } from 'kysely';
import { WEB_LOGIN_ROLES, type Database, type UserRole } from '../../db/types';
import { requireRole } from '../../middleware/auth';
import { storePasswordAndRevokeSessions } from '../../services/password';
import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { BCRYPT_COST } from './constants';
import { PasswordSchema } from './schemas';
import { createSession, signTokenPair, toClientUser } from './index';
import { createDefaultCoachInvite } from '../../services/coachApplications';
import {
  startCoachTrial,
  entitlementRow,
  recordPhoneTrial,
} from '../../services/coach-entitlements';
import { Router, type Request, type ErrorRequestHandler, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import {
  CoachSignupError,
  requestCoachOtp,
  withCoachOtp,
  type CoachSignupDeps,
} from '../../services/coach-signup';
import { route } from '../http';

// Express routes are case insensitive and allow a trailing slash. Cover malformed
// JSON as well: the body parser runs before these routes and can retain raw input.
export function isCoachSignupRequest(req: {
  method?: string | undefined;
  url?: string | undefined;
}) {
  const path = req.url?.split('?', 1)[0] ?? '';
  return (
    req.method === 'POST' &&
    /^\/(auth\/coach\/(sms|register|sms-login|reset-password)|coach\/(phone|tour\/complete))\/?$/i.test(
      path,
    )
  );
}

const phone = z.string().regex(/^\+861\d{10}$/);
const verification = z.object({ phone, code: z.string().regex(/^\d{6}$/) });
const resetBody = verification.extend({ password: PasswordSchema });
const registerBody = resetBody.extend({
  displayName: z.string().trim().min(1).max(100),
  agreed: z.literal(true),
});
const smsBody = z.object({ phone, purpose: z.enum(['register', 'login', 'reset', 'bind']) });

export function coachSignupErrorHandler(
  logger: Logger,
  matches: (req: Request) => boolean = isCoachSignupRequest,
  failureEvent = 'coach_signup_request_failed',
): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (!matches(req) || res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof CoachSignupError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    // Body-parser, database and delivery errors can include submitted values.
    const type = (err as { type?: string }).type;
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: 'VALIDATION_ERROR' });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: 'payload_too_large' });
      return;
    }
    logger.error({ path: req.path }, failureEvent);
    res.status(500).json({ error: 'internal_error' });
  };
}

async function issueCoachSession(
  deps: CoachSignupDeps,
  trx: Transaction<Database>,
  user: Parameters<typeof toClientUser>[0],
) {
  const jti = randomUUID();
  await createSession(trx, user.id, jti);
  return {
    user: toClientUser(user),
    ...signTokenPair(deps.config, user.id, user.role, jti),
    needsPhone: false,
  };
}

async function smsCoach(
  trx: Transaction<Database>,
  phone: string,
  accountId: string | null,
  roles: readonly UserRole[],
) {
  const user =
    accountId &&
    (await trx
      .selectFrom('users')
      .select(['id', 'phone', 'role', 'created_at'])
      .where('id', '=', accountId)
      .where('phone', '=', phone)
      .where('role', 'in', roles)
      .forUpdate()
      .executeTakeFirst());
  if (!user) throw new CoachSignupError(404, 'COACH_NOT_FOUND');
  return user;
}

export function coachSignupRouter(
  deps: CoachSignupDeps & {
    requireAuth: RequestHandler;
    logger: Logger;
    contentBlocked: ContentFilter;
  },
) {
  const router = Router();
  router.post(
    '/auth/coach/sms',
    rateLimit({
      windowMs: 60000,
      limit: 20,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'SMS_RATE_LIMITED' },
    }),
    route(async (req, res) => {
      const body = smsBody.safeParse(req.body);
      if (!body.success) throw new CoachSignupError(422, 'VALIDATION_ERROR');
      const result = await requestCoachOtp(deps, body.data.phone, body.data.purpose);
      if (result) res.json(result);
      else res.status(204).end();
    }),
  );
  router.post(
    '/auth/coach/register',
    route(async (req, res) => {
      const body = registerBody.safeParse(req.body);
      if (!body.success) throw new CoachSignupError(422, 'VALIDATION_ERROR');
      const { phone, code, password, displayName } = body.data;
      if (await deps.contentBlocked(displayName, 'nickname', req)) {
        res.status(422).json({ error: 'CONTENT_BLOCKED' });
        return;
      }
      const signup = await withCoachOtp(deps, phone, 'register', code, async (trx) => {
        const user = await trx
          .insertInto('users')
          .values({ phone, role: 'coach', password_hash: await bcrypt.hash(password, BCRYPT_COST) })
          .onConflict((oc) => oc.doNothing())
          .returning(['id', 'phone', 'role', 'created_at'])
          .executeTakeFirst();
        if (!user) throw new CoachSignupError(409, 'COACH_PHONE_TAKEN');
        await trx
          .insertInto('coach_profiles')
          .values({ user_id: user.id, display_name: displayName, tour_completed_at: null })
          .execute();
        await createDefaultCoachInvite(trx, user.id);
        await startCoachTrial(trx, user.id, null, deps.config.TRIAL_LEDGER_KEY);
        return issueCoachSession(deps, trx, user);
      });
      req.auditActor = { id: signup.user.id, role: signup.user.role };
      res.status(201).json(signup);
    }),
  );
  router.post(
    '/auth/coach/sms-login',
    route(async (req, res) => {
      const body = verification.safeParse(req.body);
      if (!body.success) throw new CoachSignupError(422, 'VALIDATION_ERROR');
      const { phone, code } = body.data;
      const login = await withCoachOtp(deps, phone, 'login', code, async (trx, accountId) =>
        issueCoachSession(deps, trx, await smsCoach(trx, phone, accountId, WEB_LOGIN_ROLES)),
      );
      req.auditActor = { id: login.user.id, role: login.user.role };
      deps.logger.info(
        { reqId: req.id, userId: login.user.id, role: login.user.role },
        'auth_sms_login_success',
      );
      res.json(login);
    }),
  );
  router.post(
    '/auth/coach/reset-password',
    route(async (req, res) => {
      const body = resetBody.safeParse(req.body);
      if (!body.success) throw new CoachSignupError(422, 'VALIDATION_ERROR');
      const { phone, code, password } = body.data;
      req.auditActor = await withCoachOtp(deps, phone, 'reset', code, async (trx, accountId) => {
        const user = await smsCoach(trx, phone, accountId, ['coach']);
        await storePasswordAndRevokeSessions(
          trx,
          user.id,
          await bcrypt.hash(password, BCRYPT_COST),
        );
        return { id: user.id, role: user.role };
      });
      res.status(204).end();
    }),
  );
  router.post(
    '/coach/phone',
    deps.requireAuth,
    requireRole('coach'),
    route(async (req, res) => {
      const body = verification.safeParse(req.body);
      if (!body.success) throw new CoachSignupError(422, 'VALIDATION_ERROR');
      const { phone, code } = body.data;
      if (!req.user) throw new CoachSignupError(401, 'AUTH_INVALID_TOKEN');
      const userId = req.user.id;
      const coach = await deps.db
        .selectFrom('users')
        .select('phone')
        .where('id', '=', userId)
        .where('role', '=', 'coach')
        .executeTakeFirst();
      if (!coach) throw new CoachSignupError(404, 'COACH_NOT_FOUND');
      if (coach.phone) throw new CoachSignupError(409, 'COACH_PHONE_ALREADY_BOUND');
      await withCoachOtp(deps, phone, 'bind', code, async (trx, _accountId, digest) => {
        try {
          const bound = await trx
            .updateTable('users')
            .set({ phone, updated_at: new Date() })
            .where('id', '=', userId)
            .where('role', '=', 'coach')
            .where('phone', 'is', null)
            .returning('id')
            .executeTakeFirst();
          if (!bound) throw new CoachSignupError(409, 'COACH_PHONE_ALREADY_BOUND');
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
            throw new CoachSignupError(409, 'COACH_PHONE_TAKEN');
          throw error;
        }
        const entitlement = await entitlementRow(trx, userId);
        if (entitlement?.trial_started_on)
          await recordPhoneTrial(trx, digest, entitlement.trial_started_on);
      });
      res.json({ needsPhone: false });
    }),
  );
  router.post(
    '/coach/tour/complete',
    deps.requireAuth,
    requireRole('coach'),
    route(async (req, res) => {
      if (!req.user) throw new CoachSignupError(401, 'AUTH_INVALID_TOKEN');
      await deps.db
        .updateTable('coach_profiles')
        .set({ tour_completed_at: new Date() })
        .where('user_id', '=', req.user.id)
        .where('tour_completed_at', 'is', null)
        .execute();
      res.status(204).end();
    }),
  );
  return router;
}
