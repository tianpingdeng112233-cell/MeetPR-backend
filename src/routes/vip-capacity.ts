import { z } from 'zod';
import { billingDay, lockCoach } from '../services/coach-entitlements';
import { sendContactRequestNotification } from '../services/mail';
import type { VipDeps } from '../services/vip/orders';
import { VipError } from '../services/vip/pricing';
import { route } from './http';

export function capacityRequest({ db, config, logger }: VipDeps) {
  return route(async (req, res) => {
    if (!req.user) throw new VipError('AUTH_INVALID_TOKEN', 401);
    const coach = req.user.id;
    const { wechat, requestedStudents } = z
      .object({
        wechat: z.string().trim().min(1).max(40),
        requestedStudents: z.number().int().min(51).max(1000),
      })
      .strict()
      .parse(req.body);
    const row = await db.transaction().execute(async (trx) => {
      if (!(await lockCoach(trx, coach))) throw new VipError('COACH_NOT_FOUND', 404);
      const now = new Date(),
        start = new Date(billingDay(now) + 'T00:00:00+08:00');
      const usage = await trx
        .selectFrom('contact_requests')
        .select((eb) => eb.fn.countAll().as('n'))
        .where('coach_user_id', '=', coach)
        .where('kind', '=', 'vip_capacity')
        .where('created_at', '>=', start)
        .where('created_at', '<', new Date(start.getTime() + 86400000))
        .executeTakeFirstOrThrow();
      if (Number(usage.n) >= 3) throw new VipError('RATE_LIMITED', 429);
      const info = await trx
        .selectFrom('users')
        .leftJoin('coach_profiles', 'coach_profiles.user_id', 'users.id')
        .select(['phone', 'display_name'])
        .where('users.id', '=', coach)
        .executeTakeFirstOrThrow();
      if (!info.phone) throw new VipError('COACH_PHONE_REQUIRED');
      return trx
        .insertInto('contact_requests')
        .values({
          kind: 'vip_capacity',
          coach_user_id: coach,
          name: Array.from(info.display_name ?? info.phone)
            .slice(0, 30)
            .join(''),
          reach: info.phone,
          wechat,
          requested_students: requestedStudents,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    if (config.CONTACT_NOTIFY_EMAIL) {
      try {
        if (!config.EMAIL_FROM || !config.RESEND_API_KEY) throw new Error();
        await sendContactRequestNotification({
          ...row,
          message: `微信号：${wechat}\n申请人数：${String(requestedStudents)}`,
          to: config.CONTACT_NOTIFY_EMAIL,
          from: config.EMAIL_FROM,
          apiKey: config.RESEND_API_KEY,
        });
      } catch {
        logger.error({ contactRequestId: row.id }, 'contact_notification_failed');
      }
    }
    res.status(201).json({ ok: true });
  });
}
