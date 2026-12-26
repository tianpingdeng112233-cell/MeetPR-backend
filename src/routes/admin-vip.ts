import { randomBytes } from 'node:crypto';
import express, { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types';
import { reverseReward } from '../services/referral/ledger';
import { lockPurchaser } from '../services/vip/orders';
import { entitlementRow } from '../services/coach-entitlements';
import { VipError } from '../services/vip/pricing';
import { isIsoCalendarDate } from '../utils/date';
import { route } from './http';
import { actorId, vipErrors, vipId } from './vip-payments';
const coupon = z
  .object({
    code: z
      .string()
      .regex(/^[A-Z0-9]{1,64}$/)
      .optional(),
    percent_off: z.number().int().min(1).max(99),
    valid_from: z.string().refine(isIsoCalendarDate),
    valid_until: z.string().refine(isIsoCalendarDate),
    max_uses: z.number().int().positive().max(2147483647).nullish(),
    note: z.string().trim().max(500).nullish(),
  })
  .strict()
  .refine((v) => v.valid_from <= v.valid_until);
const offset = z.coerce.number().int().min(0).max(2147483647).default(0);
export function adminVipRouter(db: Kysely<Database>): ExpressRouter {
  const router = Router();
  router.use(express.json());
  router.get(
    '/coupons',
    route(async (req, res) => {
      res.json({
        coupons: await db
          .selectFrom('vip_coupons')
          .selectAll()
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(100)
          .offset(offset.parse(req.query.offset))
          .execute(),
      });
    }),
  );
  router.post(
    '/coupons',
    route(async (req, res) => {
      const body = coupon.parse(req.body);
      const code = body.code ?? randomBytes(6).toString('hex').toUpperCase();
      const referral = await db
        .selectFrom('referral_codes')
        .select('user_id')
        .where('code', '=', code)
        .executeTakeFirst();
      if (referral) throw new VipError('COUPON_EXISTS', 409);
      const row = await db
        .insertInto('vip_coupons')
        .values({
          ...body,
          code,
          created_by: actorId(req),
        })
        .onConflict((oc) => oc.column('code').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new VipError('COUPON_EXISTS', 409);
      res.status(201).json(row);
    }),
  );
  router.post(
    '/coupons/:id/disable',
    route(async (req, res) => {
      const row = await db
        .updateTable('vip_coupons')
        .set({ disabled_at: new Date() })
        .where('id', '=', vipId.parse(req.params.id))
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new VipError('COUPON_NOT_FOUND', 404);
      res.json(row);
    }),
  );
  router.get(
    '/orders',
    route(async (req, res) => {
      let query = db.selectFrom('vip_orders').selectAll();
      if (req.query.coach_user_id !== undefined)
        query = query.where('coach_user_id', '=', vipId.parse(req.query.coach_user_id));
      if (req.query.status !== undefined)
        query = query.where(
          'status',
          '=',
          z.enum(['paid', 'refunded', 'pending', 'closed']).parse(req.query.status),
        );
      res.json({
        orders: await query
          .orderBy('needs_refund', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(100)
          .offset(offset.parse(req.query.offset))
          .execute(),
      });
    }),
  );
  router.post(
    '/orders/:id/refund',
    route(async (req, res) => {
      const id = vipId.parse(req.params.id),
        { note } = z.object({ note: z.string().trim().min(1).max(1000) }).parse(req.body);
      const order = await db.transaction().execute(async (trx) => {
        const ref = await trx
          .selectFrom('vip_orders')
          .select('coach_user_id')
          .where('id', '=', id)
          .executeTakeFirst();
        if (!ref) throw new VipError('ORDER_NOT_FOUND', 404);
        await lockPurchaser(trx, ref.coach_user_id);
        const current = await trx
          .selectFrom('vip_orders')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        if (current.status === 'refunded') return current;
        if (current.status !== 'paid') throw new VipError('ORDER_NOT_PAID', 409);
        const row = await trx
          .updateTable('vip_orders')
          .set({
            status: 'refunded',
            needs_refund: false,
            refunded_at: new Date(),
            refund_note: note,
          })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await reverseReward(trx, id);
        await trx
          .insertInto('coach_entitlements')
          .values({ coach_user_id: ref.coach_user_id })
          .onConflict((oc) => oc.doNothing())
          .execute();
        const snapshot = JSON.stringify(await entitlementRow(trx, ref.coach_user_id));
        await trx
          .insertInto('coach_entitlement_events')
          .values({
            coach_user_id: ref.coach_user_id,
            kind: 'refund',
            actor_user_id: actorId(req),
            before: snapshot,
            after: snapshot,
            note: row.out_trade_no + ' ' + note,
          })
          .execute();
        return row;
      });
      res.json(order);
    }),
  );
  router.use(vipErrors);
  return router;
}
