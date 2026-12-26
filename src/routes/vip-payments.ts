import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
  type Router as ExpressRouter,
} from 'express';
import { capacityRequest } from './vip-capacity';
import { normalizeDateOnly } from '../utils/date';
import { z } from 'zod';
import { requireRole } from '../middleware/auth';
import { createVipOrders, type VipDeps } from '../services/vip/orders';
import { tiers, VipError } from '../services/vip/pricing';
import { route } from './http';

export const vipId = z.string().uuid();
export const selection = z.object({
  kind: z.enum(['open', 'renew', 'upgrade']),
  tier: z.enum(['starter', 'growth', 'senior']),
  coupon: z
    .string()
    .regex(/^[A-Z0-9]{1,64}$/)
    .optional(),
});
export function actorId(req: Request) {
  if (!req.user) throw new VipError('AUTH_INVALID_TOKEN', 401);
  return req.user.id;
}
export const vipErrors: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  if (err instanceof VipError) {
    res.status(err.status).json({
      error: err.message,
      ...(err.message === 'INVALID_COUPON' ? { couponValid: false, couponPercentOff: null } : {}),
    });
    return;
  }
  if (
    err instanceof z.ZodError ||
    (err && typeof err === 'object' && 'type' in err && err.type === 'entity.parse.failed')
  ) {
    res.status(422).json({ error: 'VALIDATION_FAILED' });
    return;
  }
  res.status(503).json({ error: 'VIP_SERVICE_UNAVAILABLE' });
};
export function vipRouters(deps: VipDeps) {
  const orders = createVipOrders(deps);
  const coach = Router(),
    dev = Router(),
    notifications = Router();
  coach.use(requireRole('coach'), express.json());
  coach.get('/tiers', (_req, res) => {
    res.json({
      tiers: Object.entries(tiers).map(([tier, { limit, cents }]) => ({
        tier,
        studentLimit: limit,
        listCents: cents,
      })),
    });
  });
  coach.post(
    '/code',
    route(async (req, res) => {
      const { code, source } = z
        .object({
          code: z.string().trim().toUpperCase(),
          source: z.enum(['link', 'code']).default('code'),
        })
        .strict()
        .parse(req.body);
      res.json(await orders.code(actorId(req), code, source));
    }),
  );
  coach.post('/capacity-requests', capacityRequest(deps));
  coach.post(
    '/quote',
    route(async (req, res) => {
      res.json(await orders.quote(actorId(req), selection.strict().parse(req.body)));
    }),
  );
  coach.post(
    '/orders',
    route(async (req, res) => {
      const body = selection
        .extend({
          channel: z.enum(['wechat', 'alipay']),
          expectedPayableCents: z.number().int().positive().optional(),
        })
        .strict()
        .parse(req.body);
      res
        .status(201)
        .json(await orders.create(actorId(req), body, body.channel, body.expectedPayableCents));
    }),
  );
  coach.get(
    '/orders/:id',
    route(async (req, res) => {
      const o = await orders.get(
        actorId(req),
        vipId.parse(req.params.id),
        req.query.refresh === 'true',
      );
      res.json({
        orderId: o.id,
        status: o.status,
        tier: o.tier,
        kind: o.kind,
        payableCents: o.payable_cents,
        paidAt: o.paid_at,
        until: o.period_until ? normalizeDateOnly(o.period_until) : null,
        expiresAt: o.expires_at,
        needsRefund: o.needs_refund,
      });
    }),
  );
  coach.get(
    '/orders',
    route(async (req, res) => {
      const statuses = z
        .string()
        .default('paid,refunded')
        .transform((s) => s.split(',').map((v) => z.enum(['paid', 'refunded']).parse(v)))
        .parse(req.query.status);
      const rows = await deps.db
        .selectFrom('vip_orders')
        .select([
          'id',
          'kind',
          'tier',
          'payable_cents',
          'paid_at',
          'period_until',
          'channel',
          'status',
          'needs_refund',
        ])
        .where('coach_user_id', '=', actorId(req))
        .where('status', 'in', statuses)
        .orderBy('paid_at', 'desc')
        .orderBy('id', 'desc')
        .limit(50)
        .execute();
      res.json({ orders: rows });
    }),
  );
  dev.post(
    '/orders/:id/simulate-paid',
    requireRole('coach'),
    route(async (req, res) => {
      const o = await orders.simulate(actorId(req), vipId.parse(req.params.id));
      res.json({ status: o.status, needsRefund: o.needs_refund });
    }),
  );
  const fail = (channel: string) => {
    deps.logger.warn({ channel }, 'vip_notification_rejected');
  };
  notifications.post(
    '/wechat/notify',
    express.raw({ type: 'application/json', limit: '64kb', inflate: false }),
    route(async (req, res) => {
      try {
        if (!orders.wx || !Buffer.isBuffer(req.body)) throw new Error();
        await orders.receive('wechat', orders.wx.notify(req.body, req.headers));
        res.status(204).end();
      } catch {
        fail('wechat');
        res.status(400).json({ code: 'FAIL', message: 'invalid notification' });
      }
    }),
  );
  notifications.post(
    '/alipay/notify',
    express.urlencoded({ extended: false, limit: '64kb', inflate: false }),
    route(async (req, res) => {
      try {
        if (!orders.ali) throw new Error();
        const receipt = orders.ali.notify(req.body);
        if (receipt) await orders.receive('alipay', receipt);
        res.type('text/plain').send('success');
      } catch {
        fail('alipay');
        res.status(400).type('text/plain').send('failure');
      }
    }),
  );
  const parseFailure: ErrorRequestHandler = (_err, req, res, _next) => {
    if (req.path === '/alipay/notify') {
      fail('alipay');
      res.status(400).type('text/plain').send('failure');
    } else {
      fail('wechat');
      res.status(400).json({ code: 'FAIL', message: 'invalid notification' });
    }
  };
  notifications.use(parseFailure);
  dev.use(vipErrors);
  return {
    coach: coach as ExpressRouter,
    dev: dev as ExpressRouter,
    notifications: notifications as ExpressRouter,
  };
}
