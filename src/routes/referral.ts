import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { OssService } from '../services/oss';
import { storage, maxImageBytes, signedPayout, savePayout } from '../services/referral/payout';
import { Router, type RequestHandler, type Router as ExpressRouter } from 'express';
import { ownCode } from '../services/referral/codes';
import { quotaUsed } from '../services/referral/ledger';
import type { VipDeps } from '../services/vip/orders';
import { billingDay } from '../services/coach-entitlements';
import { normalizeDateOnly } from '../utils/date';
import { route } from './http';
import { actorId } from './vip-payments';

export function referralRouter({
  db,
  config,
  oss,
  logger,
  requireAuth,
  fetchImpl = fetch,
}: VipDeps & { oss?: OssService | undefined; requireAuth: RequestHandler }): ExpressRouter {
  const router = Router();
  // Let app.ts serve the SPA before the API guard can reject a browser navigation.
  router.get('/me', (req, res, next) => {
    if (req.method !== 'GET') {
      next();
      return;
    }
    res.vary('Accept');
    if (req.accepts(['json', 'html']) === 'html') next('router');
    else next();
  });
  router.use(['/me', '/payout'], requireAuth);
  router.get(
    '/me',
    route(async (req, res) => {
      const user = actorId(req);
      const rows = await db
        .selectFrom('referral_rewards as r')
        .leftJoin('coach_profiles as c', 'c.user_id', 'r.coach_user_id')
        .select([
          'r.id',
          'r.status',
          'r.paid_cents',
          'r.reward_cents',
          'r.nth',
          'r.payable_on',
          'r.paid_at',
          'c.display_name',
        ])
        .where('r.referrer_user_id', '=', user)
        .orderBy('r.created_at', 'desc')
        .execute();
      const enabled = config.REFERRAL_ENABLED === true,
        visible = enabled || rows.length > 0;
      const code = visible ? await ownCode(db, user) : null;
      const total = config.REFERRAL_QUOTA ?? 20;
      const payment = await db
        .selectFrom('referral_payouts')
        .select(['type', 'real_name'])
        .where('user_id', '=', user)
        .executeTakeFirst();
      const totals = { pendingCents: 0, paidCents: 0 };
      const rewards = rows.map((row) => {
        const status = row.status === 'needs_attention' ? 'paid' : row.status;
        if (status === 'paid') totals.paidCents += row.reward_cents;
        if (status === 'pending') totals.pendingCents += row.reward_cents;
        return {
          id: row.id,
          friend: (Array.from(row.display_name?.trim() ?? '')[0] ?? '教练') + '**',
          nth: row.nth,
          paidCents: row.paid_cents,
          rewardCents: row.reward_cents,
          payableOn: normalizeDateOnly(row.payable_on),
          status,
          paidOn: row.paid_at ? billingDay(row.paid_at) : null,
        };
      });
      res.set('Cache-Control', 'no-store').json({
        enabled,
        visible,
        code,
        link: code
          ? new URL('/r/' + code, config.PUBLIC_BASE_URL ?? 'https://app.meetpr.cn').href
          : null,
        quota: { total, left: Math.max(0, total - (await quotaUsed(db))) },
        payout: payment
          ? { type: payment.type, nameInitial: Array.from(payment.real_name)[0] }
          : null,
        totals,
        rewards,
      });
    }),
  );
  router.post(
    '/payout/upload-url',
    rateLimit({
      windowMs: 60000,
      limit: 10,
      keyGenerator: actorId,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'rate_limited' },
    }),
    route(async (req, res) => {
      const { contentType } = z
        .object({
          contentType: z.enum(['image/jpeg', 'image/png']),
          sizeBytes: z.number().int().min(1).max(maxImageBytes),
        })
        .strict()
        .parse(req.body);
      const client = storage(oss);
      const objectKey =
        'referral-payouts/' +
        actorId(req) +
        '/' +
        randomUUID() +
        (contentType === 'image/png' ? '.png' : '.jpg');
      const uploadId = await client.initiateMultipartUpload(objectKey, contentType);
      const [part] = await client.signPartUrls(objectKey, uploadId, 1, 300);
      if (!part) throw new Error('missing upload URL');
      res.set('Cache-Control', 'no-store').json({ objectKey, uploadId, url: part.url });
    }),
  );
  router.put(
    '/payout',
    route(async (req, res) => {
      const body = z
        .object({
          type: z.enum(['wechat', 'alipay']),
          realName: z
            .string()
            .regex(/^\P{Cc}+$/u)
            .trim()
            .min(1)
            .refine((v) => Array.from(v).length <= 30),
          upload: z
            .object({ objectKey: z.string(), uploadId: z.string().min(1), etag: z.string().min(1) })
            .strict()
            .optional(),
        })
        .strict()
        .parse(req.body);
      await savePayout(db, logger, oss, actorId(req), body, fetchImpl);
      res.status(204).end();
    }),
  );
  router.get(
    '/payout',
    route(async (req, res) => {
      const row = await db
        .selectFrom('referral_payouts')
        .select(['type', 'real_name', 'object_key'])
        .where('user_id', '=', actorId(req))
        .executeTakeFirst();
      res.set('Cache-Control', 'no-store').json(
        row
          ? {
              type: row.type,
              realName: row.real_name,
              imageUrl: await signedPayout(oss, row.object_key),
            }
          : null,
      );
    }),
  );
  return router;
}
