import rateLimit from 'express-rate-limit';
import bcrypt from 'bcrypt';
import { BCRYPT_COST } from './constants';
import { PasswordSchema, phoneBindingStatus } from './schemas';
import { storePasswordAndRevokeSessions } from '../../services/password';
import { requireRole } from '../../middleware/auth';
import { Router, type Request, type RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { route } from '../http';
import { CoachSignupError as PhoneError } from '../../services/coach-signup';
import {
  type StudentPhoneDeps,
  type StudentSession,
  requireStudentSession,
  registerStudent,
  requestStudentOtp,
  verifyStudent,
  linkPhone,
  setFirstPassword,
  studentRoles,
  studentPhonePattern,
} from '../../services/student-phone';
import { requestedTimeZone } from '../../utils/timezone';
import { createSession, signTokenPair, toClientUser } from './index';

export function isStudentPhoneRequest(req: Request) {
  return (
    (req.method === 'POST' &&
      /^\/(auth\/student\/(sms|register|sms-login|reset-password)|me\/(phone(\/sms)?|password))\/?$/i.test(
        req.path,
      )) ||
    (req.method === 'PUT' && /^\/me\/phone\/?$/i.test(req.path))
  );
}

const phone = z.string().regex(studentPhonePattern);
const otp = z.string().regex(/^\d{6}$/);
const verification = z.object({ phone, code: otp });
const smsBody = z.object({ phone, purpose: z.enum(['register', 'login', 'reset']) });
const resetBody = verification.extend({ password: PasswordSchema });
const changeBody = verification.extend({
  password: z
    .string()
    .refine((value) => Buffer.byteLength(value) <= 72)
    .optional(),
  currentCode: otp.optional(),
});
const passwordBody = z.object({ newPassword: PasswordSchema });
const linkBody = z.union([
  z.object({ purpose: z.literal('current') }).strict(),
  z.object({ purpose: z.enum(['bind', 'change']), phone }),
]);
const registerBody = verification.extend({
  agreed: z.literal(true),
  timezone: z.string().optional(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new PhoneError(422, 'VALIDATION_ERROR');
  return parsed.data;
}

function studentSession(req: Request): StudentSession {
  if (!req.user || req.accessTokenIat === undefined)
    throw new PhoneError(401, 'AUTH_INVALID_TOKEN');
  return { userId: req.user.id, iat: req.accessTokenIat };
}

export function studentPhoneRouter(deps: StudentPhoneDeps & { requireAuth: RequestHandler }) {
  const router = Router();
  const hourly = {
    windowMs: 3600000,
    legacyHeaders: false,
    standardHeaders: 'draft-7' as const,
    message: { error: 'SMS_RATE_LIMITED' },
  };
  router.post(
    '/auth/student/sms',
    rateLimit({ ...hourly, limit: 30 }),
    route(async (req, res) => {
      const { phone, purpose } = parse(smsBody, req.body);
      await requestStudentOtp(deps, { phone, purpose });
      res.status(204).end();
    }),
  );
  router.post(
    '/auth/student/register',
    route(async (req, res) => {
      const body = parse(registerBody, req.body);
      const timezone = requestedTimeZone(body);
      if (!timezone) throw new PhoneError(422, 'VALIDATION_ERROR');
      const registration = await registerStudent(
        deps,
        body.phone,
        body.code,
        timezone,
        async (trx, user) => {
          const jti = randomUUID();
          await createSession(trx, user.id, jti);
          return {
            user: { ...toClientUser(user), email: null },
            ...signTokenPair(deps.config, user.id, user.role, jti),
          };
        },
      );
      req.auditActor = { id: registration.user.id, role: registration.user.role };
      res.status(201).json(registration);
    }),
  );
  router.post(
    '/auth/student/sms-login',
    route(async (req, res) => {
      const { phone, code } = parse(verification, req.body);
      const session = await verifyStudent(deps, phone, code, 'student_login', async (trx, user) => {
        const jti = randomUUID();
        await createSession(trx, user.id, jti);
        return {
          user: toClientUser(user),
          ...phoneBindingStatus(deps.config, user),
          ...signTokenPair(deps.config, user.id, user.role, jti),
        };
      });
      req.auditActor = { id: session.user.id, role: session.user.role };
      res.json(session);
    }),
  );
  router.post(
    '/auth/student/reset-password',
    route(async (req, res) => {
      const { phone, code, password } = parse(resetBody, req.body);
      req.auditActor = await verifyStudent(
        deps,
        phone,
        code,
        'student_reset',
        async (trx, user) => {
          await storePasswordAndRevokeSessions(
            trx,
            user.id,
            await bcrypt.hash(password, BCRYPT_COST),
          );
          await trx
            .updateTable('password_reset_codes')
            .set({ used_at: new Date() })
            .where('user_id', '=', user.id)
            .where('used_at', 'is', null)
            .execute();
          return { id: user.id, role: user.role };
        },
      );
      res.status(204).end();
    }),
  );
  const checkSession: RequestHandler = (req, _res, next) => {
    void requireStudentSession(deps.db, studentSession(req))
      .then(() => {
        next();
      })
      .catch(next);
  };
  const student = [deps.requireAuth, requireRole(...studentRoles), checkSession];
  router.post(
    '/me/phone/sms',
    ...student,
    rateLimit({ ...hourly, limit: 10, keyGenerator: (req) => req.user?.id ?? 'unknown' }),
    route(async (req, res) => {
      const { userId } = studentSession(req);
      await requestStudentOtp(deps, { ...parse(linkBody, req.body), userId });
      res.status(204).end();
    }),
  );
  router.post(
    '/me/phone',
    ...student,
    route(async (req, res) => {
      const { phone, code } = parse(verification, req.body);
      await linkPhone(deps, studentSession(req), { phone, code, purpose: 'bind' });
      res.json({ phone });
    }),
  );
  router.put(
    '/me/phone',
    ...student,
    route(async (req, res) => {
      const body = parse(changeBody, req.body);
      await linkPhone(deps, studentSession(req), { ...body, purpose: 'change' });
      res.json({ phone: body.phone });
    }),
  );
  router.post(
    '/me/password',
    ...student,
    route(async (req, res) => {
      await setFirstPassword(deps, studentSession(req), parse(passwordBody, req.body).newPassword);
      res.status(204).end();
    }),
  );
  return router;
}
