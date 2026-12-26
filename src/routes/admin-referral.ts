import { z } from 'zod';
import { rewardBatch, markPaid, exportRewards } from '../services/referral/batches';
import { Router, type Router as ExpressRouter } from 'express';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types';
import type { OssService } from '../services/oss';
import { signedPayout } from '../services/referral/payout';
import { VipError } from '../services/vip/pricing';
import { route } from './http';
import { actorId, vipErrors, vipId } from './vip-payments';

export function adminReferralRouter(
  db: Kysely<Database>,
  oss: OssService | undefined,
  total: number,
): ExpressRouter {
  const router = Router();
  router.get(
    '/payouts/:userId/image',
    route(async (req, res) => {
      const row = await db
        .selectFrom('referral_payouts')
        .select(['object_key', 'type', 'real_name'])
        .where('user_id', '=', vipId.parse(req.params.userId))
        .executeTakeFirst();
      if (!row) throw new VipError('PAYOUT_NOT_FOUND', 404);
      // The code, its type and the name come from one row, so the admin never
      // compares a replaced image with the previous owner details.
      res.set('Cache-Control', 'no-store').json({
        url: await signedPayout(oss, row.object_key),
        type: row.type,
        realName: row.real_name,
      });
    }),
  );
  router.get(
    '/rewards',
    route(async (_req, res) => {
      res.set('Cache-Control', 'no-store').json(await rewardBatch(db, total));
    }),
  );
  router.post(
    '/rewards/mark-paid',
    route(async (req, res) => {
      const body = z
        .object({ referrerUserId: vipId, rewardIds: z.array(vipId).min(1) })
        .strict()
        .parse(req.body);
      await markPaid(db, body.referrerUserId, body.rewardIds, actorId(req));
      res.status(204).end();
    }),
  );
  router.get(
    '/rewards/export',
    route(async (_req, res) => {
      const batch = await rewardBatch(db, total);
      res
        .set('Cache-Control', 'no-store')
        .attachment('referral-' + batch.batchDate + '.csv')
        .type('text/csv')
        .send(exportRewards(batch.groups));
    }),
  );
  router.use(vipErrors);
  return router;
}
